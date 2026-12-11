import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "./config.ts";

export type RunState = "starting" | "busy" | "idle" | "suspended" | "error" | "archived";

export const METADATA_VERSION = 3 as const;
export const METADATA_RUNTIME = "rpc" as const;

/**
 * Grace window before an orphan check may delete a persisted run whose parent
 * session file has not been flushed yet and whose PID check is inconclusive.
 */
export const ORPHAN_GRACE_MS = 60_000;

export interface RunMetadata {
	version: typeof METADATA_VERSION;
	runtime: typeof METADATA_RUNTIME;
	handle: string;
	name?: string;
	parentSessionId: string;
	parentSessionFile?: string;
	parentPid: number;
	childPid?: number;
	runDir: string;
	sessionFile: string;
	cwd: string;
	provider: string;
	model: string;
	thinking?: string;
	/** Extra pi CLI flags (tools, isolation) replayed when resuming a suspended run. */
	launchArgs?: string[];
	suspended?: boolean;
	archivedAt?: string;
	archiveReason?: string;
	state: RunState;
	hasStarted: boolean;
	createdAt: string;
	updatedAt: string;
	error?: string;
}

interface SessionEntry {
	type: string;
	id: string;
	parentId: string | null;
	message?: unknown;
}

export interface StoredAssistantMessage {
	role: "assistant";
	content?: unknown;
	stopReason?: string;
	errorMessage?: string;
}

export function getRunsDir(): string {
	return join(getAgentDir(), "subagents");
}

export function metadataPath(runDir: string): string {
	return join(runDir, "metadata.json");
}

export function isValidHandle(handle: string): boolean {
	return /^[a-z0-9]{4,32}$/.test(handle);
}

export function isValidRunName(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 64 &&
		value.trim() === value &&
		!/[\u0000-\u001f\u007f]/.test(value)
	);
}

export function normalizeRunName(value: string): string {
	const name = value.trim();
	if (!isValidRunName(name)) {
		throw new Error("Subagent name must be a single line of 1 to 64 characters");
	}
	return name;
}

export function runDisplayName(meta: Pick<RunMetadata, "handle" | "name">): string {
	return meta.name ? `${meta.name} (${meta.handle})` : meta.handle;
}

export function allocateHandle(existingHandles: ReadonlySet<string>, runsDir?: string): string {
	if (runsDir) mkdirSync(runsDir, { recursive: true, mode: 0o700 });
	for (let attempt = 0; attempt < 100; attempt++) {
		const handle = randomBytes(3).toString("hex");
		if (existingHandles.has(handle)) continue;
		if (runsDir && existsSync(join(runsDir, handle))) continue;
		return handle;
	}
	throw new Error("Could not allocate a unique subagent handle");
}

/**
 * Only recognise v3 RPC metadata. Unrecognised or older/newer schemas return undefined
 * and are never modified or deleted by this plugin.
 */
export function readMetadata(runDir: string): RunMetadata | undefined {
	try {
		const raw: unknown = JSON.parse(readFileSync(metadataPath(runDir), "utf8"));
		if (typeof raw !== "object" || raw === null) return undefined;
		const m = raw as Partial<RunMetadata>;
		if (
			m.version !== METADATA_VERSION ||
			m.runtime !== METADATA_RUNTIME ||
			typeof m.handle !== "string" ||
			!isValidHandle(m.handle) ||
			typeof m.parentSessionId !== "string" ||
			typeof m.sessionFile !== "string" ||
			typeof m.cwd !== "string" ||
			typeof m.provider !== "string" ||
			typeof m.model !== "string" ||
			(m.name !== undefined && !isValidRunName(m.name))
		) {
			return undefined;
		}
		return { ...(m as RunMetadata), runDir };
	} catch {
		return undefined;
	}
}

export function writeMetadata(metadata: RunMetadata): void {
	const target = metadataPath(metadata.runDir);
	mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
	const content = `${JSON.stringify(metadata, null, 2)}\n`;
	const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
	try {
		renameSync(tmp, target);
	} catch (error) {
		rmSync(tmp, { force: true });
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		// On Windows, transient EPERM/EACCES from indexers can block atomic rename over an existing file.
		if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
			writeFileSync(target, content, { encoding: "utf8", mode: 0o600 });
			return;
		}
		throw error;
	}
}

export function updateMetadata(runDir: string, patch: Partial<RunMetadata>): RunMetadata | undefined {
	const current = readMetadata(runDir);
	if (!current) return undefined;
	const next: RunMetadata = {
		...current,
		...patch,
		version: METADATA_VERSION,
		runtime: METADATA_RUNTIME,
		runDir: current.runDir,
		updatedAt: new Date().toISOString(),
	};
	writeMetadata(next);
	return next;
}

