import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type SubagentExposure = "direct" | "codemode" | "deferred";
export type RunMode = "background" | "foreground";
export type ConfirmMode = "confirmOnParent" | "console" | "alwaysReject";
export type ConsoleKeybindingAction = "prevTab" | "nextTab" | "close" | "abort" | "stop";
export type ConsoleKeybindings = Record<ConsoleKeybindingAction, string[]>;

export interface SubagentConfig {
	exposure: SubagentExposure;
	exposureSource: "env" | "project" | "global" | "default";
	exposurePath?: string;
	defaultRunMode: RunMode;
	runModeSource: "project" | "global" | "default";
	defaultTimeoutSeconds: number;
	timeoutSource: "project" | "global" | "default";
	maxIdleTurns: number;
	maxIdleTurnsSource: "project" | "global" | "default";
	confirmMode: ConfirmMode;
	confirmModeSource: "project" | "global" | "default";
	keybindings: ConsoleKeybindings;
}

export const DEFAULT_MAX_IDLE_TURNS = 2;
export const DEFAULT_TIMEOUT_SECONDS = 600;

export const DEFAULT_CONSOLE_KEYBINDINGS: Readonly<Record<ConsoleKeybindingAction, readonly string[]>> = {
	prevTab: ["alt+h", "ctrl+p"],
	nextTab: ["alt+l", "ctrl+n"],
	close: ["ctrl+x"],
	abort: ["escape"],
	stop: ["ctrl+k"],
};

const CONFIG_FILE = "subagent.json";
const EXPOSURE_ENV = "PI_SUBAGENT_EXPOSURE";
const KEYBINDING_ACTIONS: readonly ConsoleKeybindingAction[] = ["prevTab", "nextTab", "close", "abort", "stop"];

const VALID_MODIFIERS = new Set(["ctrl", "alt", "shift", "super"]);
const VALID_SPECIAL_KEYS = new Set([
	"escape",
	"esc",
	"enter",
	"return",
	"tab",
	"space",
	"backspace",
	"delete",
	"insert",
	"clear",
	"home",
	"end",
	"pageup",
	"pagedown",
	"up",
	"down",
	"left",
	"right",
	"f1",
	"f2",
	"f3",
	"f4",
	"f5",
	"f6",
	"f7",
	"f8",
	"f9",
	"f10",
	"f11",
	"f12",
]);
const VALID_SYMBOL_KEYS = new Set(Array.from("`-=[]\\;',./!@#$%^&*()_+{}|:\"<>?~"));

const warnedMessages = new Set<string>();
function warnOnce(message: string): void {
	if (warnedMessages.has(message)) return;
	warnedMessages.add(message);
	console.warn(`[pi-subagent] ${message}`);
}

/**
 * Resolve Pi's agent directory dynamically on every call because `--agent-dir`
 * mutates PI_CODING_AGENT_DIR during Pi's startup after extensions may be evaluated.
 */
export function getAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

export function subagentConfigPaths(cwd: string): { project: string; global: string } {
	return {
		project: join(cwd, ".pi", CONFIG_FILE),
		global: join(getAgentDir(), CONFIG_FILE),
	};
}

function parseExposure(value: unknown): SubagentExposure | undefined {
	return value === "direct" || value === "codemode" || value === "deferred" ? value : undefined;
}

function parseRunMode(value: unknown): RunMode | undefined {
	return value === "background" || value === "foreground" ? value : undefined;
}

function parseConfirmMode(value: unknown): ConfirmMode | undefined {
	return value === "confirmOnParent" || value === "console" || value === "alwaysReject" ? value : undefined;
}

