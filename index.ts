import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Container, MouseRegion, Spacer, Text, type Component } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import {
	describeSubagentConfig,
	readSubagentConfig,
	reconcileActiveTools,
	type RunMode,
	type SubagentConfig,
} from "./src/config.ts";
import { openSubagentConsole, type ConsoleController } from "./src/console.ts";
import {
	getSubagentRegistry,
	MAX_PARENT_MESSAGES_PER_TURN,
	PARENT_MESSAGE_CUSTOM_TYPE,
	type BlockingUiRequest,
	type CompletionNotification,
	type ParentSessionContext,
	type SessionUiBridge,
	type StoppedRunRecord,
	type SubagentRun,
} from "./src/manager.ts";

const SUBAGENT_RESULT_CUSTOM_TYPE = "subagent-result";
const SUBAGENT_LIFECYCLE_ENTRY_TYPE = "subagent-lifecycle";

type SubagentLifecycleEntry = StoppedRunRecord;

function buildSubagentParameters(config: SubagentConfig) {
	const isBackground = config.defaultRunMode === "background";
	const actionLiterals = isBackground
		? [
				Type.Literal("spawn"),
				Type.Literal("list"),
				Type.Literal("status"),
				Type.Literal("send"),
				Type.Literal("rename"),
				Type.Literal("stop"),
			]
		: [
				Type.Literal("spawn"),
				Type.Literal("list"),
				Type.Literal("status"),
				Type.Literal("wait"),
				Type.Literal("send"),
				Type.Literal("rename"),
				Type.Literal("stop"),
			];
	const actionSchema = Type.Union(actionLiterals, {
		description: isBackground
			? "Command to run (spawn/send run asynchronously in background; completion arrives automatically when done)"
			: "Command to run (spawn/send run in foreground and return the final response)",
	});

	return Type.Object({
		action: actionSchema,
		handle: Type.Optional(
			Type.String({
				description: "Subagent handle from spawn. Required for every action except spawn, list, and stop with all: true.",
			}),
		),
		name: Type.Optional(
			Type.String({ description: "spawn: display name, 1 to 64 characters. rename: the new name." }),
		),
		prompt: Type.Optional(Type.String({ description: "spawn: task text for the subagent's first user turn." })),
		files: Type.Optional(
			Type.Array(Type.String(), {
				description:
					"spawn: file paths to pass to the subagent (supported PNG/JPEG/GIF/WebP images attach as prompt images; other files pass as resolved absolute paths in the prompt text).",
			}),
		),
		provider: Type.Optional(Type.String({ description: "spawn: model provider. Defaults to the calling session's." })),
		model: Type.Optional(Type.String({ description: "spawn: model id. Defaults to the calling session's." })),
		thinking: Type.Optional(Type.String({ description: "spawn: thinking level. Defaults to the calling session's." })),
		cwd: Type.Optional(Type.String({ description: "spawn: working directory. Defaults to the calling session's." })),
		tools: Type.Optional(
			Type.String({
				description:
					"spawn: comma-separated work tools — plain names replace defaults (e.g. read,grep,find,ls for read-only; message_parent is kept automatically in interactive/RPC parent sessions unless noExtensions is true), or +name/-name edits them. Do not mix forms. Omit to use configured defaults.",
			}),
		),
		noExtensions: Type.Optional(Type.Boolean({ description: "spawn: disable extension discovery in the child." })),
		noSkills: Type.Optional(Type.Boolean({ description: "spawn: disable skills in the child." })),
		noPromptTemplates: Type.Optional(Type.Boolean({ description: "spawn: disable prompt templates in the child." })),
		noContextFiles: Type.Optional(
			Type.Boolean({ description: "spawn: ignore repository instruction files in the child." }),
		),
		autoStop: Type.Optional(
			Type.Boolean({
				description:
					"spawn: automatically stop and archive the subagent once its turn settles (default false so subagents stay inspectable for follow-ups).",
			}),
		),
		message: Type.Optional(Type.String({ description: "send: message for the subagent." })),
		followUp: Type.Optional(
			Type.Boolean({ description: "send: queue the message after the current turn instead of steering it." }),
		),
		timeoutSeconds: Type.Optional(
			Type.Number({
				description: isBackground
					? `spawn/send: max turn duration in seconds before the subagent's turn is automatically aborted. Defaults to configured defaultTimeoutSeconds (${config.defaultTimeoutSeconds}).`
					: `spawn/send: max turn duration in seconds before the subagent's turn is automatically aborted; wait: max seconds to wait. Defaults to configured defaultTimeoutSeconds (${config.defaultTimeoutSeconds}).`,
			}),
		),
		all: Type.Optional(
			Type.Boolean({
				description: "stop: stop all subagents of this session (mutually exclusive with handle).",
			}),
		),
		idleOnly: Type.Optional(
			Type.Boolean({
				description: "stop (with all: true): only remove non-running subagents (idle, suspended, error).",
			}),
		),
	});
}

type SubagentToolParams = Omit<Static<ReturnType<typeof buildSubagentParameters>>, "action"> & {
	action: "spawn" | "list" | "status" | "wait" | "send" | "rename" | "stop";
};

function parentContextFrom(ctx: ExtensionContext): ParentSessionContext {
	return {
		sessionId: ctx.sessionManager.getSessionId(),
		sessionFile: ctx.sessionManager.getSessionFile(),
		provider: ctx.model?.provider,
		model: ctx.model?.id,
		thinking: ctx.thinkingLevel,
		cwd: ctx.cwd,
	};
}

