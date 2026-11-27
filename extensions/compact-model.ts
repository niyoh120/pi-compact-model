/**
 * pi-compact-model
 *
 * Use a custom model for pi compaction instead of the active conversation model.
 *
 * Hooks:
 * - session_before_compact: auto-compaction and /compact use the configured model.
 * - session_before_tree: /tree branch summarization uses the configured model.
 *
 * The summary format is identical to pi's default, because this extension reuses
 * pi's own compact() and generateBranchSummary() functions and only swaps the model.
 *
 * Configuration (resolved project -> global -> fall back to default compaction):
 * - Project: <cwd>/.pi/compact-model.json
 * - Global:  ~/.pi/agent/compact-model.json
 *   Format: { "provider": "google", "model": "gemini-2.5-flash" }
 *
 * Command:
 * - /compact-model opens a settings-style menu.
 *   Enter/Space changes the selected setting; Esc exits without further changes.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
	compact,
	generateBranchSummary,
	getSelectListTheme,
	getSettingsListTheme,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { ProviderHeaders, RetryCallbacks, RetryPolicy } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	SelectList,
	SettingsList,
	type Component,
	type SelectItem,
	type SettingItem,
} from "@earendil-works/pi-tui";

const CONFIG_FILENAME = "compact-model.json";

type ConfigSource = "project" | "global";

interface CompactModelConfig {
	provider: string;
	model: string;
}

interface ResolvedConfig extends CompactModelConfig {
	source: ConfigSource;
}

/** Reentrancy guard: prevents re-entering our handlers if pi's compact()/
 * generateBranchSummary() were ever to re-trigger the same events. */
let inCompaction = false;

function projectConfigPath(cwd: string): string {
	return path.join(cwd, ".pi", CONFIG_FILENAME);
}

function globalConfigPath(): string {
	return path.join(os.homedir(), ".pi", "agent", CONFIG_FILENAME);
}

/** Read and validate one config file. Returns undefined if missing or invalid. */
function readConfigFile(file: string): CompactModelConfig | undefined {
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch {
		return undefined; // missing or unreadable -> treat as no config at this layer
	}
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (
			parsed &&
			typeof parsed === "object" &&
			typeof (parsed as CompactModelConfig).provider === "string" &&
			typeof (parsed as CompactModelConfig).model === "string"
		) {
			const { provider, model } = parsed as CompactModelConfig;
			if (provider.trim() && model.trim()) {
				return { provider: provider.trim(), model: model.trim() };
			}
		}
	} catch {
		// invalid JSON -> treat as no config at this layer, continue fallback
	}
	return undefined;
}

function configPathForScope(scope: ConfigSource, cwd: string): string {
	return scope === "project" ? projectConfigPath(cwd) : globalConfigPath();
}

/** Resolve config with precedence: project -> global -> undefined. */
function resolveConfig(cwd: string): ResolvedConfig | undefined {
	const project = readConfigFile(projectConfigPath(cwd));
	if (project) return { ...project, source: "project" };
	const global = readConfigFile(globalConfigPath());
	if (global) return { ...global, source: "global" };
	return undefined;
}

/** Write config to the chosen scope. Returns the path on success, undefined on failure. */
function writeConfig(
	scope: ConfigSource,
	cwd: string,
	cfg: CompactModelConfig,
): string | undefined {
	const file = configPathForScope(scope, cwd);
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
		return file;
	} catch {
		return undefined;
	}
}

function clearConfig(scope: ConfigSource, cwd: string): boolean {
	try {
		fs.rmSync(configPathForScope(scope, cwd), { force: true });
		return true;
	} catch {
		return false;
	}
}

type ResolvedModelAuth = {
	model: NonNullable<ReturnType<ExtensionContext["modelRegistry"]["find"]>>;
	apiKey: string;
	/** Kept as ProviderHeaders: a null value means "remove this header", and
 * pi-ai's providerHeadersToRecord() applies it after the model's defaults. */
	headers: ProviderHeaders | undefined;
};

/** Resolve a model + auth from config. Returns null (and notifies) on any
 * failure so the caller can fall back to default compaction. When `signal` is
 * already aborted, failures return null silently: the caller reports the
 * cancel and a "using default compaction" warning would be misleading. */
