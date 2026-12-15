import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import type {
	JsonAgentSessionEvent,
	RpcExtensionUIRequest,
	RpcExtensionUIResponse,
	RpcSessionState,
} from "@earendil-works/pi-coding-agent";
import type { ConfirmMode, RunMode } from "./config.ts";
import { buildInitialPrompt, preparePromptFiles } from "./files.ts";
import { RpcProcess, type LaunchSpec } from "./rpc.ts";
import {
	allocateHandle,
	extractAssistantText,
	getRunsDir,
	isValidHandle,
	listPersistedRuns,
	METADATA_RUNTIME,
	METADATA_VERSION,
	normalizeRunName,
	pruneOrphanRuns,
	readBranchMessagesFromFile,
	readLatestAssistantFromFile,
	removeRunDir,
	runDisplayName,
	updateMetadata,
	writeMetadata,
	type RunMetadata,
	type RunState,
} from "./store.ts";

const VALID_THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const MAX_TRANSCRIPT_ITEMS = 300;
const MAX_TOOL_OUTPUT_CHARS = 8_000;
const MAX_NOTIFICATION_BYTES = 50 * 1024;
const SHUTDOWN_BUDGET_MS = 1_400;
const STARTUP_HANDSHAKE_MS = 20_000;
const TURN_TIMEOUT_ABORT_GRACE_MS = 5_000;
export const PARENT_MESSAGE_CUSTOM_TYPE = "subagent-parent-message";
export const MAX_PARENT_MESSAGES_PER_TURN = 3;

export type BlockingUiRequest = Extract<
	RpcExtensionUIRequest,
	{ method: "select" | "confirm" | "input" | "editor" }
>;

export interface PendingUiRequest {
	request: BlockingUiRequest;
	receivedAt: number;
	timer?: ReturnType<typeof setTimeout>;
}

export interface CompletionNotification {
	kind: "result" | "message";
	handle: string;
	displayName: string;
	name?: string;
	ok: boolean;
	autoStopped: boolean;
	content: string;
	body: string;
	summary: string;
}

export interface ClearedQueueResult {
	steering: string[];
	followUp: string[];
}

export interface ToolResultBlock {
	type: string;
	text?: string;
	data?: string;
	mimeType?: string;
}

export type TranscriptItem =
	| { kind: "user"; text: string }
	| {
			kind: "assistant";
			thinking: string;
			text: string;
			streaming: boolean;
			stopReason?: string;
			errorMessage?: string;
			revision: number;
	  }
	| {
			kind: "tool";
			toolCallId: string;
			toolName: string;
			args?: unknown;
			argsSummary: string;
			status: "running" | "done" | "error";
			output: string;
			resultContent?: ToolResultBlock[];
			resultDetails?: unknown;
			durationMs?: number;
			revision: number;
	  }
	| { kind: "notice"; level: "info" | "warning" | "error"; text: string };

export interface UsageSnapshot {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	costTotal: number;
}

export interface ParentSessionContext {
	sessionId: string;
	sessionFile?: string;
	provider?: string;
	model?: string;
	thinking?: string;
	cwd: string;
}

export interface SpawnParams {
	name?: string;
	prompt?: string;
	files?: string[];
	provider?: string;
	model?: string;
	thinking?: string;
	cwd?: string;
	tools?: string;
	noExtensions?: boolean;
	noSkills?: boolean;
	noPromptTemplates?: boolean;
	noContextFiles?: boolean;
	runMode?: RunMode;
	autoStop?: boolean;
	timeoutSeconds?: number;
}

export interface SessionUiBridge {
	mode: "tui" | "rpc" | "json" | "print";
	hasUI: boolean;
	confirmMode?: ConfirmMode;
	onChange: () => void;
	onBlockingUiRequest?: (run: SubagentRun, request: BlockingUiRequest, receivedAt: number) => void;
	onBlockingUiRequestRemoved?: (run: SubagentRun, requestId: string) => void;
	forwardRpcDialog?: (request: BlockingUiRequest) => Promise<RpcExtensionUIResponse>;
	notify?: (message: string, level: "info" | "warning" | "error") => void;
	canDeliverNotification?: () => boolean;
	deliverNotification?: (notification: CompletionNotification) => void;
	onRunArchived?: (record: StoppedRunRecord) => void;
}

export interface StoppedRunRecord {
	handle: string;
	displayName: string;
	reason: string;
	sessionFile?: string;
	toolCalls: number;
	provider: string;
	model: string;
}

export interface WaitResult {
	ok: boolean;
	output: string;
}

function extractAssistantTextOnly(content: unknown): string {
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (typeof block !== "object" || block === null) continue;
		const item = block as Record<string, unknown>;
		if (item.type === "text" && typeof item.text === "string") parts.push(item.text);
	}
	return parts.join("\n").trim();
}

/**
 * Truncate text to at most maxBytes UTF-8 bytes without splitting surrogate pairs.
 */
export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, truncated: false };
	const suffix = "\n...(truncated to 50 KB)";
	const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
	let bytes = 0;
	let cutIndex = 0;
	for (const ch of text) {
		const chBytes = Buffer.byteLength(ch, "utf8");
		if (bytes + chBytes > budget) break;
		bytes += chBytes;
		cutIndex += ch.length;
	}
	return { text: text.slice(0, cutIndex) + suffix, truncated: true };
}

function extractThinkingText(content: unknown): string {
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (typeof block !== "object" || block === null) continue;
		const item = block as Record<string, unknown>;
		if (item.type === "thinking" && typeof item.thinking === "string") parts.push(item.thinking);
	}
	return parts.join("\n").trim();
}

function summarizeArgs(args: unknown): string {
	if (typeof args !== "object" || args === null) return "";
	const record = args as Record<string, unknown>;
	if (typeof record.command === "string") return record.command.slice(0, 120);
	if (typeof record.path === "string") return record.path;
	if (typeof record.pattern === "string") return record.pattern;
	try {
		const json = JSON.stringify(args);
		return json.length > 120 ? `${json.slice(0, 117)}...` : json;
	} catch {
		return "";
	}
}

function extractToolResultPayload(result: unknown): {
	output: string;
	content: ToolResultBlock[];
	details?: unknown;
} {
	if (typeof result !== "object" || result === null) {
		return { output: "", content: [] };
	}
	const rec = result as { content?: unknown; details?: unknown };
	const content: ToolResultBlock[] = [];
	const parts: string[] = [];
	let remainingChars = MAX_TOOL_OUTPUT_CHARS;

	if (Array.isArray(rec.content)) {
		for (const block of rec.content) {
			if (typeof block !== "object" || block === null) continue;
			const item = block as Record<string, unknown>;
			if (item.type === "text" && typeof item.text === "string") {
				const raw = item.text;
				const clipped =
					raw.length > remainingChars
						? `${raw.slice(0, Math.max(0, remainingChars))}\n...(truncated)`
						: raw;
				remainingChars = Math.max(0, remainingChars - raw.length);
				parts.push(clipped);
				content.push({ type: "text", text: clipped });
			} else if (item.type === "image" && typeof item.mimeType === "string") {
				content.push({ type: "text", text: `[image: ${item.mimeType}]` });
			}
		}
	}

	return {
		output: parts.join("\n").trim(),
		content,
		details: rec.details,
	};
}

function extractUserText(message: unknown): string {
	if (typeof message !== "object" || message === null) return "";
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (typeof block !== "object" || block === null) continue;
		const item = block as Record<string, unknown>;
		if (item.type === "text" && typeof item.text === "string") parts.push(item.text);
		else if (item.type === "image") parts.push("[image]");
	}
	return parts.join("\n").trim();
}

function validateToolsArg(tools: string): { isDelta: boolean; entries: string[] } {
	const entries = tools
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	if (entries.length === 0) throw new Error("tools requires at least one tool name");
	const hasDelta = entries.some((e) => e.startsWith("+") || e.startsWith("-"));
	const hasPlain = entries.some((e) => !e.startsWith("+") && !e.startsWith("-"));
	if (hasDelta && hasPlain) {
		throw new Error("tools cannot mix plain names with +name/-name edits");
	}
	return { isDelta: hasDelta, entries };
}

/**
 * Keep `message_parent` available as parent-child communication infrastructure when
 * a caller narrows work tools via a plain allowlist (e.g. "read,grep,find,ls"),
 * unless the parent is one-shot (print/json) or extensions are disabled.
 */