function parseMaxIdleTurns(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function parseTimeoutSeconds(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

/**
 * Validate and normalize a Pi KeyId string (e.g. "ctrl+p", "alt+h", "ctrl++", "escape").
 * Rejects hyphenated forms like "ctrl-p", duplicate modifiers, and modified escape/esc.
 */
export function normalizeKeyId(raw: unknown): { ok: true; key: string } | { ok: false; reason: string } {
	if (typeof raw !== "string") {
		return { ok: false, reason: "must be a key string" };
	}
	const trimmed = raw.trim().toLowerCase();
	if (!trimmed) {
		return { ok: false, reason: "cannot be empty" };
	}

	// Split on "+" while preserving a trailing "+" as the base key (e.g. "ctrl++").
	const parts: string[] = [];
	let current = "";
	for (let i = 0; i < trimmed.length; i++) {
		const ch = trimmed[i]!;
		if (ch === "+") {
			if (i === trimmed.length - 1 && current === "") {
				current = "+";
			} else {
				parts.push(current);
				current = "";
			}
		} else {
			current += ch;
		}
	}
	parts.push(current);

	const baseKey = parts.pop() ?? "";
	if (!baseKey) {
		return { ok: false, reason: `invalid key "${raw}"` };
	}

	// Detect common hyphen mistake (e.g. "ctrl-p") when no "+" separator was used.
	if (parts.length === 0 && /^(ctrl|alt|shift|super)-.+/.test(baseKey)) {
		const suggestion = baseKey.replace(/-/g, "+");
		return {
			ok: false,
			reason: `invalid key "${raw}" (use "+" separator, e.g. "${suggestion}")`,
		};
	}

	const seenMods = new Set<string>();
	for (const mod of parts) {
		if (!VALID_MODIFIERS.has(mod)) {
			return { ok: false, reason: `unknown modifier "${mod}" in "${raw}"` };
		}
		if (seenMods.has(mod)) {
			return { ok: false, reason: `duplicate modifier "${mod}" in "${raw}"` };
		}
		seenMods.add(mod);
	}

	const isSingleAlphaNum = baseKey.length === 1 && ((baseKey >= "a" && baseKey <= "z") || (baseKey >= "0" && baseKey <= "9"));
	const isSymbol = baseKey.length === 1 && VALID_SYMBOL_KEYS.has(baseKey);
	const isSpecial = VALID_SPECIAL_KEYS.has(baseKey);
	if (!isSingleAlphaNum && !isSymbol && !isSpecial) {
		return { ok: false, reason: `unknown key "${baseKey}" in "${raw}"` };
	}

	if ((baseKey === "escape" || baseKey === "esc") && seenMods.size > 0) {
		return { ok: false, reason: `modified escape "${raw}" is not supported by pi-tui` };
	}

	const canonicalBase =
		baseKey === "pageup" ? "pageUp" : baseKey === "pagedown" ? "pageDown" : baseKey === "esc" ? "escape" : baseKey;
	const canonical = parts.length > 0 ? `${parts.join("+")}+${canonicalBase}` : canonicalBase;
	return { ok: true, key: canonical };
}

function parseKeybindingEntry(
	raw: unknown,
	action: ConsoleKeybindingAction,
	path: string,
): string[] | undefined {
	if (raw === undefined) return undefined;
	const items = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : undefined;
	if (!items) {
		warnOnce(`${path}: keybindings.${action} must be a string or string[]; keeping previous value`);
		return undefined;
	}
	if (items.length === 0) {
		// Disabling `close` traps the user inside the overlay while a child is busy.
		if (action === "close") {
			warnOnce(`${path}: keybindings.close cannot be empty; keeping previous value`);
			return undefined;
		}
		return [];
	}

	const normalized: string[] = [];
	for (const entry of items) {
		const parsed = normalizeKeyId(entry);
		if (!parsed.ok) {
			// Reject the whole entry instead of filtering invalid items into [].
			warnOnce(`${path}: keybindings.${action} ${parsed.reason}; keeping previous value`);
			return undefined;
		}
		if (!normalized.includes(parsed.key)) normalized.push(parsed.key);
	}
	return normalized;
}

interface ParsedConfigFile {
	exposure?: SubagentExposure;
	defaultRunMode?: RunMode;
	defaultTimeoutSeconds?: number;
	maxIdleTurns?: number;
	confirmMode?: ConfirmMode;
	keybindings?: Partial<ConsoleKeybindings>;
}

function readConfigFile(path: string): ParsedConfigFile | undefined {
	if (!existsSync(path)) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		warnOnce(`${path} is not valid JSON (${error instanceof Error ? error.message : String(error)}); ignoring it`);
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		warnOnce(`${path} must contain a JSON object; ignoring it`);
		return undefined;
	}

	const obj = parsed as Record<string, unknown>;
	const result: ParsedConfigFile = {};

	if (obj.exposure !== undefined) {
		const exposure = parseExposure(obj.exposure);
		if (exposure) result.exposure = exposure;
		else warnOnce(`${path}: "exposure" must be "direct", "codemode", or "deferred"; ignoring it`);
	}

	if (obj.defaultRunMode !== undefined) {
		const mode = parseRunMode(obj.defaultRunMode);
		if (mode) result.defaultRunMode = mode;
		else warnOnce(`${path}: "defaultRunMode" must be "background" or "foreground"; ignoring it`);
	}

	if (obj.defaultWaitMode !== undefined) {
		warnOnce(`${path}: "defaultWaitMode" was renamed to "defaultRunMode" ("background" | "foreground"); ignoring it`);
	}

	if (obj.defaultTimeoutSeconds !== undefined) {
		const secs = parseTimeoutSeconds(obj.defaultTimeoutSeconds);
		if (secs !== undefined) result.defaultTimeoutSeconds = secs;
		else warnOnce(`${path}: "defaultTimeoutSeconds" must be a positive integer; ignoring it`);
	}

	if (obj.maxIdleTurns !== undefined) {
		const turns = parseMaxIdleTurns(obj.maxIdleTurns);
		if (turns !== undefined) result.maxIdleTurns = turns;
		else warnOnce(`${path}: "maxIdleTurns" must be a non-negative integer; ignoring it`);
	}

	if (obj.confirmMode !== undefined) {
		const mode = parseConfirmMode(obj.confirmMode);
		if (mode) result.confirmMode = mode;
		else warnOnce(`${path}: "confirmMode" must be "confirmOnParent", "console", or "alwaysReject"; ignoring it`);
	}

	if (obj.keybindings !== undefined) {
		if (typeof obj.keybindings !== "object" || obj.keybindings === null || Array.isArray(obj.keybindings)) {
			warnOnce(`${path}: "keybindings" must be a JSON object; ignoring it`);
		} else {
			const kbObj = obj.keybindings as Record<string, unknown>;
			const mergedKb: Partial<ConsoleKeybindings> = {};
			for (const action of KEYBINDING_ACTIONS) {
				if (kbObj[action] !== undefined) {
					const keys = parseKeybindingEntry(kbObj[action], action, path);
					if (keys !== undefined) mergedKb[action] = keys;
				}
			}
			result.keybindings = mergedKb;
		}
	}

	return result;
}

/**
 * Merge config field-by-field: defaults <- global <- project.
 * PI_SUBAGENT_EXPOSURE overrides only `exposure` without skipping global/project
 * files for `defaultRunMode` and `keybindings`.
 */
export function readSubagentConfig(cwd = process.cwd()): SubagentConfig {
	const paths = subagentConfigPaths(cwd);
	const globalCfg = readConfigFile(paths.global);
	const projectCfg = readConfigFile(paths.project);

	let exposure: SubagentExposure = "direct";
	let exposureSource: SubagentConfig["exposureSource"] = "default";
	let exposurePath: string | undefined;

	if (globalCfg?.exposure) {
		exposure = globalCfg.exposure;
		exposureSource = "global";
		exposurePath = paths.global;
	}
	if (projectCfg?.exposure) {
		exposure = projectCfg.exposure;
		exposureSource = "project";
		exposurePath = paths.project;
	}

	const fromEnv = process.env[EXPOSURE_ENV];
	if (fromEnv !== undefined) {
		const value = fromEnv.trim().toLowerCase();
		const envExposure = parseExposure(value);
		if (envExposure) {
			exposure = envExposure;
			exposureSource = "env";
			exposurePath = undefined;
		} else if (value !== "") {
			warnOnce(`${EXPOSURE_ENV} must be "direct", "codemode", or "deferred"; ignoring ${JSON.stringify(fromEnv)}`);
		}
	}

	let defaultRunMode: RunMode = "background";
	let runModeSource: SubagentConfig["runModeSource"] = "default";
	if (globalCfg?.defaultRunMode) {
		defaultRunMode = globalCfg.defaultRunMode;
		runModeSource = "global";
	}
	if (projectCfg?.defaultRunMode) {
		defaultRunMode = projectCfg.defaultRunMode;
		runModeSource = "project";
	}

	let defaultTimeoutSeconds = DEFAULT_TIMEOUT_SECONDS;
	let timeoutSource: SubagentConfig["timeoutSource"] = "default";
	if (globalCfg?.defaultTimeoutSeconds !== undefined) {
		defaultTimeoutSeconds = globalCfg.defaultTimeoutSeconds;
		timeoutSource = "global";
	}
	if (projectCfg?.defaultTimeoutSeconds !== undefined) {
		defaultTimeoutSeconds = projectCfg.defaultTimeoutSeconds;
		timeoutSource = "project";
	}

	let maxIdleTurns = DEFAULT_MAX_IDLE_TURNS;
	let maxIdleTurnsSource: SubagentConfig["maxIdleTurnsSource"] = "default";
	if (globalCfg?.maxIdleTurns !== undefined) {
		maxIdleTurns = globalCfg.maxIdleTurns;
		maxIdleTurnsSource = "global";
	}
	if (projectCfg?.maxIdleTurns !== undefined) {
		maxIdleTurns = projectCfg.maxIdleTurns;
		maxIdleTurnsSource = "project";
	}

	let confirmMode: ConfirmMode = "confirmOnParent";
	let confirmModeSource: SubagentConfig["confirmModeSource"] = "default";
	if (globalCfg?.confirmMode) {
		confirmMode = globalCfg.confirmMode;
		confirmModeSource = "global";
	}
	if (projectCfg?.confirmMode) {
		confirmMode = projectCfg.confirmMode;
		confirmModeSource = "project";
	}

	const keybindings: ConsoleKeybindings = {
		prevTab: [...DEFAULT_CONSOLE_KEYBINDINGS.prevTab],
		nextTab: [...DEFAULT_CONSOLE_KEYBINDINGS.nextTab],
		close: [...DEFAULT_CONSOLE_KEYBINDINGS.close],
		abort: [...DEFAULT_CONSOLE_KEYBINDINGS.abort],
		stop: [...DEFAULT_CONSOLE_KEYBINDINGS.stop],
	};

	for (const source of [globalCfg?.keybindings, projectCfg?.keybindings]) {
		if (!source) continue;
		for (const action of KEYBINDING_ACTIONS) {
			if (source[action] !== undefined) {
				keybindings[action] = [...source[action]!];
			}
		}
	}

	return {
		exposure,
		exposureSource,
		exposurePath,
		defaultRunMode,
		runModeSource,
		defaultTimeoutSeconds,
		timeoutSource,
		maxIdleTurns,
		maxIdleTurnsSource,
		confirmMode,
		confirmModeSource,
		keybindings,
	};
}

export function describeSubagentConfig(config: SubagentConfig, cwd = process.cwd()): string {
	const paths = subagentConfigPaths(cwd);
	const expOrigin = config.exposurePath ? `${config.exposureSource} (${config.exposurePath})` : config.exposureSource;
	const kbSummary = KEYBINDING_ACTIONS.map(
		(a) => `${a}=${config.keybindings[a].length > 0 ? config.keybindings[a].join(",") : "disabled"}`,
	).join("  ");
	return [
		`exposure:              ${config.exposure} [${expOrigin}]`,
		`defaultRunMode:        ${config.defaultRunMode} [${config.runModeSource}]`,
		`defaultTimeoutSeconds: ${config.defaultTimeoutSeconds} [${config.timeoutSource}]`,
		`maxIdleTurns:          ${config.maxIdleTurns === 0 ? "disabled" : config.maxIdleTurns} [${config.maxIdleTurnsSource}]`,
		`confirmMode:           ${config.confirmMode} [${config.confirmModeSource}]`,
		`keybindings:           ${kbSummary}`,
		`global:                ${paths.global}`,
		`project:               ${paths.project}`,
		`${EXPOSURE_ENV}: ${process.env[EXPOSURE_ENV] ?? "unset"}`,
	].join("\n");
}

/**
 * Each non-direct exposure relies on its own carrier:
 * - "codemode" requires `codemode` to be active (tool_search does not list undeclared tools).
 * - "deferred" requires `tool_search` to be active (codemode skips deferred tools without a namespace).
 * When the carrier is missing, declare `subagent` so the model can still call it.
 */
export function isCarrierActive(exposure: SubagentExposure, active: readonly string[]): boolean {
	if (exposure === "codemode") return active.includes("codemode");
	if (exposure === "deferred") return active.includes("tool_search");
	return true;
}

export function reconcileActiveTools(
	exposure: SubagentExposure,
	active: readonly string[],
	options: { isReload?: boolean } = {},
): string[] | undefined {
	if (exposure === "direct") return undefined;
	const reachable = isCarrierActive(exposure, active);
	const declared = active.includes("subagent");
	if (!reachable && !declared) return [...active, "subagent"];
	if (options.isReload && reachable && declared) return active.filter((name) => name !== "subagent");
	return undefined;
}
