import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import { killProcessTree, resolvePiRpcLaunch, StrictLfLineSplitter } from "../src/rpc.ts";

describe("StrictLfLineSplitter", () => {
	it("preserves U+2028 and U+2029 inside JSON strings while splitting only on LF/CRLF", () => {
		const lines: string[] = [];
		const splitter = new StrictLfLineSplitter((line) => lines.push(line));
		const payload = JSON.stringify({ text: "a\u2028b\u2029c" });
		const raw = Buffer.from(`${payload}\r\n{"ok":true}\n`, "utf8");

		// Feed across arbitrary multi-byte split points.
		splitter.push(raw.subarray(0, 12));
		splitter.push(raw.subarray(12, 27));
		splitter.push(raw.subarray(27));
		splitter.flush();

		assert.equal(lines.length, 2);
		assert.deepEqual(JSON.parse(lines[0]!), { text: "a\u2028b\u2029c" });
		assert.deepEqual(JSON.parse(lines[1]!), { ok: true });
	});

	it("drops oversized lines without unbounded buffering and resumes cleanly on the next LF", () => {
		const lines: string[] = [];
		const splitter = new StrictLfLineSplitter((line) => lines.push(line), 32);
		splitter.push(Buffer.from("x".repeat(60) + "\n{\"after\":1}\n", "utf8"));
		splitter.flush();

		assert.equal(lines.length, 1);
		assert.deepEqual(JSON.parse(lines[0]!), { after: 1 });
	});
});

describe("resolvePiRpcLaunch", () => {
	it("detects compiled binaries directly instead of checking file absence", () => {
		// Even when dist/bundle/rpc-entry.js exists (e.g. PI_PACKAGE_DIR set),
		// a compiled binary must receive --mode rpc rather than a JS file path.
		const spec = resolvePiRpcLaunch(["--no-session"], {
			execPath: "/usr/local/bin/pi",
			argv1: "/$bunfs/root/cli.js",
			packageDir: "/fake/pkg",
			fileExists: () => true,
		});
		assert.deepEqual(spec, {
			command: "/usr/local/bin/pi",
			args: ["--mode", "rpc", "--no-session"],
		});
	});

	it("probes bundled rpc-entry, unbundled rpc-entry, then cli.js for JS runtimes", () => {
		const bundled = resolvePiRpcLaunch(["--no-session"], {
			execPath: "/usr/bin/node",
			argv1: "/fake/pkg/dist/bundle/cli.js",
			packageDir: "/fake/pkg",
			fileExists: (p) => p.endsWith("dist/bundle/rpc-entry.js"),
		});
		assert.deepEqual(bundled, {
			command: "/usr/bin/node",
			args: ["/fake/pkg/dist/bundle/rpc-entry.js", "--no-session"],
		});

		const cliFallback = resolvePiRpcLaunch(["--no-session"], {
			execPath: "/usr/bin/bun",
			argv1: "/fake/pkg/dist/cli.js",
			packageDir: "/fake/pkg",
			fileExists: (p) => p.endsWith("dist/cli.js"),
		});
		assert.deepEqual(cliFallback, {
			command: "/usr/bin/bun",
			args: ["/fake/pkg/dist/cli.js", "--mode", "rpc", "--no-session"],
		});
	});
});

describe("killProcessTree", () => {
	it("invokes hidden taskkill /F /T /PID on win32", async () => {
		let captured: { cmd: string; args: readonly string[]; opts: Record<string, unknown> } | undefined;
		await killProcessTree(4242, 500, {
			platform: "win32",
			systemRoot: "C:\\Windows",
			spawnFn: ((cmd: string, args: readonly string[], opts: Record<string, unknown>) => {
				captured = { cmd, args, opts };
				const emitter = new EventEmitter();
				queueMicrotask(() => emitter.emit("exit", 0));
				return emitter;
			}) as never,
		});

		assert.ok(captured);
		assert.match(captured.cmd, /taskkill\.exe$/);
		assert.deepEqual(captured.args, ["/F", "/T", "/PID", "4242"]);
		assert.equal(captured.opts.windowsHide, true);
	});

	it("signals process group first and falls back to pid on POSIX", async () => {
		const calls: Array<{ pid: number; signal: NodeJS.Signals }> = [];
		await killProcessTree(999, 500, {
			platform: "linux",
			killFn: (pid, signal) => {
				calls.push({ pid, signal });
				if (pid < 0) throw new Error("ESRCH");
			},
		});

		assert.deepEqual(calls, [
			{ pid: -999, signal: "SIGKILL" },
			{ pid: 999, signal: "SIGKILL" },
		]);
	});
});
