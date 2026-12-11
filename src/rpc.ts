import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import type {
	JsonAgentSessionEvent,
	RpcCommand,
	RpcExtensionUIRequest,
	RpcExtensionUIResponse,
	RpcResponse,
} from "@earendil-works/pi-coding-agent";
import { getPackageDir } from "@earendil-works/pi-coding-agent";

const MAX_STDERR_BYTES = 32 * 1024;
const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024;
const LF = 0x0a;
const CR = 0x0d;

/**
 * Byte-level JSONL line splitter that splits strictly on LF (0x0A), stripping an
 * optional preceding CR (0x0D). Unlike Node's `readline`, this never splits on
 * U+2028 or U+2029, which are valid unescaped characters inside JSON strings.
 * Caps buffered bytes per line so an unterminated giant stdout line cannot OOM the parent.
 */
export class StrictLfLineSplitter {
	private chunks: Buffer[] = [];
	private bufferedLength = 0;
	private droppingOversizedLine = false;
	private readonly maxLineBytes: number;
	private readonly onLine: (line: string) => void;

	constructor(onLine: (line: string) => void, maxLineBytes = DEFAULT_MAX_LINE_BYTES) {
		this.onLine = onLine;
		this.maxLineBytes = maxLineBytes;
	}

	push(chunk: Buffer): void {
		let start = 0;
		for (let i = 0; i < chunk.length; i++) {
			if (chunk[i] !== LF) continue;
			if (this.droppingOversizedLine) {
				this.droppingOversizedLine = false;
				this.chunks = [];
				this.bufferedLength = 0;
				start = i + 1;
				continue;
			}
			const slice = chunk.subarray(start, i);
			const totalLen = this.bufferedLength + slice.length;
			if (totalLen > this.maxLineBytes) {
				this.chunks = [];
				this.bufferedLength = 0;
				start = i + 1;
				continue;
			}
			const lineBuf = this.chunks.length > 0 ? Buffer.concat([...this.chunks, slice], totalLen) : slice;
			this.chunks = [];
			this.bufferedLength = 0;
			const end = lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === CR ? lineBuf.length - 1 : lineBuf.length;
			this.onLine(lineBuf.subarray(0, end).toString("utf8"));
			start = i + 1;
		}
		if (start < chunk.length && !this.droppingOversizedLine) {
			const tailLen = chunk.length - start;
			if (this.bufferedLength + tailLen > this.maxLineBytes) {
				this.chunks = [];
				this.bufferedLength = 0;
				this.droppingOversizedLine = true;
				return;
			}
			const tail = Buffer.from(chunk.subarray(start));
			this.chunks.push(tail);
			this.bufferedLength += tail.length;
		}
	}

	flush(): void {
		if (this.droppingOversizedLine) {
			this.droppingOversizedLine = false;
			this.chunks = [];
			this.bufferedLength = 0;
			return;
		}
		if (this.bufferedLength === 0) return;
		const lineBuf = Buffer.concat(this.chunks, this.bufferedLength);
		this.chunks = [];
		this.bufferedLength = 0;
		const end = lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === CR ? lineBuf.length - 1 : lineBuf.length;
		this.onLine(lineBuf.subarray(0, end).toString("utf8"));
	}
}

export interface LaunchSpec {
	command: string;
	args: string[];
}

export interface ResolveLaunchOptions {
	execPath?: string;
	argv1?: string;
	packageDir?: string;
	fileExists?: (path: string) => boolean;
}

function isJsRuntimeExecutable(execPath: string): boolean {
	const base = basename(execPath).toLowerCase();
	return base === "node" || base === "node.exe" || base === "bun" || base === "bun.exe";
}

function isCompiledBunBinary(execPath: string, argv1: string | undefined): boolean {
	if (!isJsRuntimeExecutable(execPath)) return true;
	if (!argv1) return false;
	return argv1.includes("$bunfs") || argv1.includes("~BUN") || argv1.includes("%7EBUN");
}

/**
 * Resolve how to launch Pi in RPC mode without relying on PATH or shell wrappers.
 * Detects compiled standalone binaries explicitly instead of checking file absence,
 * avoiding passing a JS path as a positional prompt when PI_PACKAGE_DIR is set.
 */