async function resolveModelAndAuth(
	ctx: ExtensionContext,
	cfg: ResolvedConfig,
	signal: AbortSignal,
): Promise<ResolvedModelAuth | null> {
	const warn = (message: string): void => {
		if (!signal.aborted) ctx.ui.notify(message, "warning");
	};
	const model = ctx.modelRegistry.find(cfg.provider, cfg.model);
	if (!model) {
		warn(
			`compact-model: model ${cfg.provider}/${cfg.model} not found, using default compaction`,
		);
		return null;
	}
	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
	if (!auth.ok) {
		warn(
			`compact-model: auth failed (${auth.error}), using default compaction`,
		);
		return null;
	}
	if (!auth.apiKey) {
		warn(
			`compact-model: no API key for ${cfg.provider}, using default compaction`,
		);
		return null;
	}
	return { model, apiKey: auth.apiKey, headers: auth.headers };
}

/** compact()/generateBranchSummary() declare `Record<string, string>`, but they
 * forward headers untouched to pi-ai's provider layer, where a null value
 * removes a model default (providerHeadersToRecord). Filtering null here would
 * resurrect the default, so widen the declared type at the call site only. */
function asRequestHeaders(headers: ProviderHeaders | undefined): Record<string, string> | undefined {
	return headers as Record<string, string> | undefined;
}

function modelLabel(provider: string, id: string): string {
	return `${provider}/${id}`;
}

/** Resolve the retry policy for summarization from pi's already-merged
 * `settings.retry` (global + project, trust-aware), so the compaction model
 * gets the same budget as the conversation model. Defaults are filled in by
 * the SDK's SettingsManager, never from a copy maintained here. */
function retryPolicyOf(pi: ExtensionAPI): RetryPolicy {
	return SettingsManager.inMemory(pi.getSettings()).getRetrySettings();
}

/** Surface retry backoff to the user and turn a cancelled backoff into a hard
 * stop. pi's own compaction drives the TUI spinner through session events an
 * extension cannot emit; a notification is the equivalent signal available
 * here. Omitted when no retry policy applies.
 *
 * `onRetryFinished` is awaited by pi-ai right after a backoff is aborted and
 * before it returns the aborted response. Throwing there unwinds through
 * compact() so the hook's catch returns { cancel: true } — which is what keeps
 * a split turn's second summary from being requested after the user cancels,
 * without the extension having to own the provider stream (doing so via the
 * registry re-runs auth). */
function retryCallbacksOf(
	ctx: ExtensionContext,
	retry: RetryPolicy,
	signal: AbortSignal,
): RetryCallbacks | undefined {
	// With retries disabled there is never a backoff, so no callback is needed.
	if (!retry.enabled) return undefined;
	return {
		onRetryScheduled: (attempt, maxAttempts, delayMs, errorMessage) =>
			ctx.ui.notify(
				`compact-model: summarization retry ${attempt}/${maxAttempts} in ${Math.round(delayMs / 1000)}s (${errorMessage})`,
				"warning",
			),
		onRetryFinished: () => {
			// Also fires on success/exhaustion; throwIfAborted is a no-op unless
			// the user actually cancelled, so those paths are untouched.
			signal.throwIfAborted();
		},
	};
}