export function resolveChildToolsArg(
	rawTools: string,
	options: { parentMode?: SessionUiBridge["mode"]; noExtensions?: boolean },
): string {
	const { isDelta, entries } = validateToolsArg(rawTools);
	const canMessageParent =
		!options.noExtensions && options.parentMode !== "print" && options.parentMode !== "json";
	if (!isDelta && canMessageParent && !entries.includes("message_parent")) {
		return [...entries, "message_parent"].join(",");
	}
	return entries.join(",");
}

interface Waiter {
	resolve: (result: WaitResult) => void;
	reject: (error: Error) => void;
	cleanup: () => void;
}

export class SubagentRun {
	readonly handle: string;
	readonly parentSessionId: string;
	readonly persistent: boolean;
	readonly runDir?: string;
	readonly sessionFile?: string;
	readonly cwd: string;
	provider: string;
	model: string;
	thinking?: string;
	name?: string;
	readonly launchArgs: string[];

	state: RunState = "starting";
	hasStarted = false;
	error?: string;
	createdAt: string;
	updatedAt: string;
	activeToolName?: string;
	activeActivity?: string;
	lastUsage?: UsageSnapshot;
	readonly transcript: TranscriptItem[] = [];
	readonly pendingUiRequests: PendingUiRequest[] = [];
	readonly childStatuses = new Map<string, string>();
	lastAssistantMessage?: { content?: unknown; stopReason?: string; errorMessage?: string };
	lastHandledOnly = false;

	notifyOnSettle = false;
	autoStopOnSettle = false;
	idleParentTurns = 0;
	touchedAtParentTurn = 0;

	private turnParentMessages: string[] = [];
	private turnParentMessageCount = 0;
	private lastParentMessageText?: string;
	private turnTimer?: ReturnType<typeof setTimeout>;
	private turnAbortGraceTimer?: ReturnType<typeof setTimeout>;
	private turnTimedOutSeconds?: number;
	turnTimeoutAbortGraceMs = TURN_TIMEOUT_ABORT_GRACE_MS;
	private launchPromise?: Promise<void>;
	resolveLaunchOverride?: (rpcArgs: readonly string[]) => LaunchSpec;

	rpc?: RpcProcess;
	private stopping = false;
	private readonly waiters = new Set<Waiter>();
	private readonly registry: SubagentRegistry;

	constructor(
		registry: SubagentRegistry,
		init: {
			handle: string;
			parentSessionId: string;
			persistent: boolean;
			runDir?: string;
			sessionFile?: string;
			cwd: string;
			provider: string;
			model: string;
			thinking?: string;
			name?: string;
			launchArgs: string[];
			createdAt?: string;
			hasStarted?: boolean;
		},
	) {
		this.registry = registry;
		this.handle = init.handle;
		this.parentSessionId = init.parentSessionId;
		this.persistent = init.persistent;
		this.runDir = init.runDir;
		this.sessionFile = init.sessionFile;
		this.cwd = init.cwd;
		this.provider = init.provider;
		this.model = init.model;
		this.thinking = init.thinking;
		this.name = init.name;
		this.launchArgs = init.launchArgs;
		const now = init.createdAt ?? new Date().toISOString();
		this.createdAt = now;
		this.updatedAt = now;
		this.hasStarted = init.hasStarted ?? false;
	}

	get displayName(): string {
		return runDisplayName({ handle: this.handle, name: this.name });
	}

	get hasActiveWaiters(): boolean {
		return this.waiters.size > 0;
	}

	touch(): void {
		this.idleParentTurns = 0;
		this.touchedAtParentTurn = this.registry.getParentTurnSeq(this.parentSessionId);
	}

	private notifyChange(): void {
		this.updatedAt = new Date().toISOString();
		this.registry.notifySessionChange(this.parentSessionId);
	}

	private pushTranscript(item: TranscriptItem): void {
		this.transcript.push(item);
		if (this.transcript.length > MAX_TRANSCRIPT_ITEMS) {
			this.transcript.splice(0, this.transcript.length - MAX_TRANSCRIPT_ITEMS);
		}
	}

	private syncMetadata(patch: Partial<RunMetadata>): void {
		if (!this.persistent || !this.runDir) return;
		try {
			updateMetadata(this.runDir, patch);
		} catch {
			// Best-effort metadata sync: never crash an RPC event handler on transient disk errors.
		}
	}

	private clearPendingUiRequests(options: { sendCancel?: boolean } = {}): void {
		if (this.pendingUiRequests.length === 0) return;
		const cleared = this.pendingUiRequests.splice(0, this.pendingUiRequests.length);
		const bridge = this.registry.getBridge(this.parentSessionId);
		for (const item of cleared) {
			if (item.timer) clearTimeout(item.timer);
			if (options.sendCancel) {
				this.rpc?.sendUiResponse({ type: "extension_ui_response", id: item.request.id, cancelled: true });
			}
			bridge?.onBlockingUiRequestRemoved?.(this, item.request.id);
		}
	}

	private clearTurnTimers(): void {
		if (this.turnTimer) {
			clearTimeout(this.turnTimer);
			this.turnTimer = undefined;
		}
		if (this.turnAbortGraceTimer) {
			clearTimeout(this.turnAbortGraceTimer);
			this.turnAbortGraceTimer = undefined;
		}
	}

	private armTurnTimeout(timeoutSeconds: number): void {
		this.clearTurnTimers();
		this.turnTimer = setTimeout(() => {
			this.turnTimer = undefined;
			void this.handleTurnTimeout(timeoutSeconds);
		}, timeoutSeconds * 1000);
		this.turnTimer.unref();
	}

	private async handleTurnTimeout(timeoutSeconds: number): Promise<void> {
		if (this.stopping || !this.rpc?.isAlive || (this.state !== "busy" && this.state !== "starting")) {
			return;
		}
		this.turnTimedOutSeconds = timeoutSeconds;
		this.pushTranscript({
			kind: "notice",
			level: "warning",
			text: `Turn timed out after ${timeoutSeconds}s; aborting...`,
		});
		// Cancel pending blocking dialogs before abort so a tool awaiting UI input cannot stall cancellation.
		this.clearPendingUiRequests({ sendCancel: true });
		this.notifyChange();

		// Force-kill the child process tree if it ignores RPC abort past the grace window.
		const proc = this.rpc;
		this.turnAbortGraceTimer = setTimeout(() => {
			this.turnAbortGraceTimer = undefined;
			if (this.stopping || this.rpc !== proc || !proc.isAlive) return;
			if (this.state !== "busy" && this.state !== "starting") return;
			this.error = `Timed out after ${timeoutSeconds}s (subagent did not respond to abort)`;
			void proc.shutdown({ abortFirst: false, totalBudgetMs: 1200 });
		}, this.turnTimeoutAbortGraceMs);
		this.turnAbortGraceTimer.unref();

		await this.abort({ clearQueueFirst: true });
	}

	attachRpc(rpc: RpcProcess): void {
		this.rpc = rpc;
		this.stopping = false;
	}

	disarmSettleHooks(): void {
		this.notifyOnSettle = false;
		this.autoStopOnSettle = false;
	}