export function resolvePiRpcLaunch(rpcArgs: readonly string[], options: ResolveLaunchOptions = {}): LaunchSpec {
	const execPath = options.execPath ?? process.execPath;
	const argv1 = options.argv1 ?? process.argv[1];
	const fileExists = options.fileExists ?? existsSync;

	if (isCompiledBunBinary(execPath, argv1)) {
		return {
			command: execPath,
			args: ["--mode", "rpc", ...rpcArgs],
		};
	}

	const pkgDir = options.packageDir ?? getPackageDir();
	const bundledRpc = join(pkgDir, "dist", "bundle", "rpc-entry.js");
	if (fileExists(bundledRpc)) {
		// rpc-entry.js prepends ["--mode", "rpc"] itself.
		return { command: execPath, args: [bundledRpc, ...rpcArgs] };
	}

	const unbundledRpc = join(pkgDir, "dist", "rpc-entry.js");
	if (fileExists(unbundledRpc)) {
		return { command: execPath, args: [unbundledRpc, ...rpcArgs] };
	}

	const cliEntry = join(pkgDir, "dist", "cli.js");
	if (fileExists(cliEntry)) {
		return { command: execPath, args: [cliEntry, "--mode", "rpc", ...rpcArgs] };
	}

	const bundledCli = join(pkgDir, "dist", "bundle", "cli.js");
	if (fileExists(bundledCli)) {
		return { command: execPath, args: [bundledCli, "--mode", "rpc", ...rpcArgs] };
	}

	throw new Error(`Could not locate Pi CLI entry point under ${pkgDir}`);
}

export interface ProcessTreeKillOptions {
	platform?: NodeJS.Platform;
	spawnFn?: typeof spawn;
	killFn?: (pid: number, signal: NodeJS.Signals) => void;
	systemRoot?: string;
}

/**
 * Terminate a child process and its descendant process tree:
 * - On Windows, invoke %SystemRoot%\System32\taskkill.exe /F /T /PID <pid> (hidden).
 * - On POSIX, signal the child's process group (-pid) first, falling back to pid.
 */
export async function killProcessTree(
	pid: number,
	deadlineMs = 1000,
	options: ProcessTreeKillOptions = {},
): Promise<void> {
	if (!Number.isInteger(pid) || pid <= 0) return;
	const platform = options.platform ?? process.platform;

	if (platform === "win32") {
		const spawnFn = options.spawnFn ?? spawn;
		const systemRoot = options.systemRoot ?? process.env.SystemRoot ?? "C:\\Windows";
		const taskkillPath = join(systemRoot, "System32", "taskkill.exe");
		await new Promise<void>((resolveDone) => {
			let settled = false;
			const finish = (): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolveDone();
			};
			const timer = setTimeout(finish, Math.max(50, deadlineMs));
			timer.unref();
			try {
				const killer = spawnFn(taskkillPath, ["/F", "/T", "/PID", String(pid)], {
					stdio: "ignore",
					windowsHide: true,
				});
				killer.once("error", finish);
				killer.once("exit", finish);
			} catch {
				finish();
			}
		});
		return;
	}

	const killFn = options.killFn ?? ((targetPid, sig) => process.kill(targetPid, sig));
	try {
		killFn(-pid, "SIGKILL");
	} catch {
		try {
			killFn(pid, "SIGKILL");
		} catch {
			// Process already exited.
		}
	}
}

export interface RpcProcessHandlers {
	onEvent?: (event: JsonAgentSessionEvent) => void;
	onUiRequest?: (request: RpcExtensionUIRequest) => void;
	onStderr?: (chunk: string) => void;
	onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
}

interface PendingCommand {
	resolve: (response: RpcResponse) => void;
	reject: (error: Error) => void;
}

export class RpcProcess {
	private child: ChildProcess | undefined;
	private readonly pending = new Map<string, PendingCommand>();
	private readonly handlers: RpcProcessHandlers;
	private nextRequestId = 0;
	private stderrText = "";
	private exited = false;
	private exitPromiseResolve?: () => void;
	private readonly exitPromise: Promise<void>;

	constructor(handlers: RpcProcessHandlers = {}) {
		this.handlers = handlers;
		this.exitPromise = new Promise<void>((resolve) => {
			this.exitPromiseResolve = resolve;
		});
	}

	get pid(): number | undefined {
		return this.child?.pid;
	}

	get isAlive(): boolean {
		return Boolean(this.child) && !this.exited;
	}

	get stderr(): string {
		return this.stderrText;
	}

