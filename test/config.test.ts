import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	DEFAULT_CONSOLE_KEYBINDINGS,
	normalizeKeyId,
	readSubagentConfig,
	reconcileActiveTools,
} from "../src/config.ts";

describe("exposure config, keybinding validation, and field-by-field merging", () => {
	it("matches each non-direct exposure strictly to its own carrier", () => {
		assert.deepEqual(reconcileActiveTools("codemode", ["read", "tool_search"]), [
			"read",
			"tool_search",
			"subagent",
		]);
		assert.deepEqual(reconcileActiveTools("deferred", ["read", "codemode"]), [
			"read",
			"codemode",
			"subagent",
		]);
		assert.equal(reconcileActiveTools("codemode", ["read", "codemode"]), undefined);
		assert.deepEqual(
			reconcileActiveTools("codemode", ["read", "codemode", "subagent"], { isReload: true }),
			["read", "codemode"],
		);
		assert.equal(reconcileActiveTools("deferred", ["read", "tool_search"]), undefined);
	});

	it("validates Pi KeyId syntax strictly, supporting ctrl++ while rejecting hyphens, duplicates, and modified escape", () => {
		assert.deepEqual(normalizeKeyId("Ctrl+P"), { ok: true, key: "ctrl+p" });
		assert.deepEqual(normalizeKeyId("ctrl++"), { ok: true, key: "ctrl++" });
		assert.deepEqual(normalizeKeyId("ESC"), { ok: true, key: "escape" });
		assert.deepEqual(normalizeKeyId("ctrl+pageup"), { ok: true, key: "ctrl+pageUp" });

		const hyphen = normalizeKeyId("ctrl-p");
		assert.equal(hyphen.ok, false);
		assert.match(hyphen.reason, /ctrl\+p/);

		assert.equal(normalizeKeyId("ctrl+ctrl+p").ok, false);
		assert.equal(normalizeKeyId("ctrl+escape").ok, false);
		assert.equal(normalizeKeyId("").ok, false);
	});

	it("merges defaults <- global <- project field-by-field even when PI_SUBAGENT_EXPOSURE is set, and guards close: [] and invalid arrays", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-subagent-cfg-"));
		const prevEnv = process.env.PI_SUBAGENT_EXPOSURE;
		const prevAgent = process.env.PI_CODING_AGENT_DIR;
		try {
			const agentDir = join(root, "agent");
			const projectDir = join(root, "project");
			mkdirSync(agentDir, { recursive: true });
			mkdirSync(join(projectDir, ".pi"), { recursive: true });
			process.env.PI_CODING_AGENT_DIR = agentDir;
			delete process.env.PI_SUBAGENT_EXPOSURE;

			const defaults = readSubagentConfig(projectDir);
			assert.equal(defaults.exposure, "direct");
			assert.equal(defaults.defaultWaitMode, "block");
			assert.equal(defaults.defaultTimeoutSeconds, 600);
			assert.equal(defaults.maxIdleTurns, 2);
			assert.equal(defaults.confirmMode, "confirmOnParent");
			assert.deepEqual(defaults.keybindings.prevTab, [...DEFAULT_CONSOLE_KEYBINDINGS.prevTab]);

			writeFileSync(
				join(agentDir, "subagent.json"),
				JSON.stringify({
					exposure: "codemode",
					defaultWaitMode: "notify",
					defaultTimeoutSeconds: 300,
					maxIdleTurns: 5,
					confirmMode: "console",
					keybindings: {
						prevTab: "ctrl+o",
						stop: ["ctrl+k", "alt+x"],
					},
				}),
			);

			// Project overrides only abort to [] (disabled) and supplies invalid close: [] + invalid hyphenated nextTab + invalid numbers/confirmMode.
			writeFileSync(
				join(projectDir, ".pi", "subagent.json"),
				JSON.stringify({
					defaultTimeoutSeconds: 0,
					maxIdleTurns: -1,
					confirmMode: "invalid-mode",
					keybindings: {
						abort: [],
						close: [],
						nextTab: ["ctrl-n"],
					},
				}),
			);

			// PI_SUBAGENT_EXPOSURE overrides only exposure without skipping file fields.
			process.env.PI_SUBAGENT_EXPOSURE = "direct";
			const merged = readSubagentConfig(projectDir);
			assert.equal(merged.exposure, "direct");
			assert.equal(merged.exposureSource, "env");
			assert.equal(merged.defaultWaitMode, "notify");
			assert.equal(merged.defaultTimeoutSeconds, 300);
			assert.equal(merged.maxIdleTurns, 5);
			assert.equal(merged.confirmMode, "console");
			assert.deepEqual(merged.keybindings.prevTab, ["ctrl+o"]);
			assert.deepEqual(merged.keybindings.stop, ["ctrl+k", "alt+x"]);
			assert.deepEqual(merged.keybindings.abort, []);
			// close: [] rejected -> keeps default; invalid ["ctrl-n"] rejected -> keeps default (never silently []).
			assert.deepEqual(merged.keybindings.close, [...DEFAULT_CONSOLE_KEYBINDINGS.close]);
			assert.deepEqual(merged.keybindings.nextTab, [...DEFAULT_CONSOLE_KEYBINDINGS.nextTab]);
		} finally {
			if (prevEnv === undefined) delete process.env.PI_SUBAGENT_EXPOSURE;
			else process.env.PI_SUBAGENT_EXPOSURE = prevEnv;
			if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgent;
			rmSync(root, { recursive: true, force: true });
		}
	});
});