	handleEvent(event: JsonAgentSessionEvent): void {
		switch (event.type) {
			case "agent_start":
				this.state = "busy";
				this.hasStarted = true;
				this.lastHandledOnly = false;
				this.touch();
				// Clear previous turn's final message so an aborted turn never returns stale output.
				// Do NOT reset per-session-turn parent message tracking here: auto-retry emits another
				// low-level agent_start within the same session turn; reset only on agent_settled.
				this.lastAssistantMessage = undefined;
				this.error = undefined;
				this.syncMetadata({ state: "busy", hasStarted: true, error: undefined, suspended: undefined });
				this.notifyChange();
				return;

			case "entry_appended": {
				const entry = (event as { entry?: { type?: string; customType?: string; data?: unknown } }).entry;
				if (entry?.type !== "custom" || entry.customType !== PARENT_MESSAGE_CUSTOM_TYPE) return;
				const data = entry.data as { message?: unknown } | undefined;
				const rawMessage = typeof data?.message === "string" ? data.message.trim() : "";
				if (!rawMessage) return;
				if (this.turnParentMessageCount >= MAX_PARENT_MESSAGES_PER_TURN) return;
				this.turnParentMessageCount++;
				this.touch();

				if (this.waiters.size > 0) {
					// Parent is already waiting for this turn; fold into wait output instead of queueing an extra turn.
					this.turnParentMessages.push(rawMessage);
					return;
				}
				this.lastParentMessageText = rawMessage;
				const { text } = truncateUtf8(rawMessage, MAX_NOTIFICATION_BYTES);
				const firstLine = rawMessage.split("\n").find((l) => l.trim().length > 0) ?? "";
				this.registry.enqueueNotification(this.parentSessionId, {
					kind: "message",
					handle: this.handle,
					displayName: this.displayName,
					name: this.name,
					ok: true,
					autoStopped: false,
					content: `[Message from subagent ${this.displayName}]\n\n${text}`,
					body: text,
					summary: firstLine.slice(0, 120),
				});
				return;
			}

			case "agent_settled": {
				this.clearTurnTimers();
				this.state = "idle";
				this.activeToolName = undefined;
				this.activeActivity = undefined;
				// Record the parent turn when this run settled so finishing mid-turn never counts
				// that same turn as an idle turn.
				this.touch();
				// Safe point to clear stale extension UI prompts (never clear on tool_execution_end
				// because parallel tool calls may still be waiting on a sibling dialog).
				this.clearPendingUiRequests();
				this.syncMetadata({ state: "idle", hasStarted: this.hasStarted });

				// Capture waiter/hook state BEFORE resolveWaitersFromLatest clears this.waiters.
				const hadWaiters = this.waiters.size > 0;
				const latest = this.buildLatestWaitResult();
				const finalBody = latest?.output.replace(new RegExp(`^${this.handle} finished\\n\\n`), "").trim() ?? "";
				// Suppress notify completion only when message_parent already delivered the final text
				// (or assistant produced no distinct closing text), so interim progress updates never swallow the answer.
				const suppressRedundantNotify =
					this.lastParentMessageText !== undefined &&
					(latest?.ok ?? false) &&
					(finalBody.length === 0 ||
						finalBody === this.lastParentMessageText.trim() ||
						finalBody.length <= 80);
				const shouldNotify = !hadWaiters && this.notifyOnSettle && !suppressRedundantNotify;
				const shouldAutoStop = !hadWaiters && this.autoStopOnSettle;
				this.notifyOnSettle = false;
				this.autoStopOnSettle = false;

				this.notifyChange();
				this.resolveWaitersFromLatest();
				this.turnParentMessages = [];
				this.turnParentMessageCount = 0;
				this.lastParentMessageText = undefined;

				if (shouldNotify) {
					const rawOutput = latest?.output ?? `${this.handle} finished without an assistant response`;
					const strippedBody = rawOutput.replace(new RegExp(`^${this.handle} finished\\n\\n`), "").trim();
					const { text } = truncateUtf8(rawOutput, MAX_NOTIFICATION_BYTES);
					const { text: bodyText } = truncateUtf8(strippedBody || rawOutput, MAX_NOTIFICATION_BYTES);
					const firstLine = bodyText.split("\n").find((l) => l.trim().length > 0) ?? "";
					const statusTag = shouldAutoStop ? " (auto-stopped)" : "";
					this.registry.enqueueNotification(this.parentSessionId, {
						kind: "result",
						handle: this.handle,
						displayName: this.displayName,
						name: this.name,
						ok: latest?.ok ?? false,
						autoStopped: shouldAutoStop,
						content: `[Subagent ${this.displayName} ${latest?.ok ? "completed" : "failed"}${statusTag}]\n\n${text}`,
						body: bodyText,
						summary: firstLine.slice(0, 120),
					});
				}
				if (shouldAutoStop) {
					void this.registry.stop(this.parentSessionId, this.handle, "auto-stopped").catch(() => undefined);
				}
				return;
			}

			case "message_start": {
				const msg = event.message as unknown as Record<string, unknown> | undefined;
				if (!msg) return;
				if (msg.role === "user") {
					const text = extractUserText(msg);
					if (text) this.pushTranscript({ kind: "user", text });
				} else if (msg.role === "assistant") {
					this.pushTranscript({ kind: "assistant", thinking: "", text: "", streaming: true, revision: 0 });
				}
				this.notifyChange();
				return;
			}

			case "message_update": {
				const usage = event.usage;
				if (usage && typeof usage.totalTokens === "number") {
					this.lastUsage = {
						input: Number(usage.input ?? 0),
						output: Number(usage.output ?? 0),
						cacheRead: Number(usage.cacheRead ?? 0),
						cacheWrite: Number(usage.cacheWrite ?? 0),
						totalTokens: Number(usage.totalTokens ?? 0),
						costTotal: Number(usage.cost?.total ?? 0),
					};
				}
				const sub = event.assistantMessageEvent as unknown as Record<string, unknown> | undefined;
				if (!sub) return;
				let target = this.transcript.at(-1);
				if (!target || target.kind !== "assistant" || !target.streaming) {
					target = { kind: "assistant", thinking: "", text: "", streaming: true, revision: 0 };
					this.pushTranscript(target);
				}
				if (sub.type === "text_delta" && typeof sub.delta === "string") {
					target.text += sub.delta;
					target.revision += 1;
				} else if (sub.type === "text_end" && typeof sub.content === "string") {
					target.text = sub.content;
					target.revision += 1;
				} else if (sub.type === "thinking_delta" && typeof sub.delta === "string") {
					target.thinking += sub.delta;
					target.revision += 1;
				} else if (sub.type === "thinking_end" && typeof sub.content === "string") {
					target.thinking = sub.content;
					target.revision += 1;
				}
				this.notifyChange();
				return;
			}

			case "message_end": {
				const msg = event.message as unknown as {
					role?: string;
					content?: unknown;
					stopReason?: string;
					errorMessage?: string;
				};
				if (msg?.role !== "assistant") return;
				this.lastAssistantMessage = msg;
				// Keep assistant text separate from errorMessage so the console renders each once.
				const text = extractAssistantTextOnly(msg.content);
				const thinking = extractThinkingText(msg.content);
				const last = this.transcript.at(-1);
				if (last && last.kind === "assistant" && last.streaming) {
					last.text = text;
					last.thinking = thinking || last.thinking;
					last.streaming = false;
					last.stopReason = msg.stopReason;
					last.errorMessage = msg.errorMessage;
					last.revision += 1;
				} else {
					this.pushTranscript({
						kind: "assistant",
						thinking,
						text,
						streaming: false,
						stopReason: msg.stopReason,
						errorMessage: msg.errorMessage,
						revision: 1,
					});
				}
				this.notifyChange();
				return;
			}

			case "tool_execution_start":
				this.activeToolName = event.toolName;
				this.pushTranscript({
					kind: "tool",
					toolCallId: event.toolCallId,
					toolName: event.toolName,
					args: event.args,
					argsSummary: summarizeArgs(event.args),
					status: "running",
					output: "",
					revision: 0,
				});
				this.notifyChange();
				return;

			case "tool_execution_update": {
				const tool = this.findToolItem(event.toolCallId);
				if (tool) {
					const payload = extractToolResultPayload(event.partialResult);
					tool.output = payload.output;
					tool.resultContent = payload.content;
					tool.resultDetails = payload.details;
					tool.revision += 1;
					this.notifyChange();
				}
				return;
			}

			case "tool_execution_end": {
				const tool = this.findToolItem(event.toolCallId);
				if (tool) {
					const payload = extractToolResultPayload(event.result);
					tool.status = event.isError ? "error" : "done";
					tool.output = payload.output;
					tool.resultContent = payload.content;
					tool.resultDetails = payload.details;
					tool.durationMs = (event as { durationMs?: number }).durationMs;
					tool.revision += 1;
				}
				if (this.activeToolName === event.toolName) {
					const stillRunning = this.transcript.findLast(
						(item) => item.kind === "tool" && item.status === "running",
					);
					this.activeToolName = stillRunning?.kind === "tool" ? stillRunning.toolName : undefined;
				}
				this.notifyChange();
				return;
			}

			case "thinking_level_changed":
				this.thinking = event.level;
				this.syncMetadata({ thinking: event.level });
				this.notifyChange();
				return;

			case "auto_retry_start":
				this.activeActivity = `retrying ${event.attempt}/${event.maxAttempts}`;
				this.pushTranscript({
					kind: "notice",
					level: "warning",
					text: `Retrying (${event.attempt}/${event.maxAttempts} in ${event.delayMs}ms): ${event.errorMessage}`,
				});
				this.notifyChange();
				return;

			case "auto_retry_end":
				this.activeActivity = undefined;
				if (!event.success && event.finalError) {
					this.pushTranscript({ kind: "notice", level: "error", text: `Retry failed: ${event.finalError}` });
				}
				this.notifyChange();
				return;

			case "compaction_start":
				this.activeActivity = "compacting";
				this.pushTranscript({ kind: "notice", level: "info", text: `Compacting context (${event.reason})...` });
				this.notifyChange();
				return;

			case "compaction_end":
				this.activeActivity = undefined;
				if (event.errorMessage) {
					this.pushTranscript({ kind: "notice", level: "error", text: `Compaction failed: ${event.errorMessage}` });
				} else if (!event.aborted) {
					this.pushTranscript({ kind: "notice", level: "info", text: "Context compacted." });
				}
				this.notifyChange();
				return;

			default:
				return;
		}
	}