	start(options: {
		cwd: string;
		args: readonly string[];
		env?: NodeJS.ProcessEnv;
		resolveLaunch?: (rpcArgs: readonly string[]) => LaunchSpec;
	}): void {
		if (this.child) throw new Error("RPC process already started");
		const spec = (options.resolveLaunch ?? resolvePiRpcLaunch)(options.args);
		// On POSIX, spawn in its own process group so forced stop terminates descendant shells too.
		// Stdin pipe EOF still delivers cleanly when the parent exits.
		const child = spawn(spec.command, spec.args, {
			cwd: options.cwd,
			env: options.env ?? process.env,
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
			detached: process.platform !== "win32",
		});
		this.child = child;

		const splitter = new StrictLfLineSplitter((line) => this.handleLine(line));
		child.stdout?.on("data", (chunk: Buffer) => splitter.push(chunk));
		child.stdout?.on("end", () => splitter.flush());

		child.stderr?.on("data", (chunk: Buffer) => {
			const text = chunk.toString("utf8");
			this.stderrText += text;
			if (this.stderrText.length > MAX_STDERR_BYTES) {
				this.stderrText = this.stderrText.slice(this.stderrText.length - MAX_STDERR_BYTES);
			}
			this.handlers.onStderr?.(text);
		});

		const finishExit = (code: number | null, signal: NodeJS.Signals | null, err?: Error): void => {
			if (this.exited) return;
			this.exited = true;
			const reason =
				err?.message ??
				(signal
					? `Subagent process killed by ${signal}`
					: `Subagent process exited with code ${code ?? "unknown"}`);
			const detail = this.stderrText.trim();
			const rejection = new Error(detail ? `${reason}: ${detail}` : reason);
			for (const entry of this.pending.values()) entry.reject(rejection);
			this.pending.clear();
			this.exitPromiseResolve?.();
			this.handlers.onExit?.(code, signal);
		};

		child.once("error", (error) => finishExit(null, null, error));
		// Wait for "close" rather than "exit" so stdout/stderr pipes finish draining
		// before finishExit() builds error diagnostics or transitions run state.
		child.once("close", (code, signal) => finishExit(code, signal));
		child.stdin?.on("error", () => {
			// Ignore EPIPE when child exits concurrently with a write.
		});
	}

	private handleLine(line: string): void {
		if (!line.trim()) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return;
		}
		if (typeof parsed !== "object" || parsed === null) return;
		const record = parsed as Record<string, unknown>;

		if (record.type === "response") {
			const id = typeof record.id === "string" ? record.id : undefined;
			if (id) {
				const pending = this.pending.get(id);
				if (pending) {
					this.pending.delete(id);
					pending.resolve(record as unknown as RpcResponse);
				}
			}
			return;
		}

		if (record.type === "extension_ui_request") {
			this.handlers.onUiRequest?.(record as unknown as RpcExtensionUIRequest);
			return;
		}

		this.handlers.onEvent?.(record as unknown as JsonAgentSessionEvent);
	}

	sendCommand<T extends RpcCommand>(command: T, timeoutMs = 30_000): Promise<RpcResponse> {
		if (!this.child?.stdin || this.exited) {
			return Promise.reject(new Error("Subagent process is not running"));
		}
		const id = `req-${++this.nextRequestId}`;
		const payload = `${JSON.stringify({ ...command, id })}\n`;

		return new Promise<RpcResponse>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`RPC command "${command.type}" timed out after ${timeoutMs}ms`));
			}, timeoutMs);
			timer.unref();

			this.pending.set(id, {
				resolve: (res) => {
					clearTimeout(timer);
					resolve(res);
				},
				reject: (err) => {
					clearTimeout(timer);
					reject(err);
				},
			});

			try {
				this.child!.stdin!.write(payload);
			} catch (error) {
				clearTimeout(timer);
				this.pending.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	sendUiResponse(response: RpcExtensionUIResponse): void {
		if (!this.child?.stdin || this.exited) return;
		try {
			this.child.stdin.write(`${JSON.stringify(response)}\n`);
		} catch {
			// Child exited before receiving the UI response.
		}
	}

	/**
	 * Orderly shutdown bounded by a hard total deadline so session shutdown never
	 * outlasts Pi's terminal-lost exit window.
	 */
	async shutdown(options: { abortFirst?: boolean; totalBudgetMs?: number } = {}): Promise<void> {
		if (!this.child || this.exited) return;
		const totalBudgetMs = options.totalBudgetMs ?? 1500;
		const deadline = Date.now() + totalBudgetMs;

		if (options.abortFirst) {
			const abortBudget = Math.min(350, Math.max(50, deadline - Date.now()));
			await Promise.race([
				this.sendCommand({ type: "abort" }, abortBudget).catch(() => undefined),
				this.exitPromise,
			]);
		}

		if (!this.exited) {
			try {
				this.child.stdin?.end();
			} catch {
				// Ignore already-closed stdin.
			}
		}

		const gracefulBudget = Math.max(100, deadline - Date.now() - 400);
		if (!this.exited) {
			await Promise.race([
				this.exitPromise,
				new Promise<void>((resolve) => {
					const t = setTimeout(resolve, gracefulBudget);
					t.unref();
				}),
			]);
		}

		if (!this.exited && this.child.pid) {
			const killBudget = Math.max(150, deadline - Date.now());
			await killProcessTree(this.child.pid, killBudget);
			await Promise.race([
				this.exitPromise,
				new Promise<void>((resolve) => {
					const t = setTimeout(resolve, 150);
					t.unref();
				}),
			]);
		}
	}
}