function formatRunLine(run: SubagentRun): string {
	const thinking = run.thinking ?? "default";
	const pending = run.pendingUiRequests.length > 0 ? `  [waiting-ui:${run.pendingUiRequests.length}]` : "";
	const err = run.state === "error" && run.error ? `  ${run.error}` : "";
	return `${run.displayName}  ${run.state.padEnd(8)}  ${run.provider}/${run.model}  ${thinking}${pending}${err}`;
}

function validateTimeoutSeconds(timeoutSeconds: number | undefined, defaultTimeoutSeconds: number): number {
	const resolved = timeoutSeconds ?? defaultTimeoutSeconds;
	if (!Number.isInteger(resolved) || resolved <= 0) {
		throw new Error("timeoutSeconds must be a positive integer");
	}
	return resolved;
}

function resolveEffectiveRunMode(
	defaultMode: RunMode,
	parentMode: ExtensionContext["mode"],
): RunMode {
	const isOneShotParent = parentMode === "print" || parentMode === "json";
	// Rule 7: enforce at runtime rather than relying on a prompt warning in one-shot modes.
	return isOneShotParent ? "foreground" : defaultMode;
}

export function createSubagentTool(config: SubagentConfig) {
	const registry = getSubagentRegistry();
	const parameters = buildSubagentParameters(config);
	const isBackgroundDefault = config.defaultRunMode === "background";
	const summaryLine = isBackgroundDefault
		? "Manage live, interactive Pi subagents (interactive sessions run in background: spawn/send return immediately and deliver completion asynchronously; print/json runs block)."
		: "Manage live, interactive Pi subagents (runs execute in foreground: spawn/send wait and return the final response).";
	const actionLines = [
		isBackgroundDefault
			? `- spawn: start a subagent in background (returns handle immediately and delivers completion card asynchronously; print/json runs block). Each turn is automatically aborted after timeoutSeconds (default ${config.defaultTimeoutSeconds}s). Pass autoStop: true for one-shot tasks.`
			: `- spawn: start a subagent in foreground (waits inside the call and returns handle + final response). Each turn is automatically aborted after timeoutSeconds (default ${config.defaultTimeoutSeconds}s). Pass autoStop: true for one-shot tasks.`,
		"- list: show the subagents spawned by this session with their state.",
		"- status: show one subagent's state.",
		...(isBackgroundDefault
			? []
			: ["- wait: block until a running subagent finishes its turn and return its final message (e.g. after cancelling a foreground wait)."]),
		`- send: prompt an idle subagent, steer a busy one, or queue a follow-up with followUp; runs in ${config.defaultRunMode} and refreshes the turn timeout (default ${config.defaultTimeoutSeconds}s).`,
		"- rename: change the display name.",
		"- stop: terminate the subagent (archiving its read-only log for persistent sessions, or removing it for ephemeral sessions); supports all: true and idleOnly: true.",
	];
	const description = `${summaryLine} Each subagent runs in its own isolated Pi process with its own context, so it can investigate or implement work without crowding this conversation.

Actions:
${actionLines.join("\n")}

Subagents inherit provider, model, thinking, cwd, default tools, and resources (omit unless overriding), persist across turns until stopped (unless autoStop: true), and cannot spawn nested subagents.`;

	return defineTool({
		name: "subagent",
		exposure: config.exposure,
		label: "Subagent",
		description,
		promptSnippet: "spawn and manage live, interactive Pi subagents in isolated processes",
		promptGuidelines: [
			isBackgroundDefault
				? `Use the subagent tool for independent reviews, investigations, and delegated implementation instead of doing everything in one context. Runs start in background — end your turn after spawning/sending so completion arrives asynchronously. Pass autoStop: true for one-shot tasks or stop subagents you no longer need.`
				: `Use the subagent tool for independent reviews, investigations, and delegated implementation instead of doing everything in one context. Runs execute in foreground by default. Pass autoStop: true for one-shot tasks or stop subagents you no longer need.`,
		],
		parameters,
		async execute(_toolCallId, params: SubagentToolParams, signal, onUpdate, ctx) {
			const parent = parentContextFrom(ctx);
			try {
				switch (params.action) {
					case "spawn": {
						const runMode = resolveEffectiveRunMode(config.defaultRunMode, ctx.mode);
						const timeoutSeconds = validateTimeoutSeconds(params.timeoutSeconds, config.defaultTimeoutSeconds);
						const autoStop = Boolean(params.autoStop);

						const { run, autoStopped } = await registry.spawn(
							{ ...params, runMode, autoStop, timeoutSeconds },
							parent,
						);

						if (runMode === "background") {
							const meta = autoStop
								? `turn timeout: ${timeoutSeconds}s, auto-stop enabled`
								: `turn timeout: ${timeoutSeconds}s`;
							const suffix = autoStopped
								? "\nAuto-stopped after handling prompt.\n"
								: `\nRunning in background (${meta}) — result will be delivered automatically when done; end your turn now.\nInspect: /subagent\n`;
							return {
								content: [
									{
										type: "text" as const,
										text: `Spawned ${run.displayName}\nState: ${run.state}${suffix}`,
									},
								],
								details: { action: params.action, handle: run.handle, ok: true },
								isError: false,
							};
						}

						// runMode === "foreground": report handle immediately, then await turn settlement
						// (the per-turn timeout lives on SubagentRun so there is no competing wait timer).
						onUpdate?.({
							content: [{ type: "text" as const, text: `Spawned ${run.displayName} (running...)\nInspect: /subagent\n` }],
							details: { action: params.action, handle: run.handle, ok: true },
						});

						let waitRes: { ok: boolean; output: string };
						try {
							waitRes = await run.wait(undefined, signal);
						} catch (waitErr) {
							// Parent AbortSignal cancel or unexpected exit: keep a still-alive child running (bounded by its turn timer).
							const errMsg = waitErr instanceof Error ? waitErr.message : String(waitErr);
							const stillAlive = run.rpc?.isAlive;
							const actions = config.defaultRunMode === "foreground" ? "wait/stop" : "stop";
							const hint = stillAlive
								? `Subagent ${run.displayName} is still running; inspect with /subagent or use ${actions} with handle ${run.handle}.`
								: `Subagent ${run.displayName} is no longer running (handle ${run.handle}).`;
							return {
								content: [{ type: "text" as const, text: `${errMsg}\n${hint}\n` }],
								details: { action: params.action, handle: run.handle, ok: false },
								isError: true,
							};
						}

						let stoppedNote = "";
						if (autoStop && !autoStopped && registry.list(parent.sessionId).some((r) => r.handle === run.handle)) {
							await registry.stop(parent.sessionId, run.handle, "auto-stopped").catch(() => undefined);
							stoppedNote = " (auto-stopped)";
						} else if (autoStopped) {
							stoppedNote = " (auto-stopped)";
						}

						return {
							content: [
								{
									type: "text" as const,
									text: `Spawned ${run.displayName}${stoppedNote}\n\n${waitRes.output}`,
								},
							],
							details: { action: params.action, handle: run.handle, ok: waitRes.ok },
							isError: !waitRes.ok,
						};
					}
					case "list": {
						const runs = registry.list(parent.sessionId);
						const text = runs.length === 0 ? "No subagents\n" : `${runs.map(formatRunLine).join("\n")}\n`;
						return {
							content: [{ type: "text" as const, text }],
							details: { action: params.action, ok: true },
							isError: false,
						};
					}
					case "status": {
						if (!params.handle) throw new Error("status requires a handle");
						const run = registry.get(parent.sessionId, params.handle);
						const err = run.error ? `\nError: ${run.error}` : "";
						const pending =
							run.pendingUiRequests.length > 0 ? `\nPending UI requests: ${run.pendingUiRequests.length}` : "";
						return {
							content: [
								{
									type: "text" as const,
									text: `${run.displayName}: ${run.state} (${run.provider}/${run.model}, ${run.thinking ?? "default"})${pending}${err}\n`,
								},
							],
							details: { action: params.action, handle: run.handle, ok: true },
							isError: false,
						};
					}
					case "rename": {
						if (!params.handle || !params.name) throw new Error("rename requires handle and name");
						const run = registry.get(parent.sessionId, params.handle);
						await run.rename(params.name);
						return {
							content: [{ type: "text" as const, text: `Renamed ${run.displayName}\n` }],
							details: { action: params.action, handle: run.handle, ok: true },
							isError: false,
						};
					}
					case "send": {
						if (!params.handle || !params.message) throw new Error("send requires handle and message");
						const runMode = resolveEffectiveRunMode(config.defaultRunMode, ctx.mode);
						const timeoutSeconds = validateTimeoutSeconds(params.timeoutSeconds, config.defaultTimeoutSeconds);
						const run = registry.get(parent.sessionId, params.handle);

						// Disarm any prior notify/autoStop hook when switching into foreground wait.
						const { verb, handled } = await run.prompt(params.message, {
							followUp: params.followUp,
							notifyOnSettle: runMode === "background",
							...(runMode === "foreground" ? { autoStop: false } : {}),
							timeoutSeconds,
						});

						if (runMode === "background" || handled) {
							const suffix =
								runMode === "background" && !handled
									? ` [background, turn timeout: ${timeoutSeconds}s — result will be delivered automatically when done; end your turn now]`
									: "";
							return {
								content: [{ type: "text" as const, text: `${verb} ${run.displayName}${suffix}\n` }],
								details: { action: params.action, handle: run.handle, ok: true },
								isError: false,
							};
						}

						onUpdate?.({
							content: [{ type: "text" as const, text: `${verb} ${run.displayName} (waiting...)\n` }],
							details: { action: params.action, handle: run.handle, ok: true },
						});

						try {
							const waitRes = await run.wait(undefined, signal);
							return {
								content: [{ type: "text" as const, text: waitRes.output }],
								details: { action: params.action, handle: run.handle, ok: waitRes.ok },
								isError: !waitRes.ok,
							};
						} catch (waitErr) {
							const errMsg = waitErr instanceof Error ? waitErr.message : String(waitErr);
							const actions = config.defaultRunMode === "foreground" ? "wait/stop" : "stop";
							const hint = run.rpc?.isAlive
								? `Subagent ${run.displayName} is still running; inspect with /subagent or use ${actions} with handle ${run.handle}.`
								: `Subagent ${run.displayName} is no longer running (handle ${run.handle}).`;
							return {
								content: [{ type: "text" as const, text: `${errMsg}\n${hint}\n` }],
								details: { action: params.action, handle: run.handle, ok: false },
								isError: true,
							};
						}
					}
					case "wait": {
						if (resolveEffectiveRunMode(config.defaultRunMode, ctx.mode) === "background") {
							throw new Error(
								"wait is unavailable in background mode; results are delivered automatically when the subagent finishes (end your turn instead)",
							);
						}
						if (!params.handle) throw new Error("wait requires a handle");
						const timeoutSeconds = validateTimeoutSeconds(params.timeoutSeconds, config.defaultTimeoutSeconds);
						const run = registry.get(parent.sessionId, params.handle);
						const res = await run.wait(timeoutSeconds, signal);
						return {
							content: [{ type: "text" as const, text: res.output }],
							details: { action: params.action, handle: run.handle, ok: res.ok },
							isError: !res.ok,
						};
					}
					case "stop": {
						if (params.all) {
							if (params.handle) throw new Error("stop cannot combine handle with all: true");
							const records = await registry.stopAll(parent.sessionId, {
								idleOnly: Boolean(params.idleOnly),
								reason: "stopped by parent",
							});
							const text =
								records.length === 0
									? params.idleOnly
										? "No idle subagents to stop\n"
										: "No subagents to stop\n"
									: `Stopped ${records.length} subagent(s): ${records.map((r) => r.displayName).join(", ")}\n`;
							return {
								content: [{ type: "text" as const, text }],
								details: { action: params.action, ok: true },
								isError: false,
							};
						}
						if (params.idleOnly) throw new Error("idleOnly requires all: true");
						if (!params.handle) throw new Error("stop requires a handle (or all: true)");
						const record = await registry.stop(parent.sessionId, params.handle, "stopped by parent");
						return {
							content: [{ type: "text" as const, text: `Stopped ${record.displayName}\n` }],
							details: { action: params.action, handle: params.handle, ok: true },
							isError: false,
						};
					}
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					content: [{ type: "text" as const, text: `${message}\n` }],
					details: { action: params.action, ok: false },
					isError: true,
				};
			}
		},
	});
}