	private findToolItem(toolCallId: string): Extract<TranscriptItem, { kind: "tool" }> | undefined {
		for (let i = this.transcript.length - 1; i >= 0; i--) {
			const item = this.transcript[i];
			if (item?.kind === "tool" && item.toolCallId === toolCallId) return item;
		}
		return undefined;
	}

	handleUiRequest(request: RpcExtensionUIRequest): void {
		if (
			request.method === "select" ||
			request.method === "confirm" ||
			request.method === "input" ||
			request.method === "editor"
		) {
			const bridge = this.registry.getBridge(this.parentSessionId);
			const isReloading = this.registry.isReloading(this.parentSessionId);
			// Rule 4 & 7: cancel immediately when alwaysReject is active or when the parent has no
			// interactive UI; during `/reload`, buffer the request until the new bridge attaches.
			if (
				!isReloading &&
				(bridge?.confirmMode === "alwaysReject" ||
					!bridge ||
					!bridge.hasUI ||
					bridge.mode === "print" ||
					bridge.mode === "json")
			) {
				this.rpc?.sendUiResponse({ type: "extension_ui_response", id: request.id, cancelled: true });
				return;
			}
			if (bridge?.mode === "rpc" && bridge.forwardRpcDialog) {
				void bridge
					.forwardRpcDialog(request)
					.then((response) => this.rpc?.sendUiResponse(response))
					.catch(() => {
						this.rpc?.sendUiResponse({ type: "extension_ui_response", id: request.id, cancelled: true });
					});
				return;
			}

			const receivedAt = Date.now();
			const entry: PendingUiRequest = { request, receivedAt };
			if ("timeout" in request && typeof request.timeout === "number" && request.timeout > 0) {
				entry.timer = setTimeout(() => {
					this.removePendingUiRequest(request.id);
					this.notifyChange();
				}, request.timeout + 250);
				entry.timer.unref();
			}
			this.pendingUiRequests.push(entry);
			this.notifyChange();
			bridge?.onBlockingUiRequest?.(this, request, receivedAt);
			return;
		}

		if (request.method === "notify") {
			this.pushTranscript({
				kind: "notice",
				level: request.notifyType ?? "info",
				text: request.message,
			});
			this.notifyChange();
		} else if (request.method === "setStatus") {
			if (request.statusText === undefined) this.childStatuses.delete(request.statusKey);
			else this.childStatuses.set(request.statusKey, request.statusText);
			this.notifyChange();
		}
	}

	private removePendingUiRequest(id: string): PendingUiRequest | undefined {
		const idx = this.pendingUiRequests.findIndex((entry) => entry.request.id === id);
		if (idx === -1) return undefined;
		const [removed] = this.pendingUiRequests.splice(idx, 1);
		if (removed?.timer) clearTimeout(removed.timer);
		this.registry.getBridge(this.parentSessionId)?.onBlockingUiRequestRemoved?.(this, id);
		return removed;
	}

	respondToUiRequest(response: RpcExtensionUIResponse): boolean {
		const removed = this.removePendingUiRequest(response.id);
		if (!removed) return false;
		this.rpc?.sendUiResponse(response);
		this.notifyChange();
		return true;
	}

	handleExit(code: number | null, signal: NodeJS.Signals | null): void {
		this.clearTurnTimers();
		this.activeToolName = undefined;
		this.activeActivity = undefined;
		this.clearPendingUiRequests();
		const wasStopping = this.stopping;
		const hadWaiters = this.waiters.size > 0;
		const shouldNotify = !wasStopping && !hadWaiters && this.notifyOnSettle;
		const shouldAutoStop = !wasStopping && !hadWaiters && this.autoStopOnSettle;
		this.notifyOnSettle = false;
		this.autoStopOnSettle = false;
		this.turnParentMessages = [];
		this.turnParentMessageCount = 0;
		this.lastParentMessageText = undefined;
		this.rpc = undefined;

		if (!wasStopping) {
			// Any process exit not initiated by stop/suspend is an unexpected termination.
			const detail =
				this.error ||
				(signal ? `killed by ${signal}` : code === 0 ? "process exited unexpectedly" : `exited with code ${code ?? "unknown"}`);
			this.state = "error";
			this.error = detail;
			this.syncMetadata({ state: "error", error: detail, childPid: undefined });
			const exitMessage = `${this.handle} exited before finishing: ${detail}`;
			this.rejectWaiters(new Error(exitMessage));

			if (shouldNotify) {
				this.registry.enqueueNotification(this.parentSessionId, {
					kind: "result",
					handle: this.handle,
					displayName: this.displayName,
					name: this.name,
					ok: false,
					autoStopped: shouldAutoStop,
					content: `[Subagent ${this.displayName} exited]\n\n${exitMessage}`,
					body: exitMessage,
					summary: exitMessage.slice(0, 120),
				});
			}
			if (shouldAutoStop) {
				void this.registry.stop(this.parentSessionId, this.handle, "auto-stopped after exit").catch(() => undefined);
			}
		} else {
			this.state = "archived";
			this.rejectWaiters(new Error(`${this.handle} was stopped`));
		}
		this.notifyChange();
	}

	hydrateMessages(messages: readonly unknown[]): void {
		this.transcript.length = 0;
		for (const raw of messages) {
			if (typeof raw !== "object" || raw === null) continue;
			const msg = raw as {
				role?: string;
				content?: unknown;
				stopReason?: string;
				errorMessage?: string;
				toolCallId?: string;
				toolName?: string;
				details?: unknown;
				isError?: boolean;
				durationMs?: number;
			};
			if (msg.role === "user") {
				const text = extractUserText(msg);
				if (text) this.pushTranscript({ kind: "user", text });
			} else if (msg.role === "assistant") {
				this.lastAssistantMessage = msg;
				const text = extractAssistantTextOnly(msg.content);
				const thinking = extractThinkingText(msg.content);
				if (text || thinking || msg.errorMessage) {
					this.pushTranscript({
						kind: "assistant",
						thinking,
						text,
						streaming: false,
						stopReason: msg.stopReason,
						errorMessage: msg.errorMessage,
						revision: 1,
					});
				}
				if (Array.isArray(msg.content)) {
					for (const block of msg.content) {
						if (typeof block !== "object" || block === null) continue;
						const b = block as Record<string, unknown>;
						if (b.type === "toolCall" && typeof b.id === "string" && typeof b.name === "string") {
							this.pushTranscript({
								kind: "tool",
								toolCallId: b.id,
								toolName: b.name,
								args: b.arguments,
								argsSummary: summarizeArgs(b.arguments),
								status: "done",
								output: "",
								revision: 0,
							});
						}
					}
				}
			} else if (msg.role === "toolResult" && typeof msg.toolCallId === "string") {
				const tool = this.findToolItem(msg.toolCallId);
				if (tool) {
					const payload = extractToolResultPayload(msg);
					tool.status = msg.isError ? "error" : "done";
					tool.output = payload.output;
					tool.resultContent = payload.content;
					tool.resultDetails = payload.details;
					tool.durationMs = msg.durationMs;
					tool.revision += 1;
				}
			}
		}
	}

