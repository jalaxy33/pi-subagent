import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
	ExtensionContext,
	KeybindingsManager,
	Theme,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
	AssistantMessageComponent,
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createPowerShellToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	highlightCode,
	SettingsManager,
	ToolExecutionComponent,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import {
	Editor,
	Input,
	Key,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
	type Focusable,
	type KeyId,
	type MarkdownTheme,
	type OverlayHandle,
	type SelectListTheme,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { getAgentDir, type ConsoleKeybindings } from "./config.ts";
import type {
	BlockingUiRequest,
	ClearedQueueResult,
	SubagentRegistry,
	SubagentRun,
	TranscriptItem,
} from "./manager.ts";

export interface OpenConsoleOptions {
	ctx: ExtensionContext;
	registry: SubagentRegistry;
	sessionId: string;
	parentCwd: string;
	keybindings: ConsoleKeybindings;
	defaultTimeoutSeconds: number;
	initialHandle?: string;
	onOpened?: (controller: ConsoleController) => void;
	onClosed?: () => void;
	onNotice?: (message: string, level: "info" | "warning" | "error") => void;
}

export interface ConsoleController {
	refresh(): void;
	focus(): void;
	isShowingRun(handle: string): boolean;
	flashNotice(message: string): void;
}

function buildSelectListTheme(theme: Theme): SelectListTheme {
	return {
		selectedPrefix: (text) => theme.fg("accent", text),
		selectedText: (text) => theme.fg("accent", text),
		description: (text) => theme.fg("muted", text),
		scrollInfo: (text) => theme.fg("dim", text),
		noMatch: (text) => theme.fg("warning", text),
	};
}

export function buildMarkdownTheme(theme: Theme): MarkdownTheme {
	return {
		heading: (text) => theme.fg("mdHeading", theme.bold(text)),
		link: (text) => theme.fg("mdLink", text),
		linkUrl: (text) => theme.fg("mdLinkUrl", text),
		code: (text) => theme.fg("mdCode", text),
		codeBlock: (text) => theme.fg("mdCodeBlock", text),
		codeBlockBorder: (text) => theme.fg("mdCodeBlockBorder", text),
		quote: (text) => theme.fg("mdQuote", text),
		quoteBorder: (text) => theme.fg("mdQuoteBorder", text),
		hr: (text) => theme.fg("mdHr", text),
		listBullet: (text) => theme.fg("mdListBullet", text),
		bold: (text) => theme.bold(text),
		italic: (text) => theme.italic(text),
		strikethrough: (text) => theme.strikethrough(text),
		underline: (text) => theme.underline(text),
		highlightCode: (code, lang) => {
			try {
				return highlightCode(code, lang);
			} catch {
				return code.split("\n").map((line) => theme.fg("mdCodeBlock", line));
			}
		},
	};
}

function formatKeyLabel(keyId: string): string {
	const isMac = process.platform === "darwin";
	return keyId
		.split("+")
		.map((part) => {
			const lower = part.toLowerCase();
			if (lower === "ctrl") return "Ctrl";
			if (lower === "alt") return isMac ? "Opt" : "Alt";
			if (lower === "shift") return "Shift";
			if (lower === "super") return isMac ? "Cmd" : "Super";
			if (lower === "escape" || lower === "esc") return "Esc";
			if (lower === "enter" || lower === "return") return "Enter";
			if (lower === "pageup") return "PgUp";
			if (lower === "pagedown") return "PgDn";
			if (lower.length === 1) return lower.toUpperCase();
			return part[0]!.toUpperCase() + part.slice(1);
		})
		.join("+");
}

function formatKeyPair(prev: string, next: string): string {
	if (!prev || !next) return prev || next;
	const prevIdx = prev.lastIndexOf("+");
	const nextIdx = next.lastIndexOf("+");
	if (prevIdx > 0 && prevIdx === nextIdx && prev.slice(0, prevIdx) === next.slice(0, nextIdx)) {
		return `${prev}/${next.slice(nextIdx + 1)}`;
	}
	return `${prev}/${next}`;
}

function formatKeyList(keys: readonly string[], maxShown = 2): string {
	return keys.slice(0, maxShown).map(formatKeyLabel).join("/");
}

function matchesAnyKey(data: string, keys: readonly string[]): string | undefined {
	for (const key of keys) {
		if (matchesKey(data, key as KeyId)) return key;
	}
	return undefined;
}

function padRightVisible(text: string, targetWidth: number): string {
	const clipped = truncateToWidth(text, targetWidth);
	const w = visibleWidth(clipped);
	return w >= targetWidth ? clipped : clipped + " ".repeat(targetWidth - w);
}

function formatCwdShort(cwd: string): string {
	const home = homedir();
	if (!home) return cwd;
	const resolvedCwd = resolve(cwd);
	const resolvedHome = resolve(home);
	const rel = relative(resolvedHome, resolvedCwd);
	if (rel === "") return "~";
	if (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel)) return `~${sep}${rel}`;
	return resolvedCwd;
}

