import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	METADATA_RUNTIME,
	METADATA_VERSION,
	ORPHAN_GRACE_MS,
	pruneOrphanRuns,
	readMetadata,
	writeMetadata,
	type RunMetadata,
} from "../src/store.ts";

function makeV3(runsDir: string, handle: string, overrides: Partial<RunMetadata> = {}): RunMetadata {
	const runDir = join(runsDir, handle);
	const oldTime = new Date(Date.now() - ORPHAN_GRACE_MS - 10_000).toISOString();
	return {
		version: METADATA_VERSION,
		runtime: METADATA_RUNTIME,
		handle,
		parentSessionId: "other-session",
		parentSessionFile: join(runsDir, "missing-parent.jsonl"),
		parentPid: 999999,
		runDir,
		sessionFile: join(runDir, "session.jsonl"),
		cwd: runsDir,
		provider: "test",
		model: "test-model",
		state: "idle",
		hasStarted: true,
		createdAt: oldTime,
		updatedAt: oldTime,
		...overrides,
	};
}

describe("store coexistence and safe orphan pruning", () => {
	it("never deletes v2/foreign directories or live/recent concurrent-window runs, but prunes dead v3 orphans", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-subagent-store-"));
		try {
			// 1. Foreign v2 directory (e.g. another schema) must be ignored and preserved.
			const v2Dir = join(root, "aa1122");
			mkdirSync(v2Dir, { recursive: true });
			writeFileSync(
				join(v2Dir, "metadata.json"),
				JSON.stringify({ version: 2, sessionFile: join(v2Dir, "session.jsonl") }),
			);
			assert.equal(readMetadata(v2Dir), undefined);

			// 2. Concurrent window whose parentSessionFile has not flushed yet, but parentPid is alive.
			const liveParent = makeV3(root, "bb1122", { parentPid: 55555 });
			writeMetadata(liveParent);

			// 3. Recent run within grace window (even if PID check returns false).
			const recentRun = makeV3(root, "cc1122", {
				parentPid: 88888,
				createdAt: new Date().toISOString(),
			});
			writeMetadata(recentRun);

			// 4. Confirmed dead v3 orphan whose parent session file is gone.
			const deadOrphan = makeV3(root, "dd1122", { parentPid: 77777 });
			writeMetadata(deadOrphan);

			const removed = pruneOrphanRuns("current-session", {
				runsDir: root,
				checkPidAlive: (pid) => pid === 55555,
			});

			assert.deepEqual(removed, ["dd1122"]);
			assert.equal(existsSync(v2Dir), true);
			assert.equal(existsSync(liveParent.runDir), true);
			assert.equal(existsSync(recentRun.runDir), true);
			assert.equal(existsSync(deadOrphan.runDir), false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