	/**
	 * Single-flight lazy relaunch for suspended persisted runs so concurrent
	 * sends never spawn duplicate OS processes and racing stops clean up safely.
	 */
	async ensureLaunched(): Promise<void> {
		if (this.rpc?.isAlive) return;
		if (this.launchPromise) return this.launchPromise;
		if (this.state !== "suspended") {
			throw new Error(`${this.handle} is not running`);
		}
		if (!this.persistent || !this.runDir || !this.sessionFile || !existsSync(this.sessionFile)) {
			throw new Error(`${this.handle} cannot be resumed (missing session file)`);
		}

		const task = (async () => {
			this.state = "starting";
			this.error = undefined;
			this.notifyChange();

			const rpc = new RpcProcess({
				onEvent: (event) => this.handleEvent(event),
				onUiRequest: (req) => this.handleUiRequest(req),
				onExit: (code, signal) => this.handleExit(code, signal),
			});

			try {
				const bridgeMode = this.registry.getBridge(this.parentSessionId)?.mode;
				rpc.start({
					cwd: this.cwd,
					args: this.registry.buildRpcArgs(this),
					env: {
						...process.env,
						PI_SUBAGENT_RUN_DIR: this.runDir,
						...(bridgeMode ? { PI_SUBAGENT_PARENT_MODE: bridgeMode } : {}),
					},
					resolveLaunch: this.resolveLaunchOverride,
				});
				this.attachRpc(rpc);

				const stateRes = await rpc.sendCommand({ type: "get_state" }, STARTUP_HANDSHAKE_MS);
				if (!stateRes.success) throw new Error(stateRes.error || "Failed to resume subagent");
				if (this.name) {
					await rpc
						.sendCommand({ type: "set_session_name", name: `subagent ${this.name}` }, 5_000)
						.catch(() => undefined);
				}

				if (this.stopping) {
					await rpc.shutdown({ abortFirst: false, totalBudgetMs: 800 });
					this.rpc = undefined;
					throw new Error(`${this.handle} was stopped`);
				}

				this.state = "idle";
				this.syncMetadata({
					parentPid: process.pid,
					childPid: rpc.pid,
					state: "idle",
					suspended: undefined,
					error: undefined,
				});
				this.notifyChange();
			} catch (error) {
				await rpc.shutdown({ abortFirst: false, totalBudgetMs: 500 });
				this.rpc = undefined;
				if (!this.stopping) {
					const message = error instanceof Error ? error.message : String(error);
					this.state = "error";
					this.error = message;
					this.syncMetadata({ state: "error", suspended: undefined, childPid: undefined, error: message });
					this.notifyChange();
				}
				throw error;
			} finally {
				this.launchPromise = undefined;
			}
		})();

		this.launchPromise = task;
		return task;
	}

	/**
	 * Always send atomic RPC `prompt` with `streamingBehavior` instead of branching
	 * on cached `this.state === "busy"` + `steer`/`follow_up`: if the child settles
	 * while the RPC is in flight, `prompt` atomically starts a new turn instead of
	 * stranding the message in an idle queue.
	 */
	async prompt(
		message: string,
		options: {
			images?: ImageContent[];
			followUp?: boolean;
			notifyOnSettle?: boolean;
			autoStop?: boolean;
			timeoutSeconds?: number;
		} = {},
	): Promise<{ verb: string; handled: boolean; autoStopped?: boolean }> {
		if (
			options.timeoutSeconds !== undefined &&
			(!Number.isInteger(options.timeoutSeconds) || options.timeoutSeconds <= 0)
		) {
			throw new Error("timeoutSeconds must be a positive integer");
		}
		this.touch();
		if (this.state === "suspended") {
			await this.ensureLaunched();
		}
		if (!this.rpc?.isAlive) throw new Error(`${this.handle} is not running`);

		const prevNotify = this.notifyOnSettle;
		const prevAutoStop = this.autoStopOnSettle;
		const wasBusy = this.state === "busy";
		const streamingBehavior = options.followUp ? "followUp" : "steer";

		// Arm settle hooks BEFORE awaiting RPC prompt so fast completions cannot race ahead.
		if (options.notifyOnSettle !== undefined) this.notifyOnSettle = options.notifyOnSettle;
		if (options.autoStop !== undefined) this.autoStopOnSettle = options.autoStop;

		if (!wasBusy) {
			this.clearTurnTimers();
			this.state = "busy";
			this.lastHandledOnly = false;
			this.turnTimedOutSeconds = undefined;
			this.lastAssistantMessage = undefined;
			this.error = undefined;
			this.notifyChange();
		}

		let res: Awaited<ReturnType<RpcProcess["sendCommand"]>>;
		try {
			res = await this.rpc.sendCommand({
				type: "prompt",
				message,
				streamingBehavior,
				...(options.images && options.images.length > 0 ? { images: options.images } : {}),
			});
		} catch (error) {
			this.notifyOnSettle = prevNotify;
			this.autoStopOnSettle = prevAutoStop;
			if (!wasBusy && this.state === "busy") {
				this.state = this.rpc?.isAlive ? "idle" : "error";
				this.error = error instanceof Error ? error.message : String(error);
				this.syncMetadata({ state: this.state, error: this.error });
				this.notifyChange();
			}
			throw error;
		}

		if (!res.success) {
			this.notifyOnSettle = prevNotify;
			this.autoStopOnSettle = prevAutoStop;
			if (!wasBusy) {
				this.state = "idle";
				this.error = res.error;
				this.syncMetadata({ state: "idle", error: res.error });
				this.notifyChange();
			}
			throw new Error(res.error);
		}

		const disposition =
			"data" in res ? (res.data as { disposition?: string } | undefined)?.disposition : undefined;

		if (disposition === "handled") {
			this.notifyOnSettle = prevNotify;
			this.autoStopOnSettle = prevAutoStop;
			if (!wasBusy) {
				this.hasStarted = true;
				this.lastHandledOnly = true;
				this.state = "idle";
				this.syncMetadata({ state: "idle", hasStarted: true });
				this.notifyChange();
				this.resolveWaiters({ ok: true, output: `${this.handle} handled prompt (no assistant turn started)\n` });
				if (options.autoStop) {
					await this.registry.stop(this.parentSessionId, this.handle, "auto-stopped").catch(() => undefined);
					return { verb: "Handled by", handled: true, autoStopped: true };
				}
			}
			return { verb: "Handled by", handled: true };
		}

		// Arm/refresh the per-turn timeout only while the turn is still active (a fast mock or
		// turn may already have settled before the prompt promise resumed).
		if (options.timeoutSeconds !== undefined && this.state === "busy") {
			this.armTurnTimeout(options.timeoutSeconds);
		}

		if (disposition === "queued") {
			return { verb: options.followUp ? "Queued follow-up for" : "Steered", handled: false };
		}

		return { verb: "Prompted", handled: false };
	}

	async clearQueue(): Promise<ClearedQueueResult> {
		if (!this.rpc?.isAlive) throw new Error(`${this.handle} is not running`);
		const res = await this.rpc.sendCommand({ type: "clear_queue" }, 5_000);
		if (!res.success) throw new Error(res.error || "Failed to clear queue");
		const data = ("data" in res ? res.data : undefined) as Partial<ClearedQueueResult> | undefined;
		return {
			steering: Array.isArray(data?.steering) ? data.steering : [],
			followUp: Array.isArray(data?.followUp) ? data.followUp : [],
		};
	}

	async abort(options: { clearQueueFirst?: boolean } = {}): Promise<ClearedQueueResult> {
		const cleared: ClearedQueueResult = { steering: [], followUp: [] };
		if (!this.rpc?.isAlive) return cleared;
		if (options.clearQueueFirst) {
			const res = await this.clearQueue().catch(() => cleared);
			cleared.steering.push(...res.steering);
			cleared.followUp.push(...res.followUp);
		}
		await this.rpc.sendCommand({ type: "abort" }, 10_000).catch(() => undefined);
		return cleared;
	}

	async rename(newName: string): Promise<void> {
		const normalized = normalizeRunName(newName);
		this.name = normalized;
		this.syncMetadata({ name: normalized });
		if (this.rpc?.isAlive) {
			await this.rpc
				.sendCommand({ type: "set_session_name", name: `subagent ${normalized}` }, 5_000)
				.catch(() => undefined);
		}
		this.notifyChange();
	}