function buildDelegationPrompt(task: string): string {
	return [
		"Use the subagent tool to handle the request below in a dedicated subagent (pass autoStop: true if this is a one-shot task).",
		'If subagent is not directly declared, reach it through codemode (api("subagent") / tools.subagent({ action: ... })) or load it with tool_search.',
		"",
		task,
	].join("\n");
}

async function forwardDialogViaParentUi(
	ctx: ExtensionContext,
	request: BlockingUiRequest,
): Promise<
	| { type: "extension_ui_response"; id: string; value: string }
	| { type: "extension_ui_response"; id: string; confirmed: boolean }
	| { type: "extension_ui_response"; id: string; cancelled: true }
> {
	if (request.method === "select") {
		const value = await ctx.ui.select(request.title, request.options, { timeout: request.timeout });
		return value === undefined
			? { type: "extension_ui_response", id: request.id, cancelled: true }
			: { type: "extension_ui_response", id: request.id, value };
	}
	if (request.method === "confirm") {
		const confirmed = await ctx.ui.confirm(request.title, request.message, { timeout: request.timeout });
		return { type: "extension_ui_response", id: request.id, confirmed };
	}
	if (request.method === "input") {
		const value = await ctx.ui.input(request.title, request.placeholder, { timeout: request.timeout });
		return value === undefined
			? { type: "extension_ui_response", id: request.id, cancelled: true }
			: { type: "extension_ui_response", id: request.id, value };
	}
	const value = await ctx.ui.editor(request.title, request.prefill);
	return value === undefined
		? { type: "extension_ui_response", id: request.id, cancelled: true }
		: { type: "extension_ui_response", id: request.id, value };
}