export function removeRunDir(runDir: string): void {
	rmSync(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

export function isPidAlive(pid: number | undefined): boolean {
	if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM means the process exists under another owner/sandbox; treat as alive.
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		return code === "EPERM";
	}
}

export function listPersistedRuns(parentSessionId?: string, runsDir = getRunsDir()): RunMetadata[] {
	if (!existsSync(runsDir)) return [];
	const runs: RunMetadata[] = [];
	for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const metadata = readMetadata(join(runsDir, entry.name));
		if (!metadata) continue;
		if (parentSessionId && metadata.parentSessionId !== parentSessionId) continue;
		runs.push(metadata);
	}
	return runs.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export interface PruneOptions {
	runsDir?: string;
	now?: number;
	checkPidAlive?: (pid: number | undefined) => boolean;
}

/**
 * Remove only v3 RPC run directories whose parent session is provably gone:
 * - Never touch non-v3 or unrecognised directories (Rule 5).
 * - Never prune a run belonging to the current session, or whose parentPid/childPid is alive.
 * - Never prune a run whose parentSessionFile exists on disk, or whose createdAt is within
 *   ORPHAN_GRACE_MS (guards concurrent windows before their first session flush).
 */
export function pruneOrphanRuns(currentSessionId: string, options: PruneOptions = {}): string[] {
	const root = options.runsDir ?? getRunsDir();
	if (!existsSync(root)) return [];
	const now = options.now ?? Date.now();
	const pidAlive = options.checkPidAlive ?? isPidAlive;
	const removed: string[] = [];

	for (const entry of readdirSync(root, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const runDir = join(root, entry.name);
		const metadata = readMetadata(runDir);
		if (!metadata) continue;
		if (metadata.parentSessionId === currentSessionId) continue;
		if (pidAlive(metadata.parentPid) || pidAlive(metadata.childPid)) continue;
		if (!metadata.parentSessionFile || existsSync(metadata.parentSessionFile)) continue;
		const createdAt = Date.parse(metadata.createdAt);
		if (Number.isFinite(createdAt) && now - createdAt < ORPHAN_GRACE_MS) continue;
		removeRunDir(runDir);
		removed.push(metadata.handle);
	}
	return removed;
}

function isSessionEntry(value: unknown): value is SessionEntry {
	if (typeof value !== "object" || value === null) return false;
	const entry = value as Record<string, unknown>;
	return (
		typeof entry.type === "string" &&
		typeof entry.id === "string" &&
		(entry.parentId === null || typeof entry.parentId === "string")
	);
}

function activeBranch(entries: SessionEntry[]): SessionEntry[] {
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	const branch: SessionEntry[] = [];
	const seen = new Set<string>();
	let current = entries.at(-1);
	while (current && !seen.has(current.id)) {
		branch.push(current);
		seen.add(current.id);
		current = current.parentId === null ? undefined : byId.get(current.parentId);
	}
	return branch.reverse();
}

export function readBranchMessagesFromFile(sessionFile: string): unknown[] {
	let content: string;
	try {
		content = readFileSync(sessionFile, "utf8");
	} catch {
		return [];
	}
	const entries: SessionEntry[] = [];
	for (const line of content.split("\n")) {
		if (!line.trim()) continue;
		try {
			const value: unknown = JSON.parse(line);
			if (isSessionEntry(value)) entries.push(value);
		} catch {
			// Ignore trailing incomplete JSONL line if a child exited mid-write.
		}
	}
	const messages: unknown[] = [];
	for (const entry of activeBranch(entries)) {
		if (entry.type === "message" && typeof entry.message === "object" && entry.message !== null) {
			messages.push(entry.message);
		}
	}
	return messages;
}

export function readLatestAssistantFromFile(sessionFile: string): StoredAssistantMessage | undefined {
	const messages = readBranchMessagesFromFile(sessionFile);
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i] as Record<string, unknown> | undefined;
		if (msg?.role === "assistant") return msg as unknown as StoredAssistantMessage;
	}
	return undefined;
}

export function extractAssistantText(message: { content?: unknown; errorMessage?: string }): string {
	if (!Array.isArray(message.content)) return message.errorMessage ?? "(no response text)";
	const parts: string[] = [];
	for (const block of message.content) {
		if (typeof block !== "object" || block === null) continue;
		const item = block as Record<string, unknown>;
		if (item.type === "text" && typeof item.text === "string") parts.push(item.text);
	}
	return parts.join("\n").trim() || message.errorMessage || "(no response text)";
}