	private buildLatestWaitResult(): WaitResult | undefined {
		if (this.lastHandledOnly) {
			return { ok: true, output: `${this.handle} handled prompt (no assistant turn started)\n` };
		}
		let msg = this.lastAssistantMessage;
		if (!msg && this.sessionFile) {
			msg = readLatestAssistantFromFile(this.sessionFile);
		}
		const timedOutSeconds = this.turnTimedOutSeconds;
		if (timedOutSeconds === undefined && !msg && this.turnParentMessages.length === 0) return undefined;

		const parts: string[] = [];
		if (this.turnParentMessages.length > 0) {
			parts.push(this.turnParentMessages.join("\n\n"));
		}
		if (msg) {
			// On timeout abort, omit synthetic abort errorMessage and keep any partial assistant prose.
			const assistantText = timedOutSeconds !== undefined ? extractAssistantTextOnly(msg.content) : extractAssistantText(msg);
			if (assistantText && !parts.some((p) => p.trim() === assistantText.trim())) {
				parts.push(assistantText);
			}
		}
		if (timedOutSeconds !== undefined) {
			const header = `${this.handle} timed out after ${timedOutSeconds}s (turn aborted)`;
			return {
				ok: false,
				output: parts.length > 0 ? `${header}\n\n${parts.join("\n\n")}\n` : `${header}\n`,
			};
		}
		const broken = msg?.stopReason === "error" || msg?.stopReason === "aborted";
		return {
			ok: !broken,
			output: `${this.handle} finished\n\n${parts.join("\n\n") || "(no response text)"}\n`,
		};
	}

	private resolveWaiters(result: WaitResult): void {
		for (const waiter of [...this.waiters]) {
			waiter.cleanup();
			waiter.resolve(result);
		}
	}

	private resolveWaitersFromLatest(): void {
		if (this.waiters.size === 0) return;
		const result = this.buildLatestWaitResult();
		if (result) {
			this.resolveWaiters(result);
		} else {
			this.rejectWaiters(new Error(`${this.handle} finished without an assistant response`));
		}
	}

	private rejectWaiters(error: Error): void {
		for (const waiter of [...this.waiters]) {
			waiter.cleanup();
			waiter.reject(error);
		}
	}

	wait(timeoutSeconds?: number, signal?: AbortSignal): Promise<WaitResult> {
		if (timeoutSeconds !== undefined && (!Number.isInteger(timeoutSeconds) || timeoutSeconds <= 0)) {
			return Promise.reject(new Error("timeoutSeconds must be a positive integer"));
		}
		this.touch();
		if (this.state === "error") {
			return Promise.reject(new Error(this.error || `${this.handle} failed`));
		}
		if (this.state === "archived") {
			return Promise.reject(new Error(`${this.handle} was stopped`));
		}
		if (this.hasStarted && (this.state === "idle" || this.state === "suspended")) {
			const immediate = this.buildLatestWaitResult();
			if (immediate) return Promise.resolve(immediate);
			return Promise.reject(new Error(`${this.handle} finished without an assistant response`));
		}
		if (signal?.aborted) {
			return Promise.reject(new Error("Subagent wait cancelled"));
		}

		return new Promise<WaitResult>((resolveWait, rejectWait) => {
			const onAbort = (): void => {
				cleanup();
				rejectWait(new Error("Subagent wait cancelled"));
			};
			let timer: ReturnType<typeof setTimeout> | undefined;
			if (timeoutSeconds !== undefined) {
				timer = setTimeout(() => {
					cleanup();
					rejectWait(new Error(`Timed out after ${timeoutSeconds}s waiting for ${this.handle}`));
				}, timeoutSeconds * 1000);
				timer.unref();
			}

			const cleanup = (): void => {
				if (timer) clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				this.waiters.delete(waiter);
			};
			const waiter: Waiter = { resolve: resolveWait, reject: rejectWait, cleanup };
			this.waiters.add(waiter);
			signal?.addEventListener("abort", onAbort, { once: true });
		});
	}

	async stopProcess(options: { abortFirst?: boolean; totalBudgetMs?: number } = {}): Promise<void> {
		this.stopping = true;
		this.clearTurnTimers();
		this.notifyOnSettle = false;
		this.autoStopOnSettle = false;
		this.clearPendingUiRequests();
		if (this.launchPromise) {
			await this.launchPromise.catch(() => undefined);
		}
		const proc = this.rpc;
		if (proc) {
			await proc.shutdown(options);
		}
		this.rpc = undefined;
	}
}

export interface SpawnDependencies {
	resolveLaunch?: (rpcArgs: readonly string[]) => LaunchSpec;
	runsDir?: string;
	turnTimeoutAbortGraceMs?: number;
}

interface SharedRegistryState {
	sessions: Map<string, Map<string, SubagentRun>>;
	bridges: Map<string, SessionUiBridge>;
	pendingNotifications: Map<string, CompletionNotification[]>;
	reloadingSessions: Set<string>;
	parentTurnSeq: Map<string, number>;
}

/**
 * Facade over a process-global run & notification store so live subagents and
 * buffered completion notifications survive `/reload` and `autoStop` without loss.
 */
export class SubagentRegistry {
	private readonly sessions: Map<string, Map<string, SubagentRun>>;
	private readonly bridges: Map<string, SessionUiBridge>;
	private readonly pendingNotifications: Map<string, CompletionNotification[]>;
	private readonly reloadingSessions: Set<string>;
	private readonly parentTurnSeq: Map<string, number>;

	constructor(state?: SharedRegistryState) {
		this.sessions = state?.sessions ?? new Map();
		this.bridges = state?.bridges ?? new Map();
		this.pendingNotifications = state?.pendingNotifications ?? new Map();
		this.reloadingSessions = state?.reloadingSessions ?? new Set();
		this.parentTurnSeq = state?.parentTurnSeq ?? new Map();
	}

	getParentTurnSeq(sessionId: string): number {
		return this.parentTurnSeq.get(sessionId) ?? 0;
	}

	recordParentUserTurn(sessionId: string): number {
		const next = this.getParentTurnSeq(sessionId) + 1;
		this.parentTurnSeq.set(sessionId, next);
		return next;
	}

	resetParentTurnSeq(sessionId: string): void {
		this.parentTurnSeq.delete(sessionId);
	}

	isReloading(sessionId: string): boolean {
		return this.reloadingSessions.has(sessionId);
	}

	private getSessionMap(sessionId: string): Map<string, SubagentRun> {
		let map = this.sessions.get(sessionId);
		if (!map) {
			map = new Map();
			this.sessions.set(sessionId, map);
		}
		return map;
	}

	attachBridge(sessionId: string, bridge: SessionUiBridge): void {
		this.bridges.set(sessionId, bridge);
	}

	detachBridge(sessionId: string): void {
		this.bridges.delete(sessionId);
	}

	getBridge(sessionId: string): SessionUiBridge | undefined {
		return this.bridges.get(sessionId);
	}

	notifySessionChange(sessionId: string): void {
		this.bridges.get(sessionId)?.onChange();
	}

	enqueueNotification(sessionId: string, notification: CompletionNotification): void {
		let queue = this.pendingNotifications.get(sessionId);
		if (!queue) {
			queue = [];
			this.pendingNotifications.set(sessionId, queue);
		}
		queue.push(notification);
		this.flushNotifications(sessionId);
	}

	flushNotifications(sessionId: string): void {
		const bridge = this.bridges.get(sessionId);
		if (!bridge?.deliverNotification) return;
		if (bridge.canDeliverNotification && !bridge.canDeliverNotification()) return;
		const queue = this.pendingNotifications.get(sessionId);
		if (!queue || queue.length === 0) return;
		const batch = queue.splice(0, queue.length);
		if (queue.length === 0) this.pendingNotifications.delete(sessionId);
		for (const item of batch) {
			bridge.deliverNotification(item);
		}
	}