type TransitionReason = "compact" | "tree" | "reload";

/**
 * Single delivery gate covering every non-streaming parent transition
 * (compaction, branch summarization, extension reload) and missing-model fallback.
 */
class ParentDeliveryGate {
	private readonly blocked = new Set<TransitionReason>();
	private flushTimer?: ReturnType<typeof setTimeout>;
	private treePollTimer?: ReturnType<typeof setInterval>;
	private readonly onFlush: () => void;

	constructor(onFlush: () => void) {
		this.onFlush = onFlush;
	}

	get isTransitioning(): boolean {
		return this.blocked.size > 0;
	}

	enter(reason: TransitionReason): void {
		this.blocked.add(reason);
	}

	leave(reason: TransitionReason, delayMs = 0): void {
		this.blocked.delete(reason);
		if (reason === "tree" && this.treePollTimer) {
			clearInterval(this.treePollTimer);
			this.treePollTimer = undefined;
		}
		if (this.blocked.size === 0) {
			this.scheduleFlush(delayMs);
		}
	}

	/**
	 * `navigateTree` does not emit `session_tree` when cancelled, aborted, or errored.
	 * Reconcile via abort signal and `ctx.isIdle()` so the gate can never deadlock.
	 */
	watchTree(ctx: ExtensionContext, signal?: AbortSignal): void {
		this.enter("tree");
		if (this.treePollTimer) clearInterval(this.treePollTimer);
		const onAbort = (): void => this.leave("tree", 10);
		signal?.addEventListener("abort", onAbort, { once: true });
		this.treePollTimer = setInterval(() => {
			if (ctx.isIdle()) {
				signal?.removeEventListener("abort", onAbort);
				this.leave("tree", 0);
			}
		}, 150);
		this.treePollTimer.unref();
	}