function formatCompactTokens(count: number): string {
	if (count < 1000) return String(count);
	if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1_000_000).toFixed(1)}M`;
}

function alignLeftRight(left: string, right: string, width: number): string {
	const rightClipped = truncateToWidth(right, width);
	const rw = visibleWidth(rightClipped);
	const maxLeft = Math.max(0, width - rw - 2);
	if (maxLeft <= 0) return rightClipped;
	const leftClipped = truncateToWidth(left, maxLeft);
	const lw = visibleWidth(leftClipped);
	const gap = Math.max(1, width - lw - rw);
	return `${leftClipped}${" ".repeat(gap)}${rightClipped}`;
}

function frameRow(content: string, innerWidth: number, borderFn: (s: string) => string): string {
	return `${borderFn("│")} ${padRightVisible(content, innerWidth)} ${borderFn("│")}`;
}

function toAssistantMessage(item: Extract<TranscriptItem, { kind: "assistant" }>, run: SubagentRun): AssistantMessage {
	const content: AssistantMessage["content"] = [];
	if (item.thinking) content.push({ type: "thinking", thinking: item.thinking });
	if (item.text) content.push({ type: "text", text: item.text });
	return {
		role: "assistant",
		content,
		api: "openai-completions",
		provider: run.provider,
		model: run.model,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: (item.stopReason as AssistantMessage["stopReason"]) ?? "stop",
		errorMessage: item.errorMessage,
		timestamp: Date.now(),
	};
}

interface ViewportMouseTarget {
	component: Component;
	localY: number;
	height: number;
}

class SubagentConsoleComponent implements Component, Focusable {
	private _focused = false;
	private disposed = false;
	private selectedHandle: string;
	private followTail = true;
	private scrollOffset = 0;
	private lastTotalViewportLines = 0;
	private lastViewportHeight = 10;
	private lastInnerWidth = 80;
	private statusFlash = "";
	private confirmStopHandle?: string;
	private hideThinkingBlock: boolean;
	private expandTools: boolean;

	private visibleMouseTargets: Array<ViewportMouseTarget | undefined> = [];
	private readonly drafts = new Map<string, string>();
	private readonly userComponentCache = new WeakMap<object, UserMessageComponent>();
	private readonly assistantComponentCache = new WeakMap<
		object,
		{ revision: number; hideThinking: boolean; component: AssistantMessageComponent }
	>();
	private readonly toolComponentCache = new WeakMap<
		object,
		{ revision: number; expanded: boolean; component: ToolExecutionComponent }
	>();
	private readonly cachedComponents = new Set<Component>();
	private readonly builtInToolDefsByCwd = new Map<string, Map<string, ToolDefinition<any, any, any>>>();
	private readonly markdownTheme: MarkdownTheme;

	// Dialog widget state for active extension_ui_request
	private activeDialogId?: string;
	private dialogSelectIndex = 0;
	private dialogConfirmYes = true;
	private readonly dialogInput: Input;

	private readonly editor: Editor;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly consoleKeys: ConsoleKeybindings;
	private readonly defaultTimeoutSeconds: number;
	private readonly registry: SubagentRegistry;
	private readonly sessionId: string;
	private readonly parentCwd: string;
	private readonly done: () => void;
	private readonly onDispose: () => void;
	private readonly onNotice?: (message: string, level: "info" | "warning" | "error") => void;

	constructor(args: {
		tui: TUI;
		theme: Theme;
		keybindings: KeybindingsManager;
		consoleKeys: ConsoleKeybindings;
		defaultTimeoutSeconds: number;
		registry: SubagentRegistry;
		sessionId: string;
		parentCwd: string;
		initialHandle?: string;
		initialToolsExpanded: boolean;
		initialHideThinkingBlock: boolean;
		done: () => void;
		onDispose: () => void;
		onNotice?: (message: string, level: "info" | "warning" | "error") => void;
	}) {
		this.tui = args.tui;
		this.theme = args.theme;
		this.keybindings = args.keybindings;
		this.consoleKeys = args.consoleKeys;
		this.defaultTimeoutSeconds = args.defaultTimeoutSeconds;
		this.registry = args.registry;
		this.sessionId = args.sessionId;
		this.parentCwd = args.parentCwd;
		this.expandTools = args.initialToolsExpanded;
		this.hideThinkingBlock = args.initialHideThinkingBlock;
		this.done = args.done;
		this.onDispose = args.onDispose;
		this.onNotice = args.onNotice;
		this.markdownTheme = buildMarkdownTheme(this.theme);

		const runs = this.registry.list(this.sessionId);
		const requested = args.initialHandle ? runs.find((r) => r.handle === args.initialHandle) : undefined;
		const waiting = runs.find((r) => r.pendingUiRequests.length > 0);
		const busy = runs.find((r) => r.state === "busy");
		this.selectedHandle = requested?.handle ?? waiting?.handle ?? busy?.handle ?? runs[0]?.handle ?? "";

		this.editor = new Editor(
			this.tui,
			{
				borderColor: (s) => this.theme.fg("borderMuted", s),
				selectList: buildSelectListTheme(this.theme),
			},
			{ paddingX: 0 },
		);
		this.editor.onSubmit = (text) => {
			this.submitEditorText(text, false);
		};

		this.dialogInput = new Input({ placeholder: "Type response..." });
		this.dialogInput.onSubmit = (value) => {
			const run = this.selectedRun();
			const dialog = this.currentBlockingDialog();
			if (run && dialog && (dialog.method === "input" || dialog.method === "editor")) {
				run.respondToUiRequest({ type: "extension_ui_response", id: dialog.id, value });
				this.syncChildFocus();
				this.tui.requestRender();
			}
		};
		this.dialogInput.onEscape = () => {
			const run = this.selectedRun();
			const dialog = this.currentBlockingDialog();
			if (run && dialog) {
				run.respondToUiRequest({ type: "extension_ui_response", id: dialog.id, cancelled: true });
				this.statusFlash = "Dismissed prompt";
				this.syncChildFocus();
				this.tui.requestRender();
			}
		};
	}

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.syncChildFocus();
	}

	private syncChildFocus(): void {
		const dialog = this.currentBlockingDialog();
		const useDialogInput = Boolean(dialog && (dialog.method === "input" || dialog.method === "editor"));
		this.dialogInput.focused = this._focused && useDialogInput;
		this.editor.focused = this._focused && !dialog && Boolean(this.selectedRun());
	}

	private currentRuns(): SubagentRun[] {
		return this.registry.list(this.sessionId);
	}

	private saveCurrentDraft(): void {
		if (!this.selectedHandle) return;
		const text = this.editor.getExpandedText();
		if (text.length > 0) this.drafts.set(this.selectedHandle, text);
		else this.drafts.delete(this.selectedHandle);
	}

	private loadDraftFor(handle: string): void {
		this.editor.setText(this.drafts.get(handle) ?? "");
	}

	private selectedRun(): SubagentRun | undefined {
		const runs = this.currentRuns();
		if (runs.length === 0) return undefined;
		const found = runs.find((r) => r.handle === this.selectedHandle);
		if (found) return found;
		this.drafts.delete(this.selectedHandle);
		const fallback = runs.find((r) => r.pendingUiRequests.length > 0) ?? runs[0]!;
		this.selectedHandle = fallback.handle;
		this.loadDraftFor(fallback.handle);
		return fallback;
	}

	private currentBlockingDialog(): BlockingUiRequest | undefined {
		const run = this.selectedRun();
		const pending = run?.pendingUiRequests[0]?.request;
		if (!pending) {
			this.activeDialogId = undefined;
			return undefined;
		}
		if (this.activeDialogId !== pending.id) {
			this.activeDialogId = pending.id;
			this.dialogSelectIndex = 0;
			this.dialogConfirmYes = true;
			if (pending.method === "editor") {
				this.dialogInput.setValue(pending.prefill ?? "");
			} else if (pending.method === "input") {
				this.dialogInput.setValue("");
			}
		}
		return pending;
	}

	isShowingRun(handle: string): boolean {
		return this.selectedHandle === handle;
	}

	flashNotice(message: string): void {
		if (this.disposed) return;
		this.statusFlash = message;
		this.tui.requestRender();
	}

	refresh(): void {
		if (this.disposed) return;
		if (this.currentRuns().length === 0) {
			this.onNotice?.("No active subagents", "info");
			this.done();
			return;
		}
		this.selectedRun();
		this.syncChildFocus();
		this.tui.requestRender();
	}

	dispose(): void {
		this.disposed = true;
		this.cachedComponents.clear();
		this.onDispose();
	}

	invalidate(): void {
		this.editor.invalidate();
		this.dialogInput.invalidate();
		for (const comp of this.cachedComponents) comp.invalidate();
	}

	private cycleTab(delta: number): void {
		const runs = this.currentRuns();
		if (runs.length <= 1) return;
		this.saveCurrentDraft();
		const idx = Math.max(
			0,
			runs.findIndex((r) => r.handle === this.selectedHandle),
		);
		const next = runs[(idx + delta + runs.length) % runs.length]!;
		this.selectedHandle = next.handle;
		this.loadDraftFor(next.handle);
		this.followTail = true;
		this.scrollOffset = 0;
		this.confirmStopHandle = undefined;
		this.statusFlash = "";
		this.syncChildFocus();
		this.tui.requestRender();
	}

	private scrollBy(deltaLines: number): void {
		const maxScroll = Math.max(0, this.lastTotalViewportLines - this.lastViewportHeight);
		const base = this.followTail ? maxScroll : this.scrollOffset;
		const next = Math.max(0, Math.min(maxScroll, base + deltaLines));
		this.scrollOffset = next;
		this.followTail = next >= maxScroll;
		this.tui.requestRender();
	}

	private scrollToEdge(edge: "top" | "bottom"): void {
		const maxScroll = Math.max(0, this.lastTotalViewportLines - this.lastViewportHeight);
		this.scrollOffset = edge === "top" ? 0 : maxScroll;
		this.followTail = edge === "bottom";
		this.tui.requestRender();
	}

	/**
	 * Shared queue-restoration helper for both `app.message.dequeue` and `abort`:
	 * prepends cleared steering/follow-up text before the target handle's draft,
	 * even if the user switched tabs while the async RPC call was in flight.
	 */
	private restoreQueuedMessages(targetHandle: string, cleared: ClearedQueueResult, silentIfEmpty: boolean): void {
		if (this.disposed) return;
		const allQueued = [...cleared.steering, ...cleared.followUp];
		if (allQueued.length === 0) {
			if (!silentIfEmpty) {
				this.statusFlash = "No queued messages to restore";
				this.tui.requestRender();
			}
			return;
		}
		if (!this.currentRuns().some((r) => r.handle === targetHandle)) return;

		const queuedText = allQueued.join("\n\n");
		const existing =
			this.selectedHandle === targetHandle
				? this.editor.getExpandedText()
				: (this.drafts.get(targetHandle) ?? "");
		const combined = [queuedText, existing].filter((t) => t.trim().length > 0).join("\n\n");
		this.drafts.set(targetHandle, combined);
		if (this.selectedHandle === targetHandle) {
			this.editor.setText(combined);
			this.statusFlash = `Restored ${allQueued.length} queued message(s) to editor`;
		}
		this.tui.requestRender();
	}

	private submitEditorText(raw: string, followUp: boolean): void {
		const text = raw.trim();
		if (!text) return;
		const run = this.selectedRun();
		if (!run) return;
		if (run.state === "starting") {
			this.statusFlash = `${run.displayName} is still starting...`;
			this.tui.requestRender();
			return;
		}
		this.editor.addToHistory(text);
		this.editor.setText("");
		this.drafts.delete(run.handle);
		this.followTail = true;
		this.statusFlash = run.state === "suspended" ? `Resuming ${run.displayName}...` : "";
		this.tui.requestRender();
		void run
			.prompt(text, { followUp, timeoutSeconds: this.defaultTimeoutSeconds })
			.then(({ verb }) => {
				if (this.disposed) return;
				this.statusFlash = `${verb} ${run.displayName}`;
				this.tui.requestRender();
			})
			.catch((error) => {
				if (this.disposed) return;
				this.statusFlash = `Error: ${error instanceof Error ? error.message : String(error)}`;
				this.tui.requestRender();
			});
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult {
		// Swallow all mouse events inside the overlay so wheel/click never leaks
		// through to scroll the parent transcript behind the overlay.
		if (event.type === "wheel" && typeof event.wheelDelta === "number" && event.wheelDelta !== 0) {
			this.scrollBy(event.wheelDelta);
			return { handled: true };
		}
		if (event.type === "click" && event.button === "left") {
			// Viewport rows start at local y = 3 (top border, tabs, divider).
			const rowIdx = event.y - 3;
			const target =
				rowIdx >= 0 && rowIdx < this.visibleMouseTargets.length ? this.visibleMouseTargets[rowIdx] : undefined;
			if (target?.component.handleMouse) {
				const result = target.component.handleMouse({
					...event,
					x: Math.max(0, event.x - 2),
					y: target.localY,
					width: this.lastInnerWidth,
					height: target.height,
				});
				if (result?.handled) {
					this.tui.requestRender();
				}
			}
		}
		return { handled: true };
	}

	private handleScrollInput(data: string): boolean {
		const pageStep = Math.max(3, this.lastViewportHeight - 2);
		const halfStep = Math.max(2, Math.floor(this.lastViewportHeight / 2));
		if (this.keybindings.matches(data, "tui.altScreen.pageUp") || matchesKey(data, Key.pageUp)) {
			this.scrollBy(-pageStep);
			return true;
		}
		if (this.keybindings.matches(data, "tui.altScreen.pageDown") || matchesKey(data, Key.pageDown)) {
			this.scrollBy(pageStep);
			return true;
		}
		if (this.keybindings.matches(data, "tui.altScreen.halfPageUp")) {
			this.scrollBy(-halfStep);
			return true;
		}
		if (this.keybindings.matches(data, "tui.altScreen.halfPageDown")) {
			this.scrollBy(halfStep);
			return true;
		}
		if (this.keybindings.matches(data, "tui.altScreen.lineUp")) {
			this.scrollBy(-1);
			return true;
		}
		if (this.keybindings.matches(data, "tui.altScreen.lineDown")) {
			this.scrollBy(1);
			return true;
		}
		if (this.keybindings.matches(data, "tui.altScreen.top")) {
			this.scrollToEdge("top");
			return true;
		}
		if (this.keybindings.matches(data, "tui.altScreen.bottom")) {
			this.scrollToEdge("bottom");
			return true;
		}
		return false;
	}

	handleInput(data: string): void {
		this.syncChildFocus();

		// 1. Pending stop confirmation takes priority.
		if (this.confirmStopHandle) {
			const handle = this.confirmStopHandle;
			this.confirmStopHandle = undefined;
			if (
				matchesKey(data, "y") ||
				matchesKey(data, "shift+y") ||
				this.keybindings.matches(data, "tui.select.confirm")
			) {
				this.drafts.delete(handle);
				this.statusFlash = `Stopping ${handle}...`;
				this.tui.requestRender();
				void this.registry
					.stop(this.sessionId, handle, "stopped by user")
					.then((record) => {
						if (this.disposed) return;
						if (this.currentRuns().length === 0) {
							this.done();
							return;
						}
						this.statusFlash = `Stopped ${record.displayName}`;
						this.tui.requestRender();
					})
					.catch((error) => {
						if (this.disposed) return;
						this.statusFlash = `Stop failed: ${error instanceof Error ? error.message : String(error)}`;
						this.tui.requestRender();
					});
			} else {
				this.statusFlash = "Stop cancelled";
				this.tui.requestRender();
			}
			return;
		}

		// 2. Always allow configured `close` key to dismiss the overlay without affecting the child.
		if (matchesAnyKey(data, this.consoleKeys.close)) {
			this.done();
			return;
		}

		// 3. Tab navigation (only when >1 run).
		if (this.currentRuns().length > 1) {
			if (matchesAnyKey(data, this.consoleKeys.prevTab)) {
				this.cycleTab(-1);
				return;
			}
			if (matchesAnyKey(data, this.consoleKeys.nextTab)) {
				this.cycleTab(1);
				return;
			}
		}

		const run = this.selectedRun();
		if (!run) {
			this.done();
			return;
		}

		// 4. Handle active extension_ui_request dialog BEFORE scrolling so select dialogs can page.
		const dialog = this.currentBlockingDialog();
		if (dialog) {
			if (this.keybindings.matches(data, "tui.select.cancel") || matchesKey(data, Key.escape)) {
				run.respondToUiRequest({ type: "extension_ui_response", id: dialog.id, cancelled: true });
				this.statusFlash = "Dismissed prompt";
				this.syncChildFocus();
				this.tui.requestRender();
				return;
			}
			if (dialog.method === "select") {
				const count = Math.max(1, dialog.options.length);
				if (this.keybindings.matches(data, "tui.select.up")) {
					this.dialogSelectIndex = (this.dialogSelectIndex - 1 + count) % count;
					this.tui.requestRender();
					return;
				}
				if (this.keybindings.matches(data, "tui.select.down")) {
					this.dialogSelectIndex = (this.dialogSelectIndex + 1) % count;
					this.tui.requestRender();
					return;
				}
				if (this.keybindings.matches(data, "tui.select.pageUp")) {
					this.dialogSelectIndex = Math.max(0, this.dialogSelectIndex - 5);
					this.tui.requestRender();
					return;
				}
				if (this.keybindings.matches(data, "tui.select.pageDown")) {
					this.dialogSelectIndex = Math.min(count - 1, this.dialogSelectIndex + 5);
					this.tui.requestRender();
					return;
				}
				if (this.keybindings.matches(data, "tui.select.confirm")) {
					const value = dialog.options[this.dialogSelectIndex];
					if (value !== undefined) {
						run.respondToUiRequest({ type: "extension_ui_response", id: dialog.id, value });
					}
					this.syncChildFocus();
					this.tui.requestRender();
					return;
				}
				return;
			}
			if (dialog.method === "confirm") {
				if (matchesKey(data, "y") || matchesKey(data, "shift+y")) {
					run.respondToUiRequest({ type: "extension_ui_response", id: dialog.id, confirmed: true });
					this.syncChildFocus();
					this.tui.requestRender();
					return;
				}
				if (matchesKey(data, "n") || matchesKey(data, "shift+n")) {
					run.respondToUiRequest({ type: "extension_ui_response", id: dialog.id, confirmed: false });
					this.syncChildFocus();
					this.tui.requestRender();
					return;
				}
				if (matchesKey(data, Key.left) || matchesKey(data, Key.right) || matchesKey(data, Key.tab)) {
					this.dialogConfirmYes = !this.dialogConfirmYes;
					this.tui.requestRender();
					return;
				}
				if (this.keybindings.matches(data, "tui.select.confirm")) {
					run.respondToUiRequest({
						type: "extension_ui_response",
						id: dialog.id,
						confirmed: this.dialogConfirmYes,
					});
					this.syncChildFocus();
					this.tui.requestRender();
					return;
				}
				return;
			}
			if (dialog.method === "input" || dialog.method === "editor") {
				if (this.keybindings.matches(data, "tui.select.confirm")) {
					run.respondToUiRequest({
						type: "extension_ui_response",
						id: dialog.id,
						value: this.dialogInput.getValue(),
					});
					this.syncChildFocus();
					this.tui.requestRender();
					return;
				}
				this.dialogInput.handleInput(data);
				this.tui.requestRender();
				return;
			}
		}

		// 5. Viewport scrolling (8 explicit tui.altScreen.* scroll bindings).
		if (this.handleScrollInput(data)) return;

		// 6. Display toggles matching Pi's native shortcuts.
		if (this.keybindings.matches(data, "app.tools.expand")) {
			this.expandTools = !this.expandTools;
			this.tui.requestRender();
			return;
		}
		if (this.keybindings.matches(data, "app.thinking.toggle")) {
			this.hideThinkingBlock = !this.hideThinkingBlock;
			this.tui.requestRender();
			return;
		}

		// 7. Configured `abort` key: aborts busy child (clearing queue first), or closes when idle if key is escape.
		const matchedAbortKey = matchesAnyKey(data, this.consoleKeys.abort);
		if (matchedAbortKey) {
			if (run.state === "busy") {
				const targetHandle = run.handle;
				this.statusFlash = `Aborting ${run.displayName}...`;
				this.tui.requestRender();
				void run.abort({ clearQueueFirst: true }).then((cleared) => {
					if (this.disposed) return;
					this.statusFlash = `Aborted ${run.displayName}`;
					this.restoreQueuedMessages(targetHandle, cleared, true);
					this.tui.requestRender();
				});
			} else if (matchedAbortKey === "escape") {
				this.done();
			}
			return;
		}

		// 8. Configured `stop` key (any state, inline confirmation).
		if (matchesAnyKey(data, this.consoleKeys.stop)) {
			this.confirmStopHandle = run.handle;
			this.tui.requestRender();
			return;
		}

		// 9. Pi-native `app.clear` (Ctrl+C): clear editor text without touching child or parent.
		if (this.keybindings.matches(data, "app.clear")) {
			if (this.editor.getText().length > 0) {
				this.editor.setText("");
				this.drafts.delete(run.handle);
				this.statusFlash = "";
				this.tui.requestRender();
			}
			return;
		}

		// 10. Pi-native `app.message.dequeue` (Alt+Up / Alt+Q on Win/WSL): pull child queue into editor.
		if (this.keybindings.matches(data, "app.message.dequeue")) {
			if (!run.rpc?.isAlive) {
				this.statusFlash = `${run.displayName} is not running`;
				this.tui.requestRender();
				return;
			}
			const targetHandle = run.handle;
			void run
				.clearQueue()
				.then((cleared) => this.restoreQueuedMessages(targetHandle, cleared, false))
				.catch((error) => {
					if (this.disposed) return;
					this.statusFlash = `Error: ${error instanceof Error ? error.message : String(error)}`;
					this.tui.requestRender();
				});
			return;
		}

		// 11. Pi-native `app.message.followUp`: queue follow-up while busy.
		if (this.keybindings.matches(data, "app.message.followUp")) {
			this.submitEditorText(this.editor.getExpandedText(), true);
			return;
		}

		this.editor.handleInput(data);
		this.tui.requestRender();
	}

	private getBuiltInToolDefinition(toolName: string, cwd: string): ToolDefinition<any, any, any> | undefined {
		let map = this.builtInToolDefsByCwd.get(cwd);
		if (!map) {
			map = new Map<string, ToolDefinition<any, any, any>>([
				["read", createReadToolDefinition(cwd)],
				["bash", createBashToolDefinition(cwd)],
				["edit", createEditToolDefinition(cwd)],
				["write", createWriteToolDefinition(cwd)],
				["grep", createGrepToolDefinition(cwd)],
				["find", createFindToolDefinition(cwd)],
				["ls", createLsToolDefinition(cwd)],
				["powershell", createPowerShellToolDefinition(cwd)],
			]);
			this.builtInToolDefsByCwd.set(cwd, map);
		}
		return map.get(toolName);
	}

	private getOrCreateUserComponent(item: Extract<TranscriptItem, { kind: "user" }>): UserMessageComponent {
		let comp = this.userComponentCache.get(item);
		if (!comp) {
			comp = new UserMessageComponent(item.text, this.markdownTheme, 1);
			this.userComponentCache.set(item, comp);
			this.cachedComponents.add(comp);
		}
		return comp;
	}

	private getOrCreateAssistantComponent(
		item: Extract<TranscriptItem, { kind: "assistant" }>,
		run: SubagentRun,
	): AssistantMessageComponent {
		let entry = this.assistantComponentCache.get(item);
		if (!entry) {
			const component = new AssistantMessageComponent(
				toAssistantMessage(item, run),
				this.hideThinkingBlock,
				this.markdownTheme,
				undefined,
				1,
			);
			entry = { revision: item.revision, hideThinking: this.hideThinkingBlock, component };
			this.assistantComponentCache.set(item, entry);
			this.cachedComponents.add(component);
			return component;
		}
		if (entry.hideThinking !== this.hideThinkingBlock) {
			entry.component.setHideThinkingBlock(this.hideThinkingBlock);
			entry.hideThinking = this.hideThinkingBlock;
		}
		if (entry.revision !== item.revision) {
			entry.component.updateContent(toAssistantMessage(item, run), item.streaming);
			entry.revision = item.revision;
		}
		return entry.component;
	}

	private getOrCreateToolComponent(
		item: Extract<TranscriptItem, { kind: "tool" }>,
		runCwd: string,
	): ToolExecutionComponent {
		let entry = this.toolComponentCache.get(item);
		if (!entry) {
			const toolDef = this.getBuiltInToolDefinition(item.toolName, runCwd);
			// Disable inline terminal images inside overlays so Kitty/iTerm2 sequences never bleed over borders.
			const component = new ToolExecutionComponent(
				item.toolName,
				item.toolCallId,
				item.args ?? {},
				{ showImages: false, outputPad: 1 },
				toolDef,
				this.tui,
				runCwd,
			);
			component.markExecutionStarted();
			component.setArgsComplete();
			entry = { revision: -1, expanded: !this.expandTools, component };
			this.toolComponentCache.set(item, entry);
			this.cachedComponents.add(component);
		}
		if (entry.revision !== item.revision) {
			if (item.status !== "running" || item.resultContent || item.output) {
				entry.component.updateResult(
					{
						content: item.resultContent ?? (item.output ? [{ type: "text", text: item.output }] : []),
						details: item.resultDetails,
						isError: item.status === "error",
						durationMs: item.durationMs,
					},
					item.status === "running",
				);
			}
			entry.revision = item.revision;
		}
		if (entry.expanded !== this.expandTools) {
			entry.component.setExpanded(this.expandTools);
			entry.expanded = this.expandTools;
		}
		return entry.component;
	}

	private renderTranscript(
		run: SubagentRun,
		innerWidth: number,
	): Array<{ line: string; mouseTarget?: ViewportMouseTarget }> {
		const rows: Array<{ line: string; mouseTarget?: ViewportMouseTarget }> = [];
		const pushComponent = (component: Component): void => {
			const lines = component.render(Math.max(12, innerWidth));
			for (let i = 0; i < lines.length; i++) {
				rows.push({
					line: lines[i]!,
					mouseTarget: { component, localY: i, height: lines.length },
				});
			}
		};
		const pushWrapped = (text: string, styleLine?: (line: string) => string): void => {
			for (const raw of text.split(/\r?\n/)) {
				if (raw.length === 0) rows.push({ line: "" });
				else {
					for (const wrapped of wrapTextWithAnsi(raw, Math.max(8, innerWidth))) {
						rows.push({ line: styleLine ? styleLine(wrapped) : wrapped });
					}
				}
			}
		};

		if (run.transcript.length === 0) {
			rows.push({ line: this.theme.fg("dim", "(No messages yet)") });
		}

		for (const item of run.transcript) {
			try {
				switch (item.kind) {
					case "user":
						if (rows.length > 0) rows.push({ line: "" });
						pushComponent(this.getOrCreateUserComponent(item));
						break;
					case "assistant":
						pushComponent(this.getOrCreateAssistantComponent(item, run));
						break;
					case "tool":
						pushComponent(this.getOrCreateToolComponent(item, run.cwd));
						break;
					case "notice": {
						const color = item.level === "error" ? "error" : item.level === "warning" ? "warning" : "muted";
						if (rows.length > 0) rows.push({ line: "" });
						pushWrapped(` [${item.level}] ${item.text}`, (l) => this.theme.fg(color, l));
						break;
					}
				}
			} catch {
				// Fallback if Pi's global theme singleton is not initialized (e.g. headless tests).
				if (rows.length > 0) rows.push({ line: "" });
				if (item.kind === "user") pushWrapped(item.text);
				else if (item.kind === "assistant") pushWrapped(item.text || item.errorMessage || "...");
				else if (item.kind === "tool") pushWrapped(`${item.toolName} ${item.argsSummary}`);
			}
		}

		if (run.error) {
			rows.push({ line: "" });
			pushWrapped(` Error: ${run.error}`, (l) => this.theme.fg("error", l));
		}

		// Bottom breathing room so the last line never sits flush against the divider.
		if (rows.length > 0) rows.push({ line: "" });

		return rows;
	}

	private buildFooter(run: SubagentRun, runCount: number): string {
		const segments: string[] = [];
		if (runCount > 1 && (this.consoleKeys.prevTab.length > 0 || this.consoleKeys.nextTab.length > 0)) {
			const prev = formatKeyList(this.consoleKeys.prevTab, 1);
			const next = formatKeyList(this.consoleKeys.nextTab, 1);
			segments.push(`${formatKeyPair(prev, next)} tabs`);
		}
		if (run.state === "busy") {
			segments.push("Enter steer");
			const fu = formatKeyList(this.keybindings.getKeys("app.message.followUp"), 1);
			if (fu) segments.push(`${fu} follow-up`);
			const abortKey = formatKeyList(this.consoleKeys.abort, 1);
			if (abortKey) segments.push(`${abortKey} abort`);
		} else {
			segments.push("PgUp/Dn scroll");
		}
		const stopKey = formatKeyList(this.consoleKeys.stop, 1);
		if (stopKey) segments.push(`${stopKey} stop`);
		const closeKey = formatKeyList(this.consoleKeys.close, 1);
		if (closeKey) segments.push(`${closeKey} close`);
		return this.theme.fg("dim", segments.join(" · "));
	}

	render(width: number): string[] {
		this.syncChildFocus();
		const boxWidth = Math.max(24, width);
		const innerWidth = Math.max(20, boxWidth - 4);
		this.lastInnerWidth = innerWidth;
		const maxRows = Math.max(12, Math.floor(this.tui.terminal.rows * 0.9));
		const border = (s: string) => this.theme.fg("accent", s);
		const mutedBorder = (s: string) => this.theme.fg("borderMuted", s);

		const runs = this.currentRuns();
		const selected = this.selectedRun();
		if (!selected) {
			queueMicrotask(() => {
				if (!this.disposed) this.done();
			});
			return [border("╭" + "─".repeat(Math.max(1, boxWidth - 2)) + "╮")];
		}

		const dialog = this.currentBlockingDialog();

		// 1. Tab bar (color-coded by run state to match bottom status widget)
		const tabParts = runs.map((run) => {
			const active = run.handle === selected.handle;
			const hasPending = run.pendingUiRequests.length > 0;
			const alert = hasPending ? "!" : "";
			const label = `${run.name ?? run.handle}:${run.state}${alert}`;
			const color =
				hasPending || run.state === "busy"
					? "warning"
					: run.state === "idle"
						? "success"
						: run.state === "error"
							? "error"
							: "muted";
			if (active) {
				return this.theme.fg(color, this.theme.bold(`[${label}]`));
			}
			return this.theme.fg(color, ` ${label} `);
		});
		const tabLine = tabParts.join(this.theme.fg("dim", " "));

		// 2. Child status bar placed below the editor (matching Pi's main FooterComponent layout)
		const activity = selected.activeToolName ?? selected.activeActivity;
		const leftParts: string[] = [this.theme.fg("dim", formatCwdShort(selected.cwd))];
		if (activity) leftParts.push(this.theme.fg("warning", `[${activity}]`));
		if (selected.lastUsage) {
			const u = selected.lastUsage;
			const stats = `↑${formatCompactTokens(u.input)} ↓${formatCompactTokens(u.output)}${u.costTotal > 0 ? ` $${u.costTotal.toFixed(3)}` : ""}`;
			leftParts.push(this.theme.fg("dim", stats));
		}
		if (selected.childStatuses.size > 0) {
			leftParts.push([...selected.childStatuses.values()].join(" "));
		}
		const leftStatus = leftParts.join(this.theme.fg("dim", " · "));
		const rightStatus =
			this.theme.fg("dim", `(${selected.provider}) `) +
			this.theme.fg("muted", selected.model) +
			(selected.thinking ? this.theme.fg("dim", ` · ${selected.thinking}`) : "");
		const statusLine = alignLeftRight(leftStatus, rightStatus, innerWidth);

		// 3. Bottom interactive area
		const bottomLines: string[] = [];
		const wrapDialogText = (text: string, maxLines: number, styleFn?: (s: string) => string): string[] => {
			const wrapped: string[] = [];
			for (const raw of text.split(/\r?\n/)) {
				if (raw.length === 0) wrapped.push("");
				else wrapped.push(...wrapTextWithAnsi(raw, Math.max(8, innerWidth)));
			}
			const limited = wrapped.length > maxLines ? [...wrapped.slice(0, maxLines - 1), "…"] : wrapped;
			return styleFn ? limited.map(styleFn) : limited;
		};

		if (this.confirmStopHandle) {
			const target = runs.find((r) => r.handle === this.confirmStopHandle);
			const targetLabel = target?.displayName ?? this.confirmStopHandle;
			const actionWord = target?.persistent ? "Stop and archive" : "Stop";
			bottomLines.push(
				this.theme.fg(
					"warning",
					`${actionWord} subagent ${targetLabel}? Press y/Enter to confirm, Esc/n to cancel.`,
				),
			);
		} else if (dialog) {
			const titleLines = wrapDialogText(
				`Extension UI request (${dialog.method}): ${dialog.title}`,
				6,
				(l) => this.theme.fg("warning", this.theme.bold(l)),
			);
			bottomLines.push(...titleLines);
			if (dialog.method === "select") {
				const maxVisible = 6;
				const start = Math.max(
					0,
					Math.min(this.dialogSelectIndex - Math.floor(maxVisible / 2), Math.max(0, dialog.options.length - maxVisible)),
				);
				const visibleOptions = dialog.options.slice(start, start + maxVisible);
				for (let i = 0; i < visibleOptions.length; i++) {
					const absIdx = start + i;
					const opt = visibleOptions[i]!;
					const prefix = absIdx === this.dialogSelectIndex ? this.theme.fg("accent", "> ") : "  ";
					bottomLines.push(prefix + (absIdx === this.dialogSelectIndex ? this.theme.fg("accent", opt) : opt));
				}
				const rangeInfo = dialog.options.length > maxVisible ? ` (${this.dialogSelectIndex + 1}/${dialog.options.length})` : "";
				bottomLines.push(this.theme.fg("dim", `Up/Down choose${rangeInfo} · Enter confirm · Esc cancel`));
			} else if (dialog.method === "confirm") {
				bottomLines.push(...wrapDialogText(dialog.message, 4));
				const yes = this.dialogConfirmYes ? this.theme.fg("accent", this.theme.bold("[Yes]")) : this.theme.fg("muted", " Yes ");
				const no = !this.dialogConfirmYes ? this.theme.fg("accent", this.theme.bold("[No]")) : this.theme.fg("muted", " No ");
				bottomLines.push(`${yes}   ${no}   ${this.theme.fg("dim", "(y/n, Enter, Esc)")}`);
			} else {
				for (const l of this.dialogInput.render(innerWidth).slice(0, 2)) bottomLines.push(l);
				bottomLines.push(this.theme.fg("dim", "Enter submit · Esc cancel"));
			}
		} else {
			if (this.statusFlash) {
				bottomLines.push(this.theme.fg("dim", this.statusFlash));
			}
			const editorRendered = this.editor.render(innerWidth);
			const maxEditorLines = Math.max(3, Math.min(6, maxRows - 10));
			const slicedEditor =
				editorRendered.length > maxEditorLines
					? editorRendered.slice(editorRendered.length - maxEditorLines)
					: editorRendered;
			bottomLines.push(...slicedEditor);
		}

		// 4. Footer
		const footer = this.buildFooter(selected, runs.length);

		// Fixed chrome: top(1) + tabs(1) + div(1) + div(1) + status(1) + footer(1) + bottom(1) = 7
		const fixedChrome = 7;
		const viewportHeight = Math.max(3, maxRows - fixedChrome - bottomLines.length);
		this.lastViewportHeight = viewportHeight;

		const bodyRows = this.renderTranscript(selected, innerWidth);
		this.lastTotalViewportLines = bodyRows.length;

		const maxScroll = Math.max(0, bodyRows.length - viewportHeight);
		if (this.followTail) this.scrollOffset = maxScroll;
		else this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, maxScroll));

		const visibleRows = bodyRows.slice(this.scrollOffset, this.scrollOffset + viewportHeight);
		this.visibleMouseTargets = visibleRows.map((r) => r.mouseTarget);
		const visibleBody = visibleRows.map((r) => r.line);
		while (visibleBody.length < viewportHeight) {
			visibleBody.push("");
			this.visibleMouseTargets.push(undefined);
		}

		const horiz = "─".repeat(Math.max(1, boxWidth - 2));
		const lines: string[] = [
			border(`╭${horiz}╮`),
			frameRow(tabLine, innerWidth, border),
			mutedBorder(`├${horiz}┤`),
			...visibleBody.map((l) => frameRow(l, innerWidth, border)),
			mutedBorder(`├${horiz}┤`),
			...bottomLines.map((l) => frameRow(l, innerWidth, border)),
			frameRow(statusLine, innerWidth, border),
			frameRow(footer, innerWidth, border),
			border(`╰${horiz}╯`),
		];

		return lines.slice(0, maxRows);
	}
}

function readHideThinkingSetting(cwd: string): boolean {
	try {
		return SettingsManager.create(cwd, getAgentDir()).getHideThinkingBlock();
	} catch {
		return true;
	}
}

export async function openSubagentConsole(options: OpenConsoleOptions): Promise<void> {
	let overlayHandle: OverlayHandle | undefined;
	let component: SubagentConsoleComponent | undefined;
	let closed = false;

	const finishCleanup = (): void => {
		if (closed) return;
		closed = true;
		options.onClosed?.();
	};

	const initialToolsExpanded = options.ctx.ui.getToolsExpanded();
	const initialHideThinkingBlock = readHideThinkingSetting(options.parentCwd);

	try {
		await options.ctx.ui.custom<void>(
			(tui, theme, keybindings, done) => {
				component = new SubagentConsoleComponent({
					tui,
					theme,
					keybindings,
					consoleKeys: options.keybindings,
					defaultTimeoutSeconds: options.defaultTimeoutSeconds,
					registry: options.registry,
					sessionId: options.sessionId,
					parentCwd: options.parentCwd,
					initialHandle: options.initialHandle,
					initialToolsExpanded,
					initialHideThinkingBlock,
					done: () => done(undefined),
					onDispose: finishCleanup,
					onNotice: options.onNotice,
				});

				options.onOpened?.({
					refresh: () => component?.refresh(),
					focus: () => overlayHandle?.focus(),
					isShowingRun: (handle) => component?.isShowingRun(handle) ?? false,
					flashNotice: (message) => component?.flashNotice(message),
				});

				return component;
			},
			{
				overlay: true,
				overlayOptions: {
					width: "92%",
					maxHeight: "90%",
					anchor: "center",
				},
				onHandle: (handle) => {
					overlayHandle = handle;
					handle.focus();
				},
			},
		);
	} finally {
		finishCleanup();
	}
}