	list(sessionId: string): SubagentRun[] {
		const map = this.sessions.get(sessionId);
		if (!map) return [];
		return [...map.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
	}

	get(sessionId: string, handle: string): SubagentRun {
		if (!isValidHandle(handle)) throw new Error(`Invalid subagent handle: ${handle}`);
		const run = this.sessions.get(sessionId)?.get(handle);
		if (!run) throw new Error(`Unknown subagent: ${handle}`);
		return run;
	}

	async spawn(
		params: SpawnParams,
		context: ParentSessionContext,
		deps: SpawnDependencies = {},
	): Promise<{ run: SubagentRun; handled: boolean; autoStopped?: boolean }> {
		if (process.env.PI_SUBAGENT_RUN_DIR) {
			throw new Error("Nested subagents are disabled");
		}
		const name = params.name !== undefined ? normalizeRunName(params.name) : undefined;
		const explicitModelOverride = params.provider !== undefined || params.model !== undefined;
		const provider = params.provider ?? context.provider;
		const model = params.model ?? context.model;
		const thinking = params.thinking ?? context.thinking;
		const cwd = params.cwd ? resolve(context.cwd, params.cwd) : context.cwd;

		if (!provider) throw new Error("No provider specified and no provider active in the calling session");
		if (!model) throw new Error("No model specified and no model active in the calling session");
		if (thinking !== undefined && !VALID_THINKING_LEVELS.has(thinking)) {
			throw new Error(`Invalid thinking level: ${thinking}`);
		}
		const bridgeMode = this.getBridge(context.sessionId)?.mode;
		const resolvedTools =
			params.tools !== undefined
				? resolveChildToolsArg(params.tools, { parentMode: bridgeMode, noExtensions: params.noExtensions })
				: undefined;
		if (!existsSync(cwd)) throw new Error(`Working directory not found: ${cwd}`);

		const hasPrompt = Boolean(params.prompt && params.prompt.trim().length > 0);
		const hasFiles = Boolean(params.files && params.files.length > 0);
		if (!hasPrompt && !hasFiles) {
			throw new Error("spawn requires prompt or files");
		}

		const prepared = preparePromptFiles(params.files ?? [], cwd);
		const initialMessage = buildInitialPrompt(params.prompt, prepared.textFilePaths);

		const persistent = Boolean(context.sessionFile);
		const runsDir = deps.runsDir ?? getRunsDir();
		const sessionMap = this.getSessionMap(context.sessionId);
		const handle = allocateHandle(new Set(sessionMap.keys()), persistent ? runsDir : undefined);

		const launchArgs: string[] = [];
		if (resolvedTools) launchArgs.push("--tools", resolvedTools);
		if (params.noExtensions) launchArgs.push("--no-extensions");
		if (params.noSkills) launchArgs.push("--no-skills");
		if (params.noPromptTemplates) launchArgs.push("--no-prompt-templates");
		if (params.noContextFiles) launchArgs.push("--no-context-files");

		let runDir: string | undefined;
		let sessionFile: string | undefined;
		if (persistent) {
			runDir = join(runsDir, handle);
			sessionFile = join(runDir, "session.jsonl");
			mkdirSync(runDir, { recursive: true, mode: 0o700 });
			writeFileSync(sessionFile, "", { mode: 0o600 });
		}

		const run = new SubagentRun(this, {
			handle,
			parentSessionId: context.sessionId,
			persistent,
			runDir,
			sessionFile,
			cwd,
			provider,
			model,
			thinking,
			name,
			launchArgs,
		});
		run.resolveLaunchOverride = deps.resolveLaunch;
		if (deps.turnTimeoutAbortGraceMs !== undefined) {
			run.turnTimeoutAbortGraceMs = deps.turnTimeoutAbortGraceMs;
		}

		const rpcArgs = this.buildRpcArgs(run);
		const rpc = new RpcProcess({
			onEvent: (event) => run.handleEvent(event),
			onUiRequest: (req) => run.handleUiRequest(req),
			onExit: (code, signal) => run.handleExit(code, signal),
		});

		const childEnv: NodeJS.ProcessEnv = {
			...process.env,
			PI_SUBAGENT_RUN_DIR: runDir ?? `ephemeral:${handle}`,
			...(bridgeMode ? { PI_SUBAGENT_PARENT_MODE: bridgeMode } : {}),
		};

		try {
			rpc.start({ cwd, args: rpcArgs, env: childEnv, resolveLaunch: deps.resolveLaunch });
			run.attachRpc(rpc);

			if (persistent && runDir && sessionFile) {
				writeMetadata({
					version: METADATA_VERSION,
					runtime: METADATA_RUNTIME,
					handle,
					name,
					parentSessionId: context.sessionId,
					parentSessionFile: context.sessionFile,
					parentPid: process.pid,
					childPid: rpc.pid,
					runDir,
					sessionFile,
					cwd,
					provider,
					model,
					thinking,
					launchArgs,
					state: "starting",
					hasStarted: false,
					createdAt: run.createdAt,
					updatedAt: run.updatedAt,
				});
			}

			// Structured read-only startup handshake: verify state.model and check catalog via
			// get_available_models without calling set_model (which would overwrite thinkingLevel).
			const stateRes = await rpc.sendCommand({ type: "get_state" }, STARTUP_HANDSHAKE_MS);
			if (!stateRes.success) {
				throw new Error(stateRes.error || "Subagent failed startup state handshake");
			}
			const state = ("data" in stateRes ? stateRes.data : undefined) as RpcSessionState | undefined;
			if (!state?.model) {
				throw new Error(`Subagent started without a model (requested ${provider}/${model})`);
			}
			if (
				state.model.provider.toLowerCase() !== provider.toLowerCase() ||
				state.model.id.toLowerCase() !== model.toLowerCase()
			) {
				throw new Error(
					`Subagent resolved model ${state.model.provider}/${state.model.id} instead of requested ${provider}/${model}`,
				);
			}

			if (explicitModelOverride) {
				const availRes = await rpc.sendCommand({ type: "get_available_models" }, STARTUP_HANDSHAKE_MS);
				if (availRes.success && "data" in availRes) {
					const models =
						(availRes.data as { models?: Array<{ provider: string; id: string }> } | undefined)?.models ?? [];
					const matched = models.some(
						(m) =>
							m.provider.toLowerCase() === provider.toLowerCase() &&
							m.id.toLowerCase() === model.toLowerCase(),
					);
					if (!matched) {
						throw new Error(`Model not found in available catalog: ${provider}/${model}`);
					}
				}
			}

			run.provider = state.model.provider;
			run.model = state.model.id;
			run.thinking = state.thinkingLevel;

			if (name) {
				await rpc
					.sendCommand({ type: "set_session_name", name: `subagent ${name}` }, 5_000)
					.catch(() => undefined);
			}

			sessionMap.set(handle, run);
			const isBackground = params.runMode === "background";
			const promptOutcome = await run.prompt(initialMessage, {
				images: prepared.images,
				notifyOnSettle: isBackground,
				autoStop: isBackground ? Boolean(params.autoStop) : false,
				timeoutSeconds: params.timeoutSeconds,
			});
			this.notifySessionChange(context.sessionId);
			return { run, handled: promptOutcome.handled, autoStopped: promptOutcome.autoStopped };
		} catch (error) {
			sessionMap.delete(handle);
			await run.stopProcess({ abortFirst: false, totalBudgetMs: 800 });
			if (persistent && runDir) removeRunDir(runDir);
			throw error;
		}
	}

	buildRpcArgs(run: SubagentRun): string[] {
		const args: string[] = [];
		if (run.persistent && run.sessionFile) {
			args.push("--session", run.sessionFile);
		} else {
			args.push("--no-session");
		}
		args.push("--provider", run.provider, "--model", run.model);
		// Always pass --thinking explicitly when set so colons in model IDs are never parsed as thinking suffixes.
		if (run.thinking) args.push("--thinking", run.thinking);
		args.push(...run.launchArgs);
		return args;
	}

	/**
	 * Terminate a subagent and remove it permanently from active use.
	 * Persistent runs keep their read-only session.jsonl archived on disk (marked
	 * `state: "archived"`, never resumed) until the parent session itself is deleted.
	 */
	async stop(sessionId: string, handle: string, reason = "stopped"): Promise<StoppedRunRecord> {
		const run = this.get(sessionId, handle);
		// Remove from active map synchronously BEFORE awaiting stopProcess so concurrent
		// stop() calls on the same handle cannot double-archive or double-emit onRunArchived.
		const removed = this.sessions.get(sessionId)?.delete(handle) ?? false;
		const toolCalls = run.transcript.filter((item) => item.kind === "tool").length;
		const record: StoppedRunRecord = {
			handle: run.handle,
			displayName: run.displayName,
			reason,
			sessionFile: run.persistent ? run.sessionFile : undefined,
			toolCalls,
			provider: run.provider,
			model: run.model,
		};
		await run.stopProcess({ abortFirst: run.state === "busy", totalBudgetMs: 1200 });
		if (removed) {
			if (run.persistent && run.runDir) {
				updateMetadata(run.runDir, {
					state: "archived",
					archivedAt: new Date().toISOString(),
					archiveReason: reason,
					suspended: undefined,
					childPid: undefined,
				});
			}
			this.bridges.get(sessionId)?.onRunArchived?.(record);
		}
		this.notifySessionChange(sessionId);
		return record;
	}

	async stopAll(sessionId: string, options: { idleOnly?: boolean; reason?: string } = {}): Promise<StoppedRunRecord[]> {
		const runs = this.list(sessionId).filter((run) =>
			options.idleOnly ? run.state !== "busy" && run.state !== "starting" : true,
		);
		const records: StoppedRunRecord[] = [];
		await Promise.all(
			runs.map(async (run) => {
				const rec = await this.stop(sessionId, run.handle, options.reason ?? "stopped").catch(() => undefined);
				if (rec) records.push(rec);
			}),
		);
		return records;
	}

	/**
	 * Advance idle-turn counters using exact parent user-turn sequence numbers so
	 * chained follow-up prompts count accurately without prematurely archiving a
	 * subagent spawned or used on a later turn in the same chain.
	 */
	async onParentTurnSettled(
		sessionId: string,
		maxIdleTurns: number,
		isViewingHandle: (handle: string) => boolean = () => false,
	): Promise<StoppedRunRecord[]> {
		const currentSeq = this.getParentTurnSeq(sessionId);
		const runs = this.list(sessionId);
		const toReclaim: Array<{ handle: string; idleTurns: number }> = [];

		for (const run of runs) {
			if (
				run.state === "busy" ||
				run.state === "starting" ||
				run.pendingUiRequests.length > 0 ||
				run.hasActiveWaiters ||
				isViewingHandle(run.handle)
			) {
				run.touchedAtParentTurn = currentSeq;
				continue;
			}
			const elapsed = Math.max(0, currentSeq - run.touchedAtParentTurn);
			if (elapsed === 0 || maxIdleTurns <= 0) continue;
			run.idleParentTurns = elapsed;
			if (run.idleParentTurns >= maxIdleTurns) {
				toReclaim.push({
					handle: run.handle,
					idleTurns: run.idleParentTurns,
				});
			}
		}

		const reclaimed: StoppedRunRecord[] = [];
		if (toReclaim.length > 0) {
			await Promise.all(
				toReclaim.map(async (entry) => {
					const rec = await this.stop(
						sessionId,
						entry.handle,
						`idle for ${entry.idleTurns} parent turns`,
					).catch(() => undefined);
					if (rec) reclaimed.push(rec);
				}),
			);
		}
		return reclaimed;
	}

	/**
	 * Replay buffered blocking UI requests after reload settles (past dismissReloadBox),
	 * or reject them immediately if the reloaded config switched to alwaysReject.
	 */
	replayPendingUiRequests(sessionId: string): void {
		const bridge = this.bridges.get(sessionId);
		if (!bridge) return;
		for (const run of this.list(sessionId)) {
			const snapshot = [...run.pendingUiRequests];
			for (const pending of snapshot) {
				if (bridge.confirmMode === "alwaysReject" || !bridge.hasUI || bridge.mode === "print" || bridge.mode === "json") {
					run.respondToUiRequest({ type: "extension_ui_response", id: pending.request.id, cancelled: true });
				} else if (bridge.mode === "rpc" && bridge.forwardRpcDialog) {
					void bridge
						.forwardRpcDialog(pending.request)
						.then((response) => run.respondToUiRequest(response))
						.catch(() => {
							run.respondToUiRequest({ type: "extension_ui_response", id: pending.request.id, cancelled: true });
						});
				} else {
					bridge.onBlockingUiRequest?.(run, pending.request, pending.receivedAt);
				}
			}
		}
	}

	async onSessionStart(
		context: ParentSessionContext,
		reason: string,
		bridge: SessionUiBridge,
		deps: SpawnDependencies = {},
	): Promise<void> {
		this.reloadingSessions.delete(context.sessionId);
		this.attachBridge(context.sessionId, bridge);
		if (reason === "reload") {
			// Reject immediately if reloaded into alwaysReject; interactive replay is triggered
			// by the caller after Pi's reload box finishes dismissing.
			if (bridge.confirmMode === "alwaysReject") {
				this.replayPendingUiRequests(context.sessionId);
			}
			this.notifySessionChange(context.sessionId);
			return;
		}

		const runsDir = deps.runsDir ?? getRunsDir();
		pruneOrphanRuns(context.sessionId, { runsDir });

		if (!context.sessionFile) {
			this.notifySessionChange(context.sessionId);
			return;
		}

		// Lazy resume: restore suspended v3 runs from disk without spawning OS processes
		// until the parent or user actually sends a prompt to them. Archived runs are never restored.
		const sessionMap = this.getSessionMap(context.sessionId);
		const persisted = listPersistedRuns(context.sessionId, runsDir);
		for (const meta of persisted) {
			if (sessionMap.has(meta.handle)) continue;
			if (meta.state === "archived") continue;
			if (!meta.suspended || meta.state === "error") continue;
			if (!existsSync(meta.sessionFile)) {
				removeRunDir(meta.runDir);
				continue;
			}
			if (!meta.hasStarted) {
				updateMetadata(meta.runDir, {
					state: "error",
					suspended: undefined,
					error: "Subagent was suspended before starting its first turn",
				});
				continue;
			}

			const run = new SubagentRun(this, {
				handle: meta.handle,
				parentSessionId: meta.parentSessionId,
				persistent: true,
				runDir: meta.runDir,
				sessionFile: meta.sessionFile,
				cwd: meta.cwd,
				provider: meta.provider,
				model: meta.model,
				thinking: meta.thinking,
				name: meta.name,
				launchArgs: meta.launchArgs ?? [],
				createdAt: meta.createdAt,
				hasStarted: true,
			});
			run.resolveLaunchOverride = deps.resolveLaunch;
			run.state = "suspended";
			run.touchedAtParentTurn = this.getParentTurnSeq(context.sessionId);
			run.hydrateMessages(readBranchMessagesFromFile(meta.sessionFile));
			updateMetadata(meta.runDir, {
				parentPid: process.pid,
				childPid: undefined,
				state: "suspended",
				suspended: true,
				error: undefined,
			});
			sessionMap.set(run.handle, run);
		}

		this.notifySessionChange(context.sessionId);
	}

	async onSessionShutdown(sessionId: string, reason: string): Promise<void> {
		this.detachBridge(sessionId);
		if (reason === "reload") {
			this.reloadingSessions.add(sessionId);
			return;
		}
		this.reloadingSessions.delete(sessionId);

		this.pendingNotifications.delete(sessionId);
		this.resetParentTurnSeq(sessionId);

		const map = this.sessions.get(sessionId);
		if (!map || map.size === 0) return;
		const runs = [...map.values()];
		this.sessions.delete(sessionId);

		// Disarm settle hooks and mark persisted runs suspended before shutting down
		// so no notifications leak into replacement sessions and lazily-loaded runs stay intact.
		for (const run of runs) {
			run.disarmSettleHooks();
			if (run.persistent && run.runDir) {
				if (run.state === "suspended" || run.rpc?.isAlive) {
					updateMetadata(run.runDir, { state: "suspended", suspended: true, childPid: undefined });
				} else {
					updateMetadata(run.runDir, {
						state: "archived",
						archivedAt: new Date().toISOString(),
						archiveReason: "exited before parent shutdown",
						suspended: undefined,
						childPid: undefined,
					});
				}
			}
		}

		await Promise.all(
			runs.map((run) =>
				run.stopProcess({
					abortFirst: run.state === "busy",
					totalBudgetMs: SHUTDOWN_BUDGET_MS,
				}),
			),
		);
	}
}

const REGISTRY_STATE_SYMBOL = Symbol.for("pi-subagent.state.v1");

export function getSubagentRegistry(): SubagentRegistry {
	const g = globalThis as Record<symbol, unknown>;
	if (!g[REGISTRY_STATE_SYMBOL]) {
		g[REGISTRY_STATE_SYMBOL] = {
			sessions: new Map<string, Map<string, SubagentRun>>(),
			bridges: new Map<string, SessionUiBridge>(),
			pendingNotifications: new Map<string, CompletionNotification[]>(),
			reloadingSessions: new Set<string>(),
			parentTurnSeq: new Map<string, number>(),
		} satisfies SharedRegistryState;
	} else {
		const existing = g[REGISTRY_STATE_SYMBOL] as Partial<SharedRegistryState>;
		if (!existing.pendingNotifications) {
			existing.pendingNotifications = new Map<string, CompletionNotification[]>();
		}
		if (!existing.reloadingSessions) {
			existing.reloadingSessions = new Set<string>();
		}
		if (!existing.parentTurnSeq) {
			existing.parentTurnSeq = new Map<string, number>();
		}
	}
	return new SubagentRegistry(g[REGISTRY_STATE_SYMBOL] as SharedRegistryState);
}
