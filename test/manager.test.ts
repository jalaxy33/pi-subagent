import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	resolveChildToolsArg,
	SubagentRegistry,
	truncateUtf8,
	type CompletionNotification,
	type ParentSessionContext,
	type SessionUiBridge,
} from "../src/manager.ts";
import type { LaunchSpec } from "../src/rpc.ts";

/**
 * Minimal fake Pi RPC child process script for testing protocol & lifecycle
 * invariants without external network calls.
 */
const FAKE_RPC_SCRIPT = `
import { readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const sessionFile = flag("--session");
const provider = flag("--provider") ?? "mock";
const modelId = flag("--model") ?? "mock-1";
const thinking = flag("--thinking") ?? "medium";
const reportedModel = process.env.FAKE_REPORT_MODEL ?? modelId;
const catalog = process.env.FAKE_CATALOG
  ? JSON.parse(process.env.FAKE_CATALOG)
  : [{ provider, id: reportedModel }];

const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let buf = "";
let uiResolvers = new Map();
let isStreaming = false;
let ignoreAbort = false;
let steeringQueue = [];
let followUpQueue = [];

function finishTurn(replyText, msg) {
  const reply = { role: "assistant", content: [{ type: "text", text: replyText }], stopReason: "stop" };
  if (sessionFile && msg) {
    const entries = [
      { type: "message", id: "u1", parentId: null, message: { role: "user", content: msg } },
      { type: "message", id: "a1", parentId: "u1", message: reply },
    ];
    writeFileSync(sessionFile, entries.map((e) => JSON.stringify(e)).join("\\n") + "\\n");
  }
  write({ type: "message_start", message: { role: "assistant", content: [] } });
  write({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: replyText } });
  write({ type: "message_end", message: reply });
  isStreaming = false;
  write({ type: "agent_settled", aborted: false });
}

function handleCommand(cmd) {
  if (cmd.type === "extension_ui_response") {
    const fn = uiResolvers.get(cmd.id);
    if (fn) {
      uiResolvers.delete(cmd.id);
      fn(cmd);
    }
    return;
  }
  if (cmd.type === "get_state") {
    write({
      id: cmd.id,
      type: "response",
      command: "get_state",
      success: true,
      data: {
        model: { provider, id: reportedModel },
        thinkingLevel: thinking,
        isStreaming,
        isCompacting: false,
        steeringMode: "all",
        followUpMode: "one-at-a-time",
        sessionFile,
        sessionId: "child-sess",
        autoCompactionEnabled: true,
        messageCount: 0,
        pendingMessageCount: steeringQueue.length + followUpQueue.length,
      },
    });
    return;
  }
  if (cmd.type === "get_available_models") {
    write({ id: cmd.id, type: "response", command: "get_available_models", success: true, data: { models: catalog } });
    return;
  }
  if (cmd.type === "get_messages") {
    let messages = [];
    if (sessionFile) {
      try {
        const saved = readFileSync(sessionFile, "utf8").trim();
        if (saved) messages = JSON.parse(saved);
      } catch {}
    }
    write({ id: cmd.id, type: "response", command: "get_messages", success: true, data: { messages } });
    return;
  }
  if (cmd.type === "clear_queue") {
    const data = { steering: steeringQueue, followUp: followUpQueue };
    steeringQueue = [];
    followUpQueue = [];
    write({ id: cmd.id, type: "response", command: "clear_queue", success: true, data });
    return;
  }
  if (cmd.type === "set_session_name") {
    write({ id: cmd.id, type: "response", command: cmd.type, success: true });
    return;
  }
  if (cmd.type === "abort") {
    if (ignoreAbort) return;
    isStreaming = false;
    write({ id: cmd.id, type: "response", command: "abort", success: true });
    write({ type: "agent_settled", aborted: true });
    return;
  }
  if (cmd.type === "prompt") {
    if (cmd.message === "/handled-cmd") {
      write({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "handled" } });
      return;
    }
    if (isStreaming) {
      if (cmd.streamingBehavior === "followUp") followUpQueue.push(cmd.message);
      else steeringQueue.push(cmd.message);
      write({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "queued" } });
      return;
    }
    isStreaming = true;
    write({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    write({ type: "agent_start" });
    write({ type: "message_start", message: { role: "user", content: cmd.message } });

    if (cmd.message === "PARALLEL_UI_TEST") {
      write({ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: {} });
      write({ type: "tool_execution_start", toolCallId: "t2", toolName: "bash", args: { command: "echo hi" } });
      write({ type: "extension_ui_request", id: "ui-1", method: "confirm", title: "Allow?", message: "Run command" });
      setTimeout(() => {
        write({ type: "tool_execution_end", toolCallId: "t1", toolName: "read", result: { content: [{ type: "text", text: "ok" }] }, isError: false });
      }, 20);
      uiResolvers.set("ui-1", (resp) => {
        const verdict = resp.cancelled ? "cancelled" : resp.confirmed ? "confirmed" : "denied";
        write({ type: "tool_execution_end", toolCallId: "t2", toolName: "bash", result: { content: [{ type: "text", text: verdict }] }, isError: false });
        finishTurn("ui:" + verdict, cmd.message);
      });
      return;
    }

    if (cmd.message === "SLOW_RELOAD_TEST" || cmd.message === "SLOW_NOTIFY_TEST") {
      setTimeout(() => {
        finishTurn(cmd.message === "SLOW_RELOAD_TEST" ? "survived-reload" : "notify-done", cmd.message);
      }, 120);
      return;
    }

    if (cmd.message === "MESSAGE_PARENT_TEST") {
      for (let i = 1; i <= 5; i++) {
        write({
          type: "entry_appended",
          entry: { type: "custom", id: "c" + i, parentId: null, customType: "subagent-parent-message", data: { message: "msg-" + i } },
        });
      }
      // Simulate an auto-retry emitting another low-level agent_start before agent_settled.
      write({ type: "agent_start" });
      finishTurn("final-ack", cmd.message);
      return;
    }

    if (cmd.message === "HOLD_FOR_ABORT") {
      return;
    }

    if (cmd.message === "IGNORE_ABORT_TEST") {
      ignoreAbort = true;
      return;
    }

    finishTurn("echo:" + cmd.message, cmd.message);
  }
}

process.stdin.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  let idx;
  while ((idx = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, "");
    buf = buf.slice(idx + 1);
    if (!line.trim()) continue;
    handleCommand(JSON.parse(line));
  }
});
process.stdin.on("end", () => process.exit(0));
`;