	scheduleFlush(delayMs = 0): void {
		if (this.flushTimer) clearTimeout(this.flushTimer);
		this.flushTimer = setTimeout(() => {
			this.flushTimer = undefined;
			if (this.blocked.size === 0) this.onFlush();
		}, delayMs);
		this.flushTimer.unref();
	}

	reset(): void {
		this.blocked.clear();
		if (this.flushTimer) clearTimeout(this.flushTimer);
		this.flushTimer = undefined;
		if (this.treePollTimer) clearInterval(this.treePollTimer);
		this.treePollTimer = undefined;
	}
}

function registerChildMessageParentTool(pi: ExtensionAPI): void {
	const parentMode = process.env.PI_SUBAGENT_PARENT_MODE;
	// One-shot print/json parents exit at turn end and cannot receive async child messages.
	if (parentMode === "print" || parentMode === "json") return;

	let messagesSentThisTurn = 0;
	// Reset on agent_settled (session-level turn boundary), not agent_start, because
	// auto-retry emits additional agent_start events within the same logical turn.
	pi.on("agent_settled", () => {
		messagesSentThisTurn = 0;
	});

	const params = Type.Object({
		message: Type.String({ description: "Message to send back to the parent Pi session." }),
	});

	pi.registerTool(
		defineTool({
			name: "message_parent",
			label: "Message Parent",
			description:
				"Send an asynchronous message back to the parent Pi session (for reporting results, asking clarifying questions, or relaying user requests). This does not close the subagent; only the parent or user can stop it.",
			promptSnippet: "send a message back to the parent Pi session",
			parameters: params,
			async execute(_toolCallId, input: Static<typeof params>) {
				const text = input.message.trim();
				if (!text) {
					return {
						content: [{ type: "text" as const, text: "message cannot be empty\n" }],
						details: { ok: false },
						isError: true,
					};
				}
				if (messagesSentThisTurn >= MAX_PARENT_MESSAGES_PER_TURN) {
					return {
						content: [
							{
								type: "text" as const,
								text: `Reached per-turn limit (${MAX_PARENT_MESSAGES_PER_TURN}) for message_parent.\n`,
							},
						],
						details: { ok: false },
						isError: true,
					};
				}
				messagesSentThisTurn += 1;
				pi.appendEntry(PARENT_MESSAGE_CUSTOM_TYPE, { message: text });
				return {
					content: [{ type: "text" as const, text: "Sent to parent session.\n" }],
					details: { ok: true },
					isError: false,
				};
			},
		}),
	);
}

/**
 * Click-to-toggle wrapper matching Pi's built-in expandable summary messages:
 * handles left click only (leaving drags free for transcript text selection).
 */
class ClickToggleContainer extends Container {
	private expanded: boolean;
	private readonly buildContent: (expanded: boolean) => Component;

	constructor(initialExpanded: boolean, buildContent: (expanded: boolean) => Component) {
		super();
		this.expanded = initialExpanded;
		this.buildContent = buildContent;
		this.rebuild();
	}

	private rebuild(): void {
		this.clear();
		const content = this.buildContent(this.expanded);
		this.addChild(
			new MouseRegion(content, (event) => {
				if (event.type !== "click" || event.button !== "left") return undefined;
				this.expanded = !this.expanded;
				this.rebuild();
				return { handled: true };
			}),
		);
	}
}

interface QueuedConfirmGateEntry {
	run: SubagentRun;
	request: BlockingUiRequest;
	receivedAt: number;
}

/**
 * Serial FIFO gate for parent-side subagent confirmation prompts ("to confirm" / "reject directly").
 * Avoids stacking dialogs, pauses synchronously while /subagent opens or foreign extension prompts run,
 * and aborts immediately when the child request is evicted or the parent session reloads/shuts down.
 */
class ParentConfirmGate {
	private readonly queue: QueuedConfirmGateEntry[] = [];
	private activeEntry?: { requestId: string; controller: AbortController };
	private pausedByConsole = false;
	private pausedByReload = false;
	private foreignPromptDepth = 0;
	private ownPromptActive = false;
	private draining = false;

	private readonly getCtx: () => ExtensionContext | undefined;
	private readonly isRunPresent: (run: SubagentRun) => boolean;
	private readonly openConsoleForRun: (ctx: ExtensionContext, handle: string) => void;

	constructor(deps: {
		getCtx: () => ExtensionContext | undefined;
		isRunPresent: (run: SubagentRun) => boolean;
		openConsoleForRun: (ctx: ExtensionContext, handle: string) => void;
	}) {
		this.getCtx = deps.getCtx;
		this.isRunPresent = deps.isRunPresent;
		this.openConsoleForRun = deps.openConsoleForRun;
	}

	setConsolePaused(paused: boolean): void {
		this.pausedByConsole = paused;
		if (paused) {
			this.activeEntry?.controller.abort();
		} else {
			this.scheduleDrain();
		}
	}

	setReloadPaused(paused: boolean): void {
		this.pausedByReload = paused;
		if (!paused) this.scheduleDrain();
	}

	onUiPromptStart(): void {
		if (!this.ownPromptActive) this.foreignPromptDepth += 1;
	}

	onUiPromptEnd(): void {
		if (!this.ownPromptActive && this.foreignPromptDepth > 0) {
			this.foreignPromptDepth -= 1;
			if (this.foreignPromptDepth === 0) this.scheduleDrain();
		}
	}