export default function (pi: ExtensionAPI) {
	// --- Compaction: auto-compaction and /compact ---
	pi.on("session_before_compact", async (event, ctx) => {
		if (inCompaction) return undefined;
		// Set the guard before the first await so concurrent events cannot both pass
		// the check above; finally below guarantees reset on every path.
		inCompaction = true;
		try {
			const cfg = resolveConfig(ctx.cwd);
			if (!cfg) return undefined; // no config -> default compaction

			const resolved = await resolveModelAndAuth(ctx, cfg, event.signal);
			// Auth resolution awaits; the user may have cancelled meanwhile, and
			// a cancelled run must not fall back to pi's default summarizer with
			// the conversation model. Check before the null result, which would
			// otherwise return undefined (= "no custom summary, use default").
			if (event.signal.aborted) return { cancel: true };
			if (!resolved) return undefined;

			const { preparation, customInstructions, signal } = event;
			ctx.ui.notify(
				`compact-model: summarizing with ${modelLabel(cfg.provider, resolved.model.id)} (${cfg.source})`,
				"info",
			);
			const retry = retryPolicyOf(pi);

			const result = await compact(
				preparation,
				resolved.model,
				resolved.apiKey,
				asRequestHeaders(resolved.headers),
				customInstructions,
				signal,
				undefined, // thinkingLevel: the summarization model has no session level to inherit
				// streamFn: deliberately undefined so compact() uses pi-ai's
				// completeSimple, which sends the apiKey/headers resolved above as-is.
				// Routing through ctx.modelRegistry.streamSimple would re-run auth via
				// prepareRequest() (an extra credential round-trip the extension does
				// not need, since getApiKeyAndHeaders() already resolved it).
				// Cancelling mid-backoff is handled by the onRetryFinished hook in
				// retryCallbacksOf() instead.
				undefined,
				undefined, // env: not forwarded; the extension has no provider-scoped env to add
				retry,
				retryCallbacksOf(ctx, retry, signal),
			);
			// A cancel during retry backoff makes pi-ai return the previous failed
			// response's partial text with stopReason "aborted"; compact() only
			// rejects "error"/"length", so guard here instead of storing it.
			// Returning { cancel: true } stops pi from running its default
			// compaction with the conversation model after the user cancelled.
			if (signal.aborted) return { cancel: true };
			if (!result.summary?.trim()) {
				ctx.ui.notify(
					"compact-model: empty summary, using default compaction",
					"warning",
				);
				return undefined;
			}
			return { compaction: result };
		} catch (err) {
			// A cancel surfaces as a thrown error from the provider stream; report
			// it as cancelled rather than as a compaction failure. (`signal` is
			// destructured inside the try, so read it from the event here.)
			if (event.signal.aborted) return { cancel: true };
			const msg = err instanceof Error ? err.message : String(err);
			ctx.ui.notify(
				`compact-model: compaction failed (${msg}), using default compaction`,
				"warning",
			);
			return undefined;
		} finally {
			inCompaction = false;
		}
	});

	// --- Branch summarization: /tree navigation ---
	pi.on("session_before_tree", async (event, ctx) => {
		const { preparation, signal } = event;
		// Only intervene when the user actually asked for a summary.
		if (!preparation.userWantsSummary) return undefined;
		if (inCompaction) return undefined;
		// Set the guard before the first await; finally below guarantees reset.
		inCompaction = true;

		try {
			const cfg = resolveConfig(ctx.cwd);
			if (!cfg) return undefined;

			const resolved = await resolveModelAndAuth(ctx, cfg, event.signal);
			// Auth resolution awaits; the user may have cancelled meanwhile, and
			// a cancelled run must not fall back to pi's default summarizer with
			// the conversation model. Check before the null result, which would
			// otherwise return undefined (= "no custom summary, use default").
			if (event.signal.aborted) return { cancel: true };
			if (!resolved) return undefined;

			ctx.ui.notify(
				`compact-model: branch summary with ${modelLabel(cfg.provider, resolved.model.id)} (${cfg.source})`,
				"info",
			);

			const retry = retryPolicyOf(pi);
			const result = await generateBranchSummary(
				preparation.entriesToSummarize,
				{
					model: resolved.model,
					apiKey: resolved.apiKey,
					headers: asRequestHeaders(resolved.headers),
					signal,
					// streamFn left undefined; see the compaction hook.
					customInstructions: preparation.customInstructions,
					replaceInstructions: preparation.replaceInstructions,
					retry,
					callbacks: retryCallbacksOf(ctx, retry, signal),
				},
			);

			// Cancelled: tell pi so it does not fall through to its own summarizer.
			// generateBranchSummary() only flags `aborted` when the provider reported
			// stopReason "aborted"; a success that lands after abort() races the signal,
			// so check the signal itself before trusting a late summary.
			if (result.aborted || signal.aborted) return { cancel: true };
			if (result.error) {
				ctx.ui.notify(
					`compact-model: branch summary failed (${result.error}), using default`,
					"warning",
				);
				return undefined;
			}
			if (!result.summary?.trim()) return undefined;

			return {
				summary: {
					summary: result.summary,
					details: {
						readFiles: result.readFiles ?? [],
						modifiedFiles: result.modifiedFiles ?? [],
					},
				},
			};
		} catch (err) {
			// A cancel surfaces as a thrown error from the provider stream; report
			// it as cancelled rather than as a branch-summary failure.
			if (signal.aborted) return { cancel: true };
			const msg = err instanceof Error ? err.message : String(err);
			ctx.ui.notify(
				`compact-model: branch summary failed (${msg}), using default`,
				"warning",
			);
			return undefined;
		} finally {
			inCompaction = false;
		}
	});

	// --- Command: /compact-model ---
	pi.registerCommand("compact-model", {
		description: "Configure the model used for compaction and branch summaries",
		handler: async (_args, ctx) => {
			const defaultValue = "pi default";
			const available = ctx.modelRegistry.getAvailable();
			const modelOptions: SelectItem[] = [
				{
					value: defaultValue,
					label: defaultValue,
					description:
						"Clear this scope and let pi choose the default compaction behavior",
				},
				...available.map((m) => ({
					value: modelLabel(m.provider, m.id),
					label: modelLabel(m.provider, m.id),
					description: m.name,
				})),
			];

			const readScopedLabel = (scope: ConfigSource): string => {
				const file = configPathForScope(scope, ctx.cwd);
				const cfg = readConfigFile(file);
				return cfg ? modelLabel(cfg.provider, cfg.model) : defaultValue;
			};
			const effectiveLabel = (): string => {
				const cfg = resolveConfig(ctx.cwd);
				return cfg
					? `${modelLabel(cfg.provider, cfg.model)} (${cfg.source})`
					: defaultValue;
			};

			await ctx.ui.custom<void>((tui, theme, _kb, done) => {
				let settingsList: SettingsList;

				const makeModelSubmenu = (
					scope: ConfigSource,
					currentValue: string,
					doneSubmenu: (selectedValue?: string) => void,
				): Component => {
					const selectList = new SelectList(
						modelOptions,
						Math.min(modelOptions.length, 12),
						getSelectListTheme(),
					);
					const currentIndex = modelOptions.findIndex(
						(o) => o.value === currentValue,
					);
					if (currentIndex >= 0) selectList.setSelectedIndex(currentIndex);
					selectList.onSelect = (item) => doneSubmenu(item.value);
					selectList.onCancel = () => doneSubmenu();
					return {
						render(width: number) {
							return [
								theme.bold(
									theme.fg(
										"accent",
										`${scope === "project" ? "Project" : "Global"} compaction model`,
									),
								),
								"",
								...selectList.render(width),
								"",
								theme.fg("dim", "  Enter to select · Esc to go back"),
							];
						},
						handleInput(data: string) {
							selectList.handleInput(data);
							tui.requestRender();
						},
						invalidate() {
							selectList.invalidate();
						},
					};
				};

				const items: SettingItem[] = [
					{
						id: "effective",
						label: "Effective model",
						description:
							"Current model used by compaction. Project config overrides global config.",
						currentValue: effectiveLabel(),
					},
					{
						id: "project",
						label: "Project model",
						description:
							"Saved in .pi/compact-model.json. Enter/Space to change; choose pi default to clear.",
						currentValue: readScopedLabel("project"),
						submenu: (currentValue, doneSubmenu) =>
							makeModelSubmenu("project", currentValue, doneSubmenu),
					},
					{
						id: "global",
						label: "Global model",
						description:
							"Saved in ~/.pi/agent/compact-model.json. Enter/Space to change; choose pi default to clear.",
						currentValue: readScopedLabel("global"),
						submenu: (currentValue, doneSubmenu) =>
							makeModelSubmenu("global", currentValue, doneSubmenu),
					},
				];

				settingsList = new SettingsList(
					items,
					Math.min(items.length, 10),
					getSettingsListTheme(),
					(id, newValue) => {
						if (id !== "project" && id !== "global") return;
						const scope = id as ConfigSource;
						const previousValue = readScopedLabel(scope);
						if (newValue === defaultValue) {
							if (!clearConfig(scope, ctx.cwd)) {
								ctx.ui.notify(
									`compact-model: failed to clear ${scope} config`,
									"error",
								);
								settingsList.updateValue(scope, previousValue);
								return;
							}
						} else {
							const chosen = available.find(
								(m) => modelLabel(m.provider, m.id) === newValue,
							);
							if (!chosen) {
								ctx.ui.notify(
									`compact-model: model ${newValue} is no longer available`,
									"warning",
								);
								settingsList.updateValue(scope, previousValue);
								return;
							}
							const written = writeConfig(scope, ctx.cwd, {
								provider: chosen.provider,
								model: chosen.id,
							});
							if (!written) {
								ctx.ui.notify(
									`compact-model: failed to write ${scope} config`,
									"error",
								);
								settingsList.updateValue(scope, previousValue);
								return;
							}
						}
						settingsList.updateValue("effective", effectiveLabel());
					},
					() => done(),
				);

				return {
					render(width: number) {
						return [
							theme.bold(theme.fg("accent", "Compact Model Configuration")),
							"",
							...settingsList.render(width),
						];
					},
					handleInput(data: string) {
						settingsList.handleInput(data);
						tui.requestRender();
					},
					invalidate() {
						settingsList.invalidate();
					},
				};
			});
		},
	});
}