function createFakeLaunch(root: string): (rpcArgs: readonly string[]) => LaunchSpec {
	const scriptPath = join(root, "fake-rpc.mjs");
	writeFileSync(scriptPath, FAKE_RPC_SCRIPT, "utf8");
	return (rpcArgs) => ({ command: process.execPath, args: [scriptPath, ...rpcArgs] });
}

function makeBridge(mode: SessionUiBridge["mode"], extra: Partial<SessionUiBridge> = {}): SessionUiBridge {
	return {
		mode,
		hasUI: mode === "tui" || mode === "rpc",
		onChange: () => {},
		...extra,
	};
}

describe("SubagentRegistry protocol, runMode, autoStop, and lifecycle invariants", () => {
	it("handles disposition='handled' with autoStop, keeps --no-session off disk, and validates explicit model overrides against get_available_models", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-subagent-mgr-"));
		const runsDir = join(root, "runs");
		const registry = new SubagentRegistry();
		const resolveLaunch = createFakeLaunch(root);
		const parent: ParentSessionContext = {
			sessionId: "ephemeral-parent",
			sessionFile: undefined,
			provider: "mock",
			model: "mock-1",
			thinking: "high",
			cwd: root,
		};
		registry.attachBridge(parent.sessionId, makeBridge("print"));

		try {
			// Ephemeral parent + disposition="handled" + autoStop reclaims immediately with zero disk writes.
			const spawned = await registry.spawn(
				{ name: "cmd", prompt: "/handled-cmd", runMode: "background", autoStop: true },
				parent,
				{ resolveLaunch, runsDir },
			);
			assert.equal(spawned.handled, true);
			assert.equal(spawned.autoStopped, true);
			assert.equal(registry.list(parent.sessionId).length, 0);
			assert.equal(existsSync(runsDir), false);

			// Explicit override missing from get_available_models fails via structured RPC check (no stderr regex).
			process.env.FAKE_CATALOG = JSON.stringify([{ provider: "mock", id: "real-model" }]);
			await assert.rejects(
				() => registry.spawn({ provider: "mock", model: "ghost-model", prompt: "hi" }, parent, { resolveLaunch, runsDir }),
				/Model not found in available catalog/,
			);
			assert.equal(registry.list(parent.sessionId).length, 0);
		} finally {
			delete process.env.FAKE_CATALOG;
			await registry.onSessionShutdown(parent.sessionId, "quit");
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("preserves buffered notifications across autoStop and blocked delivery gate, and clears queue before abort", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-subagent-notify-"));
		const runsDir = join(root, "runs");
		const registry = new SubagentRegistry();
		const resolveLaunch = createFakeLaunch(root);
		const parent: ParentSessionContext = {
			sessionId: "notify-parent",
			sessionFile: undefined,
			provider: "mock",
			model: "mock-1",
			cwd: root,
		};

		let gateOpen = false;
		const delivered: CompletionNotification[] = [];
		registry.attachBridge(
			parent.sessionId,
			makeBridge("tui", {
				canDeliverNotification: () => gateOpen,
				deliverNotification: (n) => delivered.push(n),
			}),
		);

		try {
			// Spawn with runMode="background" + autoStop=true while delivery gate is blocked (e.g. compaction/reload).
			await registry.spawn(
				{ name: "bg", prompt: "SLOW_NOTIFY_TEST", runMode: "background", autoStop: true },
				parent,
				{ resolveLaunch, runsDir },
			);
			await new Promise((r) => setTimeout(r, 220));

			// Child already auto-stopped and left registry.sessions, yet notification stays buffered until gate opens.
			assert.equal(registry.list(parent.sessionId).length, 0);
			assert.equal(delivered.length, 0);

			gateOpen = true;
			registry.flushNotifications(parent.sessionId);
			assert.equal(delivered.length, 1);
			assert.equal(delivered[0]!.ok, true);
			assert.equal(delivered[0]!.autoStopped, true);
			assert.match(delivered[0]!.content, /notify-done/);

			// Queue steer + follow-up while busy, then abort({ clearQueueFirst: true }) restores both.
			const { run: abortRun } = await registry.spawn({ prompt: "HOLD_FOR_ABORT" }, parent, {
				resolveLaunch,
				runsDir,
			});
			await abortRun.prompt("queued-steer");
			await abortRun.prompt("queued-followup", { followUp: true });
			const cleared = await abortRun.abort({ clearQueueFirst: true });
			assert.deepEqual(cleared, { steering: ["queued-steer"], followUp: ["queued-followup"] });
			await registry.stop(parent.sessionId, abortRun.handle);

			// UTF-8 truncation preserves surrogate pairs (emoji) without splitting codepoints.
			const emojiStr = "😀".repeat(20);
			const truncated = truncateUtf8(emojiStr, 40);
			assert.equal(truncated.truncated, true);
			assert.equal(Buffer.byteLength(truncated.text, "utf8") <= 40, true);
			assert.equal(truncated.text.includes("\uFFFD"), false);
		} finally {
			await registry.onSessionShutdown(parent.sessionId, "quit");
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("preserves parallel-tool UI prompts across sibling tool_execution_end and cancels immediately in non-TUI mode", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-subagent-ui-"));
		const runsDir = join(root, "runs");
		const registry = new SubagentRegistry();
		const resolveLaunch = createFakeLaunch(root);

		const tuiParent: ParentSessionContext = {
			sessionId: "tui-parent",
			sessionFile: undefined,
			provider: "mock",
			model: "mock-1",
			cwd: root,
		};
		let uiPromptSeen = false;
		const removedUiIds: string[] = [];
		registry.attachBridge(
			tuiParent.sessionId,
			makeBridge("tui", {
				confirmMode: "confirmOnParent",
				onBlockingUiRequest: () => {
					uiPromptSeen = true;
				},
				onBlockingUiRequestRemoved: (_run, id) => {
					removedUiIds.push(id);
				},
			}),
		);

		const printParent: ParentSessionContext = {
			sessionId: "print-parent",
			sessionFile: undefined,
			provider: "mock",
			model: "mock-1",
			cwd: root,
		};
		registry.attachBridge(printParent.sessionId, makeBridge("print"));

		const rejectParent: ParentSessionContext = {
			sessionId: "reject-parent",
			sessionFile: undefined,
			provider: "mock",
			model: "mock-1",
			cwd: root,
		};
		registry.attachBridge(rejectParent.sessionId, makeBridge("tui", { confirmMode: "alwaysReject" }));

		try {
			const { run: tuiRun } = await registry.spawn({ prompt: "PARALLEL_UI_TEST" }, tuiParent, {
				resolveLaunch,
				runsDir,
			});
			await new Promise((r) => setTimeout(r, 70));
			assert.equal(uiPromptSeen, true);
			assert.equal(tuiRun.pendingUiRequests.length, 1);
			const req = tuiRun.pendingUiRequests[0]!.request;
			tuiRun.respondToUiRequest({ type: "extension_ui_response", id: req.id, confirmed: true });
			assert.deepEqual(removedUiIds, [req.id]);
			const tuiResult = await tuiRun.wait(5);
			assert.match(tuiResult.output, /ui:confirmed/);
			await registry.stop(tuiParent.sessionId, tuiRun.handle);

			const { run: printRun } = await registry.spawn({ prompt: "PARALLEL_UI_TEST" }, printParent, {
				resolveLaunch,
				runsDir,
			});
			const printResult = await printRun.wait(5);
			assert.match(printResult.output, /ui:cancelled/);
			await registry.stop(printParent.sessionId, printRun.handle);

			// alwaysReject immediately cancels blocking dialogs even in TUI mode.
			const { run: rejectRun } = await registry.spawn({ prompt: "PARALLEL_UI_TEST" }, rejectParent, {
				resolveLaunch,
				runsDir,
			});
			const rejectResult = await rejectRun.wait(5);
			assert.match(rejectResult.output, /ui:cancelled/);
			await registry.stop(rejectParent.sessionId, rejectRun.handle);

			// Switching to alwaysReject across /reload immediately cancels buffered pending requests.
			const { run: reloadRejectRun } = await registry.spawn({ prompt: "PARALLEL_UI_TEST" }, tuiParent, {
				resolveLaunch,
				runsDir,
			});
			await new Promise((r) => setTimeout(r, 70));
			assert.equal(reloadRejectRun.pendingUiRequests.length, 1);
			await registry.onSessionShutdown(tuiParent.sessionId, "reload");
			await registry.onSessionStart(tuiParent, "reload", makeBridge("tui", { confirmMode: "alwaysReject" }), {
				resolveLaunch,
				runsDir,
			});
			const reloadRejectRes = await reloadRejectRun.wait(5);
			assert.match(reloadRejectRes.output, /ui:cancelled/);
			await registry.stop(tuiParent.sessionId, reloadRejectRun.handle);
		} finally {
			await registry.onSessionShutdown(tuiParent.sessionId, "quit");
			await registry.onSessionShutdown(printParent.sessionId, "quit");
			await registry.onSessionShutdown(rejectParent.sessionId, "quit");
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("survives /reload without dropping events and suspends/resumes persisted runs with parent session", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-subagent-life-"));
		const runsDir = join(root, "runs");
		const parentSessionFile = join(root, "parent.jsonl");
		mkdirSync(runsDir, { recursive: true });
		writeFileSync(parentSessionFile, "{}\n");

		const registry = new SubagentRegistry();
		const resolveLaunch = createFakeLaunch(root);
		const parent: ParentSessionContext = {
			sessionId: "persisted-parent",
			sessionFile: parentSessionFile,
			provider: "mock",
			model: "mock-1",
			cwd: root,
		};

		try {
			await registry.onSessionStart(parent, "startup", makeBridge("tui"), { resolveLaunch, runsDir });
			const { run } = await registry.spawn({ name: "worker", prompt: "SLOW_RELOAD_TEST" }, parent, {
				resolveLaunch,
				runsDir,
			});

			await registry.onSessionShutdown(parent.sessionId, "reload");
			await new Promise((r) => setTimeout(r, 150));
			await registry.onSessionStart(parent, "reload", makeBridge("tui"), { resolveLaunch, runsDir });

			const reloaded = registry.get(parent.sessionId, run.handle);
			const reloadResult = await reloaded.wait(5);
			assert.match(reloadResult.output, /survived-reload/);

			await reloaded.prompt("persist-me");
			const turn2 = await reloaded.wait(5);
			assert.match(turn2.output, /echo:persist-me/);

			await registry.onSessionShutdown(parent.sessionId, "quit");
			assert.equal(registry.list(parent.sessionId).length, 0);
			assert.equal(readdirSync(runsDir).length, 1);

			await registry.onSessionStart(parent, "resume", makeBridge("tui"), { resolveLaunch, runsDir });
			const resumed = registry.get(parent.sessionId, run.handle);
			// Lazy resume restores suspended state and transcript with zero OS processes spawned.
			assert.equal(resumed.state, "suspended");
			assert.equal(resumed.rpc, undefined);
			assert.ok(resumed.transcript.some((item) => item.kind === "assistant" && item.text.includes("persist-me")));

			// wait() on suspended returns last result immediately without hanging; quit preserves suspended dir.
			const suspendedWait = await resumed.wait(5);
			assert.match(suspendedWait.output, /echo:persist-me/);
			await registry.onSessionShutdown(parent.sessionId, "quit");
			assert.equal(readdirSync(runsDir).length, 1);

			// Resume again, then prompt triggers single-flight lazy relaunch.
			await registry.onSessionStart(parent, "resume", makeBridge("tui"), { resolveLaunch, runsDir });
			const lazyRun = registry.get(parent.sessionId, run.handle);
			await lazyRun.prompt("wake-up");
			const woken = await lazyRun.wait(5);
			assert.match(woken.output, /echo:wake-up/);
			assert.equal(lazyRun.state, "idle");

			// maxIdleTurns: 3 prior chained turns + touch on turn 4 must NOT reclaim at settle of turn 4;
			// only 2 subsequent unrelated turns (turns 5 & 6) reach maxIdleTurns=2.
			registry.recordParentUserTurn(parent.sessionId);
			registry.recordParentUserTurn(parent.sessionId);
			registry.recordParentUserTurn(parent.sessionId);
			registry.recordParentUserTurn(parent.sessionId);
			lazyRun.touch();
			assert.equal((await registry.onParentTurnSettled(parent.sessionId, 2)).length, 0);
			registry.recordParentUserTurn(parent.sessionId);
			assert.equal((await registry.onParentTurnSettled(parent.sessionId, 2)).length, 0);
			registry.recordParentUserTurn(parent.sessionId);
			const reclaimed = await registry.onParentTurnSettled(parent.sessionId, 2);
			assert.equal(reclaimed.length, 1);
			assert.equal(reclaimed[0]!.handle, lazyRun.handle);
			assert.equal(registry.list(parent.sessionId).length, 0);
			// Persistent run is archived on disk for traceability (read-only), and NEVER restored on subsequent resume.
			assert.equal(readdirSync(runsDir).length, 1);
			assert.ok(reclaimed[0]!.sessionFile && existsSync(reclaimed[0]!.sessionFile));

			await registry.onSessionStart(parent, "resume", makeBridge("tui"), { resolveLaunch, runsDir });
			assert.equal(registry.list(parent.sessionId).length, 0);
		} finally {
			await registry.onSessionShutdown(parent.sessionId, "quit");
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("delivers child message_parent with 3/turn rate cap, suppresses duplicate notify, and supports bulk stopAll", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-subagent-msg-"));
		const runsDir = join(root, "runs");
		const registry = new SubagentRegistry();
		const resolveLaunch = createFakeLaunch(root);
		const parent: ParentSessionContext = {
			sessionId: "bidir-parent",
			sessionFile: undefined,
			provider: "mock",
			model: "mock-1",
			cwd: root,
		};
		const delivered: CompletionNotification[] = [];
		registry.attachBridge(
			parent.sessionId,
			makeBridge("tui", {
				canDeliverNotification: () => true,
				deliverNotification: (n) => delivered.push(n),
			}),
		);

		try {
			// Child emits 5 parent messages in one turn with background notify armed -> capped at 3 and no 4th duplicate settle notify.
			await registry.spawn({ name: "talker", prompt: "MESSAGE_PARENT_TEST", runMode: "background" }, parent, {
				resolveLaunch,
				runsDir,
			});
			await new Promise((r) => setTimeout(r, 80));
			assert.equal(delivered.length, 3);
			assert.match(delivered[0]!.content, /msg-1/);
			assert.match(delivered[2]!.content, /msg-3/);

			// Spawn a busy run alongside the idle run; stopAll({ idleOnly: true }) removes only the idle one.
			const { run: busyRun } = await registry.spawn({ name: "busy-one", prompt: "HOLD_FOR_ABORT" }, parent, {
				resolveLaunch,
				runsDir,
			});
			const stoppedIdle = await registry.stopAll(parent.sessionId, { idleOnly: true });
			assert.equal(stoppedIdle.length, 1);
			assert.equal(registry.list(parent.sessionId).length, 1);
			assert.equal(registry.list(parent.sessionId)[0]!.handle, busyRun.handle);

			const stoppedAll = await registry.stopAll(parent.sessionId);
			assert.equal(stoppedAll.length, 1);
			assert.equal(registry.list(parent.sessionId).length, 0);

			// Plain work-tool allowlists keep message_parent in interactive/RPC modes, but omit it in print/json or noExtensions.
			assert.equal(resolveChildToolsArg("read,grep", { parentMode: "tui" }), "read,grep,message_parent");
			assert.equal(resolveChildToolsArg("read,grep", { parentMode: "print" }), "read,grep");
			assert.equal(resolveChildToolsArg("read,grep", { parentMode: "tui", noExtensions: true }), "read,grep");
			assert.equal(resolveChildToolsArg("+codemode,-write", { parentMode: "tui" }), "+codemode,-write");
		} finally {
			await registry.onSessionShutdown(parent.sessionId, "quit");
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("auto-aborts turns on timeoutSeconds in background and foreground, cancels pending UI, and force-kills wedged children", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-subagent-timeout-"));
		const runsDir = join(root, "runs");
		const registry = new SubagentRegistry();
		const resolveLaunch = createFakeLaunch(root);
		const parent: ParentSessionContext = {
			sessionId: "timeout-parent",
			sessionFile: undefined,
			provider: "mock",
			model: "mock-1",
			cwd: root,
		};
		const delivered: CompletionNotification[] = [];
		const removedUiIds: string[] = [];
		registry.attachBridge(
			parent.sessionId,
			makeBridge("tui", {
				confirmMode: "console",
				canDeliverNotification: () => true,
				deliverNotification: (n) => delivered.push(n),
				onBlockingUiRequestRemoved: (_run, id) => removedUiIds.push(id),
			}),
		);

		try {
			// Run all 4 timeout failure modes concurrently so the 1s timers overlap.
			const [bgSpawn, fgSpawn, uiSpawn, wedgedSpawn] = await Promise.all([
				registry.spawn(
					{ name: "bg-slow", prompt: "HOLD_FOR_ABORT", runMode: "background", autoStop: true, timeoutSeconds: 1 },
					parent,
					{ resolveLaunch, runsDir },
				),
				registry.spawn(
					{ name: "fg-slow", prompt: "HOLD_FOR_ABORT", runMode: "foreground", timeoutSeconds: 1 },
					parent,
					{ resolveLaunch, runsDir },
				),
				registry.spawn(
					{ name: "ui-stuck", prompt: "PARALLEL_UI_TEST", runMode: "background", timeoutSeconds: 1 },
					parent,
					{ resolveLaunch, runsDir },
				),
				registry.spawn(
					{ name: "wedged", prompt: "IGNORE_ABORT_TEST", runMode: "background", timeoutSeconds: 1 },
					parent,
					{ resolveLaunch, runsDir, turnTimeoutAbortGraceMs: 120 },
				),
			]);

			const fgResult = await fgSpawn.run.wait();
			assert.equal(fgResult.ok, false);
			assert.match(fgResult.output, /timed out after 1s \(turn aborted\)/);
			assert.equal(fgSpawn.run.state, "idle");

			// Allow background autoStop, UI cancellation, and wedged grace kill to finish.
			await new Promise((r) => setTimeout(r, 450));

			const bgNote = delivered.find((n) => n.handle === bgSpawn.run.handle);
			assert.ok(bgNote);
			assert.equal(bgNote.ok, false);
			assert.equal(bgNote.autoStopped, true);
			assert.match(bgNote.content, /timed out after 1s \(turn aborted\)/);
			assert.equal(registry.list(parent.sessionId).some((r) => r.handle === bgSpawn.run.handle), false);

			assert.ok(removedUiIds.includes("ui-1"));
			assert.equal(uiSpawn.run.pendingUiRequests.length, 0);
			assert.equal(uiSpawn.run.state, "idle");
			const uiNote = delivered.find((n) => n.handle === uiSpawn.run.handle);
			assert.ok(uiNote);
			assert.equal(uiNote.ok, false);
			assert.match(uiNote.content, /timed out after 1s/);

			assert.equal(wedgedSpawn.run.state, "error");
			assert.equal(wedgedSpawn.run.rpc, undefined);
			const wedgedNote = delivered.find((n) => n.handle === wedgedSpawn.run.handle);
			assert.ok(wedgedNote);
			assert.equal(wedgedNote.ok, false);
			assert.match(wedgedNote.content, /did not respond to abort/);
		} finally {
			await registry.onSessionShutdown(parent.sessionId, "quit");
			rmSync(root, { recursive: true, force: true });
		}
	});
});