	enqueue(run: SubagentRun, request: BlockingUiRequest, receivedAt: number): void {
		if (this.activeEntry?.requestId === request.id) return;
		if (this.queue.some((item) => item.request.id === request.id)) return;
		this.queue.push({ run, request, receivedAt });
		this.scheduleDrain();
	}

	remove(requestId: string): void {
		for (let i = this.queue.length - 1; i >= 0; i--) {
			if (this.queue[i]?.request.id === requestId) this.queue.splice(i, 1);
		}
		if (this.activeEntry?.requestId === requestId) {
			this.activeEntry.controller.abort();
		}
	}

	dispose(): void {
		this.queue.length = 0;
		this.activeEntry?.controller.abort();
		this.activeEntry = undefined;
		this.pausedByConsole = false;
		this.pausedByReload = false;
		this.foreignPromptDepth = 0;
		this.ownPromptActive = false;
	}

	private scheduleDrain(): void {
		if (this.draining) return;
		queueMicrotask(() => void this.drain());
	}

	private async drain(): Promise<void> {
		if (this.draining) return;
		this.draining = true;
		try {
			while (this.queue.length > 0) {
				const ctx = this.getCtx();
				if (!ctx || ctx.mode !== "tui" || this.pausedByConsole || this.pausedByReload || this.foreignPromptDepth > 0) {
					return;
				}
				const next = this.queue.shift()!;
				const { run, request, receivedAt } = next;
				if (!this.isRunPresent(run)) continue;
				if (!run.pendingUiRequests.some((p) => p.request.id === request.id)) continue;

				let remainingTimeout: number | undefined;
				if ("timeout" in request && typeof request.timeout === "number" && request.timeout > 0) {
					remainingTimeout = request.timeout - (Date.now() - receivedAt);
					if (remainingTimeout <= 0) continue;
				}

				const firstLine = request.title.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() ?? request.title;
				const title = `Subagent ${run.displayName} needs input (${request.method}): ${firstLine}`;
				const blockedKind = request.method === "confirm" ? "permission" : "question";
				const controller = new AbortController();
				this.activeEntry = { requestId: request.id, controller };
				this.ownPromptActive = true;

				let choice: string | undefined;
				try {
					choice = await ctx.ui.select(title, ["to confirm", "reject directly"], {
						signal: controller.signal,
						...(remainingTimeout !== undefined ? { timeout: remainingTimeout } : {}),
						blockedKind,
					});
				} catch {
					choice = undefined;
				} finally {
					this.ownPromptActive = false;
					if (this.activeEntry?.requestId === request.id) this.activeEntry = undefined;
				}

				// Abort continuation if the session reloaded or shut down while the dialog was open.
				if (this.getCtx() !== ctx) return;

				if (choice === "reject directly") {
					run.respondToUiRequest({ type: "extension_ui_response", id: request.id, cancelled: true });
					continue;
				}
				if (choice === "to confirm") {
					if (this.isRunPresent(run)) {
						// Pause synchronously before openSubagentConsole so queued items cannot mount behind the overlay.
						this.pausedByConsole = true;
						this.openConsoleForRun(ctx, run.handle);
						return;
					}
				}
				// Esc / Ctrl+C / abort: leave the request pending in /subagent (widget keeps waiting-ui!).
			}
		} finally {
			this.draining = false;
		}
	}
}

export default function subagentExtension(pi: ExtensionAPI) {
	// Rule 2: managed subagents expose no subagent tool, command, or skill,
	// only the peer parent-communication tool when parent can receive messages.
	if (process.env.PI_SUBAGENT_RUN_DIR) {
		registerChildMessageParentTool(pi);
		return;
	}

	const registry = getSubagentRegistry();
	const configCwd = process.cwd();
	const subagentConfig = readSubagentConfig(configCwd);
	const subagentTool = createSubagentTool(subagentConfig);

	pi.registerTool(subagentTool);

	pi.registerEntryRenderer<SubagentLifecycleEntry>(SUBAGENT_LIFECYCLE_ENTRY_TYPE, (entry, options, theme) => {
		const data = entry.data;
		if (!data) return undefined;
		const verb = data.sessionFile ? "archived" : "removed";
		const header = `subagent ${data.displayName} ${verb} (${data.reason})`;
		if (!data.sessionFile) {
			return new Text(theme.fg("dim", header), 1, 0);
		}
		// Use keyText() (plain string) inside theme.fg("dim", ...) because keyHint() emits
		// its own ANSI resets that would turn the rest of the line bright white.
		const expandKey = options.keyText("app.tools.expand");
		return new ClickToggleContainer(options.expanded, (expanded) => {
			if (!expanded) {
				const hint = expandKey ? `  (${expandKey} or click for log)` : "  (click for log)";
				return new Text(theme.fg("dim", header + hint), 1, 0);
			}
			return new Text(
				theme.fg(
					"dim",
					`${header}\n  model: ${data.provider}/${data.model} · tools: ${data.toolCalls}\n  log: ${data.sessionFile}`,
				),
				1,
				0,
			);
		});
	});

	pi.registerMessageRenderer(SUBAGENT_RESULT_CUSTOM_TYPE, (message, options, theme) => {
		const details = message.details as Partial<CompletionNotification> | undefined;
		const title = details?.displayName ?? "subagent";
		const isMessage = details?.kind === "message";
		const isError = details?.ok === false;
		const rawContent = typeof message.content === "string" ? message.content : "";
		const body = (details?.body ?? rawContent).trim() || "(no output)";

		const icon = isError
			? theme.fg("error", "✗")
			: isMessage
				? theme.fg("accent", "←")
				: theme.fg("success", "✓");
		const header =
			`${icon} ` +
			theme.fg("toolTitle", theme.bold("subagent ")) +
			theme.fg("accent", title) +
			(details?.autoStopped ? theme.fg("dim", " · auto-stopped") : "");

		const lines = body.split(/\r?\n/);
		const bgToken = isError ? "toolErrorBg" : "toolSuccessBg";
		const expandKey = options.keyText("app.tools.expand");
		const keyPart = expandKey ? `click or ${expandKey}` : "click";

		const buildBox = (expanded: boolean): Box => {
			const box = new Box(options.outputPad, 1, (t) => theme.bg(bgToken, t));
			if (!expanded) {
				const countPart = `${lines.length} ${lines.length === 1 ? "line" : "lines"}, `;
				box.addChild(new Text(`${header}  ${theme.fg("dim", `(${countPart}${keyPart})`)}`, 0, 0));
				return box;
			}
			box.addChild(new Text(header, 0, 0));
			box.addChild(new Spacer(1));
			box.addChild(new Text(theme.fg("toolOutput", body), 0, 0));
			box.addChild(new Text(theme.fg("dim", `(${keyPart} to collapse)`), 0, 0));
			return box;
		};

		return new ClickToggleContainer(options.expanded, buildBox);
	});

	if (subagentConfig.exposure !== "direct") {
		const syncActiveTools = (isReload: boolean): void => {
			if (!pi.getAllTools().some((tool) => tool.name === subagentTool.name)) return;
			const next = reconcileActiveTools(subagentConfig.exposure, pi.getActiveTools(), { isReload });
			if (next) pi.setActiveTools(next);
		};
		pi.on("session_start", (event) => {
			if (event.reason === "reload") syncActiveTools(true);
		});
		pi.on("before_agent_start", () => {
			syncActiveTools(false);
		});
	}

	let activeCtx: ExtensionContext | undefined;
	let activeConsole: ConsoleController | undefined;
	let consoleOpening = false;

	const openConsole = (ctx: ExtensionContext, initialHandle?: string): Promise<void> => {
		const sessionId = ctx.sessionManager.getSessionId();
		if (registry.list(sessionId).length === 0) {
			ctx.ui.notify("No active subagents", "info");
			confirmGate.setConsolePaused(false);
			return Promise.resolve();
		}
		if (activeConsole) {
			activeConsole.focus();
			return Promise.resolve();
		}
		if (consoleOpening) return Promise.resolve();
		consoleOpening = true;
		confirmGate.setConsolePaused(true);
		return openSubagentConsole({
			ctx,
			registry,
			sessionId,
			parentCwd: ctx.cwd,
			keybindings: subagentConfig.keybindings,
			defaultTimeoutSeconds: subagentConfig.defaultTimeoutSeconds,
			initialHandle,
			onOpened: (controller) => {
				consoleOpening = false;
				activeConsole = controller;
			},
			onClosed: () => {
				consoleOpening = false;
				activeConsole = undefined;
				confirmGate.setConsolePaused(false);
			},
			onNotice: (message, level) => ctx.ui.notify(message, level),
		});
	};

	const confirmGate = new ParentConfirmGate({
		getCtx: () => activeCtx,
		isRunPresent: (run) =>
			Boolean(activeCtx) &&
			registry.list(activeCtx!.sessionManager.getSessionId()).some((r) => r.handle === run.handle),
		openConsoleForRun: (ctx, handle) => {
			void openConsole(ctx, handle);
		},
	});

	const deliveryGate = new ParentDeliveryGate(() => {
		if (!activeCtx) return;
		registry.flushNotifications(activeCtx.sessionManager.getSessionId());
	});

	const refreshWidget = (): void => {
		if (!activeCtx || activeCtx.mode !== "tui") return;
		const runs = registry.list(activeCtx.sessionManager.getSessionId());
		const visibleRuns = runs.filter((r) => r.state !== "archived");
		if (visibleRuns.length === 0) {
			activeCtx.ui.setWidget("subagents", undefined);
			return;
		}
		const theme = activeCtx.ui.theme;
		const parts = visibleRuns.slice(0, 5).map((run) => {
			const hasPending = run.pendingUiRequests.length > 0;
			const color = hasPending
				? "warning"
				: run.state === "busy"
					? "warning"
					: run.state === "idle"
						? "success"
						: run.state === "error"
							? "error"
							: "muted";
			const activity = run.activeToolName ?? run.activeActivity;
			const suffix = hasPending
				? ":waiting-ui!"
				: run.state === "busy" && activity
					? `:busy[${activity}]`
					: `:${run.state}`;
			return theme.fg(color, `${run.name ?? run.handle}${suffix}`);
		});
		if (visibleRuns.length > 5) {
			parts.push(theme.fg("muted", `+${visibleRuns.length - 5}`));
		}
		activeCtx.ui.setWidget(
			"subagents",
			[theme.fg("dim", "subagents: ") + parts.join(theme.fg("dim", " | "))],
			{ placement: "belowEditor" },
		);
	};

	const buildBridge = (ctx: ExtensionContext): SessionUiBridge => ({
		mode: ctx.mode,
		hasUI: ctx.hasUI,
		confirmMode: subagentConfig.confirmMode,
		onChange: () => {
			refreshWidget();
			activeConsole?.refresh();
		},
		onBlockingUiRequest: (run, request, receivedAt) => {
			if (ctx.mode !== "tui") return;
			const firstLine = request.title.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() ?? request.title;
			if (activeConsole || consoleOpening) {
				if (activeConsole && !activeConsole.isShowingRun(run.handle)) {
					activeConsole.flashNotice(`${run.displayName} needs input (${request.method}: ${firstLine})`);
				}
				return;
			}
			if (subagentConfig.confirmMode === "confirmOnParent") {
				confirmGate.enqueue(run, request, receivedAt);
				return;
			}
			ctx.ui.notify(
				`Subagent ${run.displayName} needs input (${request.method}: ${firstLine}). Run /subagent to respond.`,
				"warning",
			);
		},
		onBlockingUiRequestRemoved: (_run, requestId) => {
			confirmGate.remove(requestId);
		},
		forwardRpcDialog: ctx.mode === "rpc" ? (request) => forwardDialogViaParentUi(ctx, request) : undefined,
		notify: ctx.hasUI ? (message, level) => ctx.ui.notify(message, level) : undefined,
		canDeliverNotification: () => Boolean(activeCtx) && !deliveryGate.isTransitioning,
		deliverNotification: (notification) => {
			const current = activeCtx;
			if (!current) return;
			// Without a selected model, triggerTurn: true throws in AgentSession._promptModel().
			const canTriggerTurn = Boolean(current.model);
			pi.sendMessage(
				{
					customType: SUBAGENT_RESULT_CUSTOM_TYPE,
					content: notification.content,
					display: true,
					details: notification,
				},
				canTriggerTurn
					? { triggerTurn: true, deliverAs: "followUp" }
					: { triggerTurn: false },
			);
			if (!canTriggerTurn && current.hasUI) {
				current.ui.notify(
					`Subagent ${notification.displayName} finished (no parent model selected to trigger a turn).`,
					notification.ok ? "info" : "warning",
				);
			}
		},
		onRunArchived: (record) => {
			if (!activeCtx) return;
			pi.appendEntry<SubagentLifecycleEntry>(SUBAGENT_LIFECYCLE_ENTRY_TYPE, record);
		},
	});

	pi.registerCommand("subagent", {
		description: "Open live subagent console, or delegate a task: /subagent [prompt]",
		handler: async (args, ctx) => {
			const task = args.trim();
			if (task) {
				if (deliveryGate.isTransitioning) {
					ctx.ui.notify("Session transition in progress; retry /subagent <prompt> once it finishes.", "warning");
					return;
				}
				const prompt = buildDelegationPrompt(task);
				try {
					if (ctx.isIdle()) pi.sendUserMessage(prompt);
					else pi.sendUserMessage(prompt, { deliverAs: "followUp" });
				} catch (error) {
					ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
				}
				return;
			}
			if (ctx.mode !== "tui") {
				ctx.ui.notify(describeSubagentConfig(subagentConfig, configCwd), "info");
				return;
			}
			await openConsole(ctx);
		},
	});

	pi.on("ui_prompt_start", () => {
		confirmGate.onUiPromptStart();
	});
	pi.on("ui_prompt_end", () => {
		confirmGate.onUiPromptEnd();
	});

	pi.on("message_end", (event, ctx) => {
		const msg = event.message as { role?: string } | undefined;
		if (msg?.role === "user") {
			registry.recordParentUserTurn(ctx.sessionManager.getSessionId());
		}
	});

	pi.on("agent_settled", async (_event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		await registry.onParentTurnSettled(
			sessionId,
			subagentConfig.maxIdleTurns,
			(handle) => activeConsole?.isShowingRun(handle) ?? false,
		);
	});

	pi.on("session_before_compact", () => {
		deliveryGate.enter("compact");
	});
	pi.on("session_compact", () => {
		// Defer past manual compaction cleanup & chatContainer clear.
		deliveryGate.leave("compact", 10);
	});
	pi.on("session_compact_failed", () => {
		deliveryGate.leave("compact", 0);
	});

	pi.on("session_before_tree", (event, ctx) => {
		deliveryGate.watchTree(ctx, event.signal);
	});
	pi.on("session_tree", () => {
		deliveryGate.leave("tree", 0);
	});

	pi.on("session_start", async (event, ctx) => {
		activeCtx = ctx;
		deliveryGate.reset();
		if (event.reason === "reload") {
			// Defer buffered deliveries and UI gate replays past Pi's dismissReloadBox()
			// so a selector never mounts into reloadBox and gets unmounted silently.
			deliveryGate.enter("reload");
			confirmGate.setReloadPaused(true);
		}
		await registry.onSessionStart(parentContextFrom(ctx), event.reason, buildBridge(ctx));
		refreshWidget();
		if (event.reason === "reload") {
			deliveryGate.leave("reload", 50);
			const sessionId = ctx.sessionManager.getSessionId();
			const timer = setTimeout(() => {
				if (activeCtx !== ctx) return;
				confirmGate.setReloadPaused(false);
				registry.replayPendingUiRequests(sessionId);
			}, 60);
			timer.unref();
		}
	});

	pi.on("session_shutdown", async (event, ctx) => {
		deliveryGate.reset();
		confirmGate.dispose();
		consoleOpening = false;
		activeConsole = undefined;
		if (ctx.mode === "tui") ctx.ui.setWidget("subagents", undefined);
		activeCtx = undefined;
		await registry.onSessionShutdown(ctx.sessionManager.getSessionId(), event.reason);
	});
}
