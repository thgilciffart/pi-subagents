import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager, type Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type Focusable,
	isViewportTUI,
	stripTerminalSequences,
	type TUI,
	type TuiMouseEvent,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { renderLayoutFrame } from "@earendil-works/pi-tui/dist/layout.js";
import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { loadSidebarWidth, saveSidebarWidth } from "../src/config.ts";
import { SubagentCoordinator } from "../src/coordinator.ts";
import {
	canMountLeftSidebar,
	type LeftSplitGeometry,
	LeftSplitRoot,
	SIDEBAR_DOCK_SYMBOL,
	type SidebarDockPeer,
	type SidebarDockRegistry,
	SubagentsSidebar,
	SubagentsSidebarController,
} from "../src/sidebar.ts";
import { SubagentStore } from "../src/storage.ts";
import {
	type OwnerContext,
	parseParentSessionId,
	parseSubagentId,
	type SubagentRecord,
} from "../src/types.ts";
import {
	buildNativeMarkdownTheme,
	renderPiSessionMessages,
	SpinnerTicker,
	SubagentViewerComponent,
	SubagentWidgetComponent,
} from "../src/ui.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
	}
});

const plainTheme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	italic: (text: string) => text,
	underline: (text: string) => text,
	strikethrough: (text: string) => text,
} as unknown as Theme;

describe("SubagentViewerComponent and SubagentWidgetComponent", () => {
	it("includes main at row 0, keeps selection stable when rows insert above, and respects narrow widths", () => {
		const dir = makeTempDir("pi-ui-test-");
		const parentId = parseParentSessionId("ui-sess");
		const store = new SubagentStore({
			parentSessionFile: join(dir, "parent.jsonl"),
			parentSessionId: parentId,
		});
		const rootOwner: Extract<OwnerContext, { kind: "root" }> = {
			kind: "root",
			depth: 0,
			cwd: dir,
			blockingWait: false,
			deliverWake: () => {},
		};
		const coordinator = new SubagentCoordinator({
			store,
			config: { maxConcurrency: 8, maxDepth: 2 },
			getRootContext: () => undefined,
			registerNestedTools: () => {},
		});
		coordinator.setRootOwner(rootOwner);

		const idA = parseSubagentId("sa-1");
		const idB = parseSubagentId("sa-2");
		const idA1 = parseSubagentId("sa-3");

		const makeRec = (
			id: ReturnType<typeof parseSubagentId>,
			createdAt: number,
			parent?: ReturnType<typeof parseSubagentId>,
		): SubagentRecord => ({
			id,
			parentId: parent,
			parentSessionId: parentId,
			depth: parent ? 2 : 1,
			task: `Task for ${id} with a very long description that must truncate`,
			cwd: dir,
			sessionFile: store.sessionFileFor(id),
			status: "completed",
			summary: "done",
			finishedAt: createdAt + 1,
			createdAt,
			updatedAt: createdAt + 1,
			notified: true,
		});

		store.put(makeRec(idA, 1));
		store.put(makeRec(idB, 2));

		const requestRender = mock(() => {});
		const done = mock(() => {});
		const viewer = new SubagentViewerComponent({
			coordinator,
			rootOwner,
			theme: plainTheme,
			getMainSummary: () => ({ name: "Main work", model: "deepseek/deepseek-flash", thinking: "max", idle: true }),
			getViewportRows: () => 30,
			requestRender,
			done,
		});

		for (const width of [20, 24, 39]) {
			const lines = viewer.render(width);
			for (const line of lines) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		}

		let lines = viewer.render(100);
		expect(lines.some((l) => l.includes("→ ● main"))).toBe(true);

		viewer.handleInput("j");
		viewer.handleInput("j");
		lines = viewer.render(100);
		expect(lines.some((l) => l.includes("→ ✓ sa-2"))).toBe(true);

		store.put(makeRec(idA1, 3, idA));
		lines = viewer.render(100);
		expect(lines.some((l) => l.includes("→ ✓ sa-2"))).toBe(true);

		viewer.handleInput("q");
		expect(done).toHaveBeenCalledTimes(1);
	});

	it("renders subagent transcripts like a native Pi session with user bubbles, thinking, markdown, and paired tool boxes", () => {
		const dir = makeTempDir("pi-ui-session-");
		const parentId = parseParentSessionId("ui-sess-2");
		const store = new SubagentStore({
			parentSessionFile: join(dir, "parent.jsonl"),
			parentSessionId: parentId,
		});
		const id = parseSubagentId("sa-1");
		const file = store.sessionFileFor(id);
		const sm = SessionManager.open(file, store.rootDir, dir);
		sm.appendMessage({ role: "user", content: "Inspect index.ts", timestamp: 1 });
		sm.appendMessage({
			role: "assistant",
			api: "openai-completions",
			provider: "mock",
			model: "fast",
			content: [
				{ type: "thinking", thinking: "Let me read the entrypoint first." },
				{ type: "toolCall", id: "tc_1", name: "read", arguments: { path: "index.ts" } },
			],
			stopReason: "toolUse",
			usage: {
				input: 10,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 15,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: 2,
		});
		sm.appendMessage({
			role: "toolResult",
			toolCallId: "tc_1",
			toolName: "read",
			content: [{ type: "text", text: "export default createSubagentsExtension();" }],
			isError: false,
			timestamp: 3,
		});
		sm.appendMessage({
			role: "assistant",
			api: "openai-completions",
			provider: "mock",
			model: "fast",
			content: [{ type: "text", text: "Found **createSubagentsExtension** in `index.ts`." }],
			stopReason: "stop",
			usage: {
				input: 10,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 15,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: 4,
		});

		const messages: readonly AgentMessage[] = sm.buildSessionContext().messages;
		const lines = renderPiSessionMessages({
			messages,
			theme: plainTheme,
			markdownTheme: buildNativeMarkdownTheme(plainTheme),
			width: 80,
			expandTools: false,
			showThinking: true,
		});
		const joined = lines.join("\n");
		expect(joined).toContain("Inspect index.ts");
		expect(joined).toContain("Let me read the entrypoint first.");
		expect(joined).toContain("read index.ts");
		expect(joined).toContain("export default createSubagentsExtension()");
		expect(joined).toContain("createSubagentsExtension");
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(80);
		}
	});

	it("renders active subagents in the Claude Code-style live widget and clears when idle", () => {
		const dir = makeTempDir("pi-ui-widget-");
		const parentId = parseParentSessionId("ui-widget");
		const store = new SubagentStore({
			parentSessionFile: join(dir, "parent.jsonl"),
			parentSessionId: parentId,
		});
		const coordinator = new SubagentCoordinator({
			store,
			config: { maxConcurrency: 8, maxDepth: 2 },
			getRootContext: () => undefined,
			registerNestedTools: () => {},
		});

		const id1 = parseSubagentId("sa-1");
		store.put({
			id: id1,
			parentSessionId: parentId,
			depth: 1,
			agent: "explorer",
			model: "deepseek/deepseek-flash:max",
			task: "Search repository files",
			cwd: dir,
			sessionFile: store.sessionFileFor(id1),
			status: "running",
			startedAt: Date.now() - 5000,
			createdAt: Date.now() - 5000,
			updatedAt: Date.now(),
			lastActivity: "read src/index.ts",
			notified: false,
		});

		const widget = new SubagentWidgetComponent({
			coordinator,
			theme: plainTheme,
			requestRender: () => {},
		});
		const lines = widget.render(90);
		const joined = lines.join("\n");
		expect(joined).toContain("Subagents (1 running · Shift+Left to inspect)");
		expect(joined).toContain("sa-1");
		expect(joined).toContain("read src/index.ts");
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(90);
		}
		widget.dispose();
	});
});

function createSidebarFixture(prefix: string) {
	const dir = makeTempDir(prefix);
	const parentId = parseParentSessionId(`${prefix}-sess`);
	const store = new SubagentStore({
		parentSessionFile: join(dir, "parent.jsonl"),
		parentSessionId: parentId,
	});
	const rootOwner: Extract<OwnerContext, { kind: "root" }> = {
		kind: "root",
		depth: 0,
		cwd: dir,
		blockingWait: false,
		deliverWake: () => {},
	};
	const coordinator = new SubagentCoordinator({
		store,
		agentDir: dir,
		config: { maxConcurrency: 8, maxDepth: 2 },
		getRootContext: () => undefined,
		registerNestedTools: () => {},
	});
	coordinator.setRootOwner(rootOwner);
	return { dir, parentId, store, rootOwner, coordinator };
}

function makeCompletedRecord(
	fixture: ReturnType<typeof createSidebarFixture>,
	rawId: string,
	createdAt: number,
	overrides?: Partial<Extract<SubagentRecord, { status: "completed" }>>,
): Extract<SubagentRecord, { status: "completed" }> {
	const id = parseSubagentId(rawId);
	return {
		id,
		parentSessionId: fixture.parentId,
		depth: 1,
		task: `Task for ${rawId}`,
		cwd: fixture.dir,
		sessionFile: fixture.store.sessionFileFor(id),
		status: "completed",
		summary: "done",
		startedAt: createdAt,
		finishedAt: createdAt + 4000,
		createdAt,
		updatedAt: createdAt + 4000,
		notified: true,
		...overrides,
	};
}

function makeRunningRecord(
	fixture: ReturnType<typeof createSidebarFixture>,
	rawId: string,
	createdAt: number,
	overrides?: Partial<Extract<SubagentRecord, { status: "running" }>>,
): Extract<SubagentRecord, { status: "running" }>{
	const id = parseSubagentId(rawId);
	return {
		id,
		parentSessionId: fixture.parentId,
		depth: 1,
		task: `Task for ${rawId}`,
		cwd: fixture.dir,
		sessionFile: fixture.store.sessionFileFor(id),
		status: "running",
		startedAt: createdAt,
		createdAt,
		updatedAt: createdAt,
		lastActivity: "running tests",
		notified: false,
		...overrides,
	};
}

function writeRichTranscript(
	fixture: ReturnType<typeof createSidebarFixture>,
	id: ReturnType<typeof parseSubagentId>,
	userText: string,
	assistantText: string,
): void {
	const sm = SessionManager.open(fixture.store.sessionFileFor(id), fixture.store.rootDir, fixture.dir);
	sm.appendMessage({ role: "user", content: userText, timestamp: 1 });
	sm.appendMessage({
		role: "assistant",
		api: "openai-completions",
		provider: "mock",
		model: "fast",
		content: [
			{ type: "thinking", thinking: `Thinking about ${userText}` },
			{ type: "toolCall", id: `tc_${id}`, name: "read", arguments: { path: "src/sidebar.ts" } },
		],
		stopReason: "toolUse",
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: 2,
	});
	sm.appendMessage({
		role: "toolResult",
		toolCallId: `tc_${id}`,
		toolName: "read",
		content: [{ type: "text", text: "export class SubagentsSidebar {}" }],
		isError: false,
		timestamp: 3,
	});
	sm.appendMessage({
		role: "assistant",
		api: "openai-completions",
		provider: "mock",
		model: "fast",
		content: [{ type: "text", text: assistantText }],
		stopReason: "stop",
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: 4,
	});
}

function makeMouseEvent(overrides: Partial<TuiMouseEvent> & Pick<TuiMouseEvent, "type">): TuiMouseEvent {
	const x = overrides.x ?? 0;
	const y = overrides.y ?? 0;
	return {
		button: "left",
		x,
		y,
		screenX: overrides.screenX ?? x,
		screenY: overrides.screenY ?? y,
		width: 48,
		height: 20,
		shift: false,
		alt: false,
		ctrl: false,
		...overrides,
	};
}

function makeSidebar(fixture: ReturnType<typeof createSidebarFixture>, rows = 20) {
	const requestRender = mock(() => {});
	const blurToMain = mock(() => {});
	const closePane = mock(() => {});
	const resizeBy = mock((_step: number) => {});
	const dragTo = mock((_screenX: number) => {});
	const dragEnd = mock(() => {});
	const sidebar = new SubagentsSidebar({
		coordinator: fixture.coordinator,
		rootOwner: fixture.rootOwner,
		theme: plainTheme,
		rows: () => rows,
		getMainSummary: () => ({ name: "Main chat", model: "mock/fast", thinking: "high", idle: true }),
		requestRender,
		blurToMain,
		closePane,
		resizeBy,
		dragTo,
		dragEnd,
	});
	sidebar.focused = true;
	return { sidebar, requestRender, blurToMain, closePane, resizeBy, dragTo, dragEnd };
}

function makeMockViewportTui(base: Component, initialFocus: Component | null, columns = 100, rows = 24) {
	let layoutRoot: Component | undefined = base;
	let focused: Component | null = initialFocus;
	if (focused && "focused" in focused && typeof focused.focused === "boolean") {
		(focused as Focusable).focused = true;
	}
	const requestRender = mock(() => {});
	const originalResolveFakeCursors = (lines: string[]) => lines;
	const viewport = {
		[Symbol.for("@earendil-works/pi-tui/viewport")]: true,
		terminal: { columns, rows },
		get layoutRoot() {
			return layoutRoot;
		},
		setLayoutRoot(component: Component | undefined) {
			layoutRoot = component;
		},
		getFocusedComponent() {
			return focused;
		},
		setFocus(component: Component | null) {
			if (focused && "focused" in focused && typeof focused.focused === "boolean") {
				(focused as Focusable).focused = false;
			}
			focused = component;
			if (focused && "focused" in focused && typeof focused.focused === "boolean") {
				(focused as Focusable).focused = true;
			}
		},
		requestRender,
		resolveFakeCursors: originalResolveFakeCursors,
	};
	return {
		tui: viewport as unknown as TUI & {
			[SIDEBAR_DOCK_SYMBOL]?: SidebarDockRegistry;
			layoutRoot: Component | undefined;
			setLayoutRoot: (component: Component) => void;
			resolveFakeCursors: (lines: string[]) => string[];
		},
		originalResolveFakeCursors,
		requestRender,
		getLayoutRoot: () => layoutRoot,
		getFocused: () => focused,
	};
}

function waitFor(condition: () => boolean, timeoutMs = 400): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	return new Promise((resolve, reject) => {
		const check = () => {
			if (condition()) {
				resolve();
				return;
			}
			if (Date.now() >= deadline) {
				reject(new Error("Timed out waiting for condition"));
				return;
			}
			setTimeout(check, 10);
		};
		check();
	});
}

describe("SubagentsSidebar and SubagentsSidebarController", () => {
	it("renders list view with right-edge border, top controls, main row first, and right-aligned status labels", () => {
		const fixture = createSidebarFixture("pi-sidebar-list-");
		const now = Date.now();
		const running = makeRunningRecord(fixture, "sa-1", now - 9000, { agent: "explorer" });
		const done = makeCompletedRecord(fixture, "sa-2", now - 5000, { agent: "reviewer" });
		fixture.store.put(running);
		fixture.store.put(done);

		const { sidebar } = makeSidebar(fixture, 20);
		const width = 48;
		const lines = sidebar.render(width);

		expect(lines.length).toBe(20);
		for (const line of lines) {
			expect(line.endsWith("│")).toBe(true);
			expect(visibleWidth(line)).toBe(width);
		}
		expect(lines[0]).toContain("+");
		expect(lines[0]).toContain("‹");

		const joined = lines.join("\n");
		expect(joined).toContain("Open in sidebar");
		expect(joined).toContain("Subagents  2");

		const mainIndex = lines.findIndex((l) => l.includes("main · Main chat"));
		const headerIndex = lines.findIndex((l) => l.includes("Subagents  2"));
		const runningIndex = lines.findIndex((l) => l.includes("sa-1 (explorer)"));
		const doneIndex = lines.findIndex((l) => l.includes("sa-2 (reviewer)"));

		expect(mainIndex).toBeGreaterThan(0);
		expect(mainIndex).toBeLessThan(headerIndex);
		expect(headerIndex).toBeLessThan(runningIndex);
		expect(runningIndex).toBeLessThan(doneIndex);

		expect(lines[runningIndex]).toMatch(/Running · \d+s │$/);
		expect(lines[doneIndex]).toMatch(/Done · \d+s │$/);

		sidebar.dispose();
	});

	it("keeps visibleWidth within narrow and standard widths in both list and tab views", () => {
		const fixture = createSidebarFixture("pi-sidebar-widths-");
		const rec = makeCompletedRecord(fixture, "sa-long-name", Date.now() - 6000, { agent: "researcher" });
		fixture.store.put(rec);
		writeRichTranscript(fixture, rec.id, "Check narrow terminal wrapping", "All lines **must** fit cleanly.");

		const { sidebar } = makeSidebar(fixture, 16);
		const widths = [1, 4, 12, 24, 36, 48];

		for (const focused of [true, false]) {
			sidebar.focused = focused;
			for (const width of widths) {
				const listLines = sidebar.render(width);
				for (const line of listLines) {
					expect(visibleWidth(line)).toBeLessThanOrEqual(width);
				}
			}
		}

		sidebar.focused = true;
		sidebar.openSubagentTab(rec.id);
		for (const focused of [true, false]) {
			sidebar.focused = focused;
			for (const width of widths) {
				const tabLines = sidebar.render(width);
				for (const line of tabLines) {
					expect(visibleWidth(line)).toBeLessThanOrEqual(width);
				}
			}
		}

		sidebar.dispose();
	});

	it("scrolls list view with 20 subagents on a 16-row terminal and opens clicked scrolled row", () => {
		const fixture = createSidebarFixture("pi-sidebar-scroll-");
		const baseTime = Date.now() - 30000;
		for (let i = 1; i <= 20; i += 1) {
			const id = `sa-${String(i).padStart(2, "0")}`;
			fixture.store.put(makeCompletedRecord(fixture, id, baseTime + i * 100));
		}

		const { sidebar } = makeSidebar(fixture, 16);
		let lines = sidebar.render(44);
		expect(lines.some((l) => l.includes("main · Main chat"))).toBe(true);
		expect(lines.some((l) => l.includes("sa-20"))).toBe(false);

		for (let i = 0; i < 20; i += 1) {
			sidebar.handleInput("\x1b[B");
		}
		lines = sidebar.render(44);
		expect(lines.some((l) => l.includes("› ✓ sa-20"))).toBe(true);
		expect(lines.some((l) => l.includes("main · Main chat"))).toBe(false);

		const targetY = lines.findIndex((l) => l.includes("sa-15"));
		expect(targetY).toBeGreaterThanOrEqual(0);
		const result = sidebar.handleMouse(makeMouseEvent({ type: "click", x: 5, y: targetY, width: 44, height: 16 }));
		expect(result?.handled).toBe(true);
		expect(sidebar.isShowingList).toBe(false);

		const tabLines = sidebar.render(44);
		expect(tabLines[0]).toContain("sa-15");
		expect(tabLines.join("\n")).toContain("✓ sa-15");

		sidebar.dispose();
	});

	it("opens tabs via Enter and click, renders native Pi messages, switches with alt+[/alt+], and closes with ctrl+w and × click", () => {
		const fixture = createSidebarFixture("pi-sidebar-tabs-");
		const recA = makeCompletedRecord(fixture, "sa-1", 1000, { agent: "alpha" });
		const recB = makeCompletedRecord(fixture, "sa-2", 2000, { agent: "beta" });
		fixture.store.put(recA);
		fixture.store.put(recB);
		writeRichTranscript(fixture, recA.id, "Inspect sidebar.ts", "Found **SubagentsSidebar** class.");
		writeRichTranscript(fixture, recB.id, "Inspect ui.ts", "Found **renderPiSessionMessages** helper.");

		const { sidebar } = makeSidebar(fixture, 24);
		const width = 54;
		sidebar.render(width);

		sidebar.handleInput("\x1b[B");
		sidebar.handleInput("\r");
		expect(sidebar.isShowingList).toBe(false);

		let lines = sidebar.render(width);
		expect(lines[0]).toContain("alpha:sa-1");
		expect(lines[0]).toContain("×");
		const tabAText = lines.join("\n");
		expect(tabAText).toContain("Inspect sidebar.ts");
		expect(tabAText).toContain("Thinking about Inspect sidebar.ts");
		expect(tabAText).toContain("read src/sidebar.ts");
		expect(tabAText).toContain("export class SubagentsSidebar {}");
		expect(tabAText).toContain("SubagentsSidebar");

		sidebar.handleInput("\x1b[1;2D");
		expect(sidebar.isShowingList).toBe(true);
		lines = sidebar.render(width);
		const secondRowY = lines.findIndex((l) => l.includes("sa-2 (beta)"));
		expect(secondRowY).toBeGreaterThanOrEqual(0);
		sidebar.handleMouse(makeMouseEvent({ type: "click", x: 5, y: secondRowY, width, height: 24 }));
		expect(sidebar.isShowingList).toBe(false);

		lines = sidebar.render(width);
		expect(lines[0]).toContain("alpha:sa-1");
		expect(lines[0]).toContain("beta:sa-2");
		expect(lines.join("\n")).toContain("Inspect ui.ts");

		sidebar.handleInput("\x1b[");
		lines = sidebar.render(width);
		expect(lines.join("\n")).toContain("Inspect sidebar.ts");

		sidebar.handleInput("\x1b]");
		lines = sidebar.render(width);
		expect(lines.join("\n")).toContain("Inspect ui.ts");

		sidebar.handleInput("\x17");
		lines = sidebar.render(width);
		expect(sidebar.isShowingList).toBe(false);
		expect(lines[0]).toContain("alpha:sa-1");
		expect(lines[0]).not.toContain("beta:sa-2");

		const closeX = lines[0].indexOf("×");
		expect(closeX).toBeGreaterThan(0);
		sidebar.handleMouse(makeMouseEvent({ type: "click", x: closeX, y: 0, width, height: 24 }));
		expect(sidebar.isShowingList).toBe(true);

		sidebar.dispose();
	});

	it("handles steering composer input, submission via Enter, and cancellation via Esc", async () => {
		const fixture = createSidebarFixture("pi-sidebar-composer-");
		const rec = makeCompletedRecord(fixture, "sa-1", 1000);
		fixture.store.put(rec);
		const messageSpy = spyOn(fixture.coordinator, "message").mockResolvedValue({
			record: rec,
			action: "continued",
		});

		const { sidebar } = makeSidebar(fixture, 18);
		sidebar.openSubagentTab(rec.id);

		sidebar.handleInput("m");
		let lines = sidebar.render(48);
		expect(lines.join("\n")).toContain("> █");
		expect(lines.join("\n")).toContain("enter send");
		expect(lines.join("\n")).toContain("esc cancel");

		for (const ch of "focus on tests") {
			sidebar.handleInput(ch);
		}
		lines = sidebar.render(48);
		expect(lines.join("\n")).toContain("> focus on tests█");

		sidebar.handleInput("\r");
		await Promise.resolve();
		expect(messageSpy).toHaveBeenCalledTimes(1);
		expect(messageSpy).toHaveBeenCalledWith({
			owner: fixture.rootOwner,
			id: rec.id,
			text: "focus on tests",
		});
		lines = sidebar.render(48);
		expect(lines.join("\n")).not.toContain("> focus on tests█");

		sidebar.handleInput("m");
		for (const ch of "discard me") {
			sidebar.handleInput(ch);
		}
		sidebar.handleInput("\x1b");
		lines = sidebar.render(48);
		expect(lines.join("\n")).not.toContain("discard me");
		expect(messageSpy).toHaveBeenCalledTimes(1);

		sidebar.handleInput("m");
		sidebar.handleInput(" ");
		sidebar.handleInput("\r");
		expect(messageSpy).toHaveBeenCalledTimes(1);

		sidebar.dispose();
	});

	it("blurs to main on Tab, Shift+Right, or selecting main, dims when unfocused, and forwards right-pane mouse events", () => {
		const fixture = createSidebarFixture("pi-sidebar-focus-");
		fixture.store.put(makeCompletedRecord(fixture, "sa-1", 1000));
		const { sidebar, blurToMain } = makeSidebar(fixture, 16);

		sidebar.render(40);
		sidebar.handleInput("\t");
		expect(blurToMain).toHaveBeenCalledTimes(1);

		sidebar.handleInput("\x1b[1;2C");
		expect(blurToMain).toHaveBeenCalledTimes(2);

		sidebar.handleInput("\r");
		expect(blurToMain).toHaveBeenCalledTimes(3);

		sidebar.focused = true;
		const focusedLines = sidebar.render(40);
		expect(focusedLines.every((l) => !l.includes("\x1b[2m"))).toBe(true);

		sidebar.focused = false;
		const blurredLines = sidebar.render(40);
		expect(blurredLines.every((l) => l.startsWith("\x1b[2m") && l.endsWith("\x1b[22m"))).toBe(true);

		const onRightPress = mock(() => {});
		let rightMoveResult = true;
		const onRightMove = mock(() => rightMoveResult);
		const onLayout = mock(() => {});
		const base: Component = { render: () => [], invalidate: () => {} };
		const geometry: LeftSplitGeometry = { columns: 100, sidebar: 36, base: 64, pane: 36 };
		const root = new LeftSplitRoot({
			sidebar,
			base,
			geometry: () => geometry,
			onRightMove,
			onRightPress,
			onLayout,
		});

		const leftPress = root.handleMouse(makeMouseEvent({ type: "press", screenX: 10, x: 10, width: 100, height: 20 }));
		expect(leftPress).toBeUndefined();
		expect(onRightPress).not.toHaveBeenCalled();

		const rightPress = root.handleMouse(makeMouseEvent({ type: "press", screenX: 36, x: 36, width: 100, height: 20 }));
		expect(rightPress).toBeUndefined();
		expect(onRightPress).toHaveBeenCalledTimes(1);

		const rightMoveHandled = root.handleMouse(
			makeMouseEvent({ type: "move", screenX: 40, x: 40, width: 100, height: 20 }),
		);
		expect(onRightMove).toHaveBeenCalledTimes(1);
		expect(rightMoveHandled?.handled).toBe(true);
		expect(rightMoveHandled?.render).toBe(true);

		rightMoveResult = false;
		const rightMoveIgnored = root.handleMouse(
			makeMouseEvent({ type: "move", screenX: 42, x: 42, width: 100, height: 20 }),
		);
		expect(onRightMove).toHaveBeenCalledTimes(2);
		expect(rightMoveIgnored).toBeUndefined();

		sidebar.dispose();
	});

	it("manages LeftSplitRoot lifecycle, coexistence with existing layoutRoot, right-pane dimming, and cleanup on dispose", async () => {
		const fixture = createSidebarFixture("pi-sidebar-controller-");
		const existingFocusable: Component & Focusable = {
			focused: true,
			render: () => ["editor"],
			handleInput: () => {},
			invalidate: () => {},
		};
		const piQolRoot: Component & { children: Component[] } = {
			children: [existingFocusable],
			render: () => ["pi-qol"],
			invalidate: () => {},
		};
		const { tui, originalResolveFakeCursors, getLayoutRoot, getFocused } = makeMockViewportTui(
			piQolRoot,
			existingFocusable,
			100,
			24,
		);
		expect(isViewportTUI(tui)).toBe(true);
		expect(canMountLeftSidebar(tui)).toBe(true);

		const openStates: boolean[] = [];
		const controller = new SubagentsSidebarController({
			tui,
			theme: plainTheme,
			coordinator: fixture.coordinator,
			rootOwner: fixture.rootOwner,
			getContext: () => undefined,
			getSessionName: () => "Main session",
			onOpenStateChange: (open) => openStates.push(open),
		});

		expect(controller.isOpen).toBe(false);
		expect(tui.resolveFakeCursors).not.toBe(originalResolveFakeCursors);

		expect(controller.open()).toBe(true);
		expect(controller.isOpen).toBe(true);
		expect(openStates).toEqual([true]);
		expect(tui.layoutRoot).toBeInstanceOf(LeftSplitRoot);
		const focused = getFocused();
		expect(focused).toBeInstanceOf(SubagentsSidebar);
		if (!(focused instanceof SubagentsSidebar) || !(tui.layoutRoot instanceof LeftSplitRoot)) {
			throw new Error("Expected LeftSplitRoot with focused SubagentsSidebar");
		}
		const sidebar = focused;
		expect(sidebar.focused).toBe(true);

		const splitRoot = tui.layoutRoot;
		const layoutGetter = Reflect.get(splitRoot, Symbol.for("@earendil-works/pi-tui/layout-node")) as () => {
			type: string;
			entries: Array<{ component: Component; basis: number }>;
		};
		const layoutNode = layoutGetter.call(splitRoot);
		expect(layoutNode.type).toBe("hstack");
		expect(layoutNode.entries[0]?.component).toBe(sidebar);
		expect(layoutNode.entries[1]?.component).toBe(piQolRoot);

		const splitX = layoutNode.entries[0].basis;
		const frameLine = `${"L".repeat(splitX)}${"R".repeat(100 - splitX)}`;
		const dimmed = tui.resolveFakeCursors([frameLine])[0];
		expect(dimmed).toContain(`${"L".repeat(splitX)}\x1b[0m\x1b[2m${"R".repeat(100 - splitX)}\x1b[22m`);

		tui.setFocus(existingFocusable);
		expect(sidebar.focused).toBe(false);
		expect(tui.resolveFakeCursors([frameLine])[0]).toBe(frameLine);

		expect(controller.toggle()).toBe(true);
		expect(sidebar.focused).toBe(true);

		const rec = makeCompletedRecord(fixture, "sa-1", 1000);
		fixture.store.put(rec);
		sidebar.openSubagentTab(rec.id);
		expect(sidebar.isShowingList).toBe(false);
		expect(controller.toggle()).toBe(true);
		expect(sidebar.isShowingList).toBe(true);

		expect(controller.toggle()).toBe(true);
		await waitFor(() => !controller.isOpen);
		expect(getLayoutRoot()).toBe(piQolRoot);
		expect(getFocused()).toBe(existingFocusable);
		expect(openStates).toEqual([true, false]);

		expect(controller.toggle()).toBe(true);
		expect(controller.isOpen).toBe(true);
		controller.close();
		await waitFor(() => !controller.isOpen);
		expect(getLayoutRoot()).toBe(piQolRoot);
		expect(getFocused()).toBe(existingFocusable);
		expect(openStates).toEqual([true, false, true, false]);

		controller.dispose();
		expect(tui.resolveFakeCursors).toBe(originalResolveFakeCursors);
	});

	it("handles Kitty CSI-u keys, bracketed paste, grapheme backspace, and Alt+A inside the focused sidebar", async () => {
		const fixture = createSidebarFixture("pi-sidebar-kitty-");
		const rec = makeCompletedRecord(fixture, "sa-1", 1000, { agent: "alpha" });
		fixture.store.put(rec);
		const messageSpy = spyOn(fixture.coordinator, "message").mockResolvedValue({
			record: rec,
			action: "continued",
		});

		const { sidebar, closePane } = makeSidebar(fixture, 18);
		sidebar.render(48);

		sidebar.handleInput("\x1b[97u");
		sidebar.handleInput("\x1b[108u");
		let lines = sidebar.render(48);
		expect(lines.join("\n")).toContain("> al█");

		sidebar.handleInput("\x1b");
		sidebar.handleInput("\x1b[106u");
		sidebar.handleInput("\x1b[109u");
		sidebar.handleInput("\x1b[200~hello 🚀\x1b[201~");
		sidebar.handleInput("\x7f");
		sidebar.handleInput("\r");
		await Promise.resolve();
		expect(messageSpy).toHaveBeenCalledWith({
			owner: fixture.rootOwner,
			id: rec.id,
			text: "hello",
		});

		sidebar.handleInput("\x1ba");
		expect(sidebar.isShowingList).toBe(true);
		sidebar.handleInput("\x1ba");
		expect(closePane).toHaveBeenCalledTimes(1);

		sidebar.dispose();
	});

	it("survives reopen during close animation, does not dim overlays, and preserves downstream resolveFakeCursors wrappers", async () => {
		const fixture = createSidebarFixture("pi-sidebar-coexist-");
		const existingFocusable: Component & Focusable = {
			focused: true,
			render: () => ["editor"],
			handleInput: () => {},
			invalidate: () => {},
		};
		const piQolRoot: Component & { children: Component[] } = {
			children: [existingFocusable],
			render: () => ["pi-qol"],
			invalidate: () => {},
		};
		const { tui } = makeMockViewportTui(piQolRoot, existingFocusable, 100, 24);
		const controller = new SubagentsSidebarController({
			tui,
			theme: plainTheme,
			coordinator: fixture.coordinator,
			rootOwner: fixture.rootOwner,
			getContext: () => undefined,
			getSessionName: () => "Main",
		});

		expect(controller.open()).toBe(true);
		const splitRoot = tui.layoutRoot;
		if (!(splitRoot instanceof LeftSplitRoot)) throw new Error("Expected LeftSplitRoot");
		const layoutGetter = Reflect.get(splitRoot, Symbol.for("@earendil-works/pi-tui/layout-node")) as () => {
			entries: Array<{ basis: number }>;
		};
		const splitX = layoutGetter.call(splitRoot).entries[0].basis;
		const mainFrameLine = `${"L".repeat(splitX)}${"R".repeat(100 - splitX)}`;
		expect(tui.resolveFakeCursors([mainFrameLine])[0]).toContain("\x1b[2m");

		const overlayLine = "Overlay dialog content";
		expect(tui.resolveFakeCursors([overlayLine])[0]).toBe(overlayLine);

		controller.close();
		expect(controller.open()).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 160));
		expect(controller.isOpen).toBe(true);

		const downstreamWrapper = mock((lines: string[]) => lines);
		const prior = tui.resolveFakeCursors;
		tui.resolveFakeCursors = (lines: string[]) => downstreamWrapper(prior(lines));

		controller.dispose();
		expect(tui.resolveFakeCursors([overlayLine])[0]).toBe(overlayLine);
		expect(downstreamWrapper).toHaveBeenCalledTimes(1);
	});
});

function makeDockFixture() {
	const fixture = createSidebarFixture("pi-sidebar-dock-");
	const chat = {
		focused: true,
		handleInput() {},
		render: mock((width: number) => ["C".repeat(width)]),
		invalidate() {},
	};
	const viewport = makeMockViewportTui(chat, chat);
	const { tui } = viewport;
	const dock: SidebarDockRegistry = {};
	tui[SIDEBAR_DOCK_SYMBOL] = dock;
	const controller = () => new SubagentsSidebarController({
		tui,
		theme: plainTheme,
		coordinator: fixture.coordinator,
		rootOwner: fixture.rootOwner,
		getContext: () => undefined,
		getSessionName: () => "Main",
	});
	const render = () => {
		const frame = renderLayoutFrame(tui.layoutRoot!, tui.terminal.columns, tui.terminal.rows, tui.requestRender);
		tui.resolveFakeCursors(frame.lines);
		return frame;
	};
	const sidebar = () => {
		const component = dock.left?.sidebarComponent();
		if (!(component instanceof SubagentsSidebar)) throw new Error("Expected an open sidebar");
		return component;
	};
	return { ...fixture, ...viewport, dock, chat, controller, render, sidebar };
}

describe("Agent sidebar layout and cadence", () => {
	it("slides a fixed transcript past the left edge and reflows chat only at the endpoints", async () => {
		const fixture = makeDockFixture();
		const { chat, dock, render } = fixture;
		const rec = makeCompletedRecord(fixture, "sa-1", 1000);
		fixture.store.put(rec);
		writeRichTranscript(fixture, rec.id, "Read the report", "A **wide** line with 表格 and more text.");
		const controller = fixture.controller();
		let clock = 0;
		const time = spyOn(performance, "now").mockImplementation(() => clock);
		try {
			controller.open();
			const sidebar = fixture.sidebar();
			sidebar.openSubagentTab(rec.id);
			const full = sidebar.render(36).map(stripTerminalSequences);
			const checkSlide = () => {
				const frame = render();
				const width = dock.left!.visibleCols();
				const lines = frame.renderCache.get(sidebar)!.get(width)!;
				expect(lines.every((line) => visibleWidth(line) === width && stripTerminalSequences(line).endsWith("│"))).toBe(true);
				expect(stripTerminalSequences(lines[0])).toBe(full[0].slice(-width));
				expect(dock.left!.reservedCols()).toBe(36);
				expect(chat.render).toHaveBeenLastCalledWith(100);
			};
			checkSlide();
			clock = 30;
			await waitFor(() => dock.left!.visibleCols() > 2);
			expect(dock.left!.visibleCols()).toBeLessThan(36);
			checkSlide();
			clock = 120;
			await waitFor(() => dock.left!.baseWidth?.() === 64);
			render();
			expect(chat.render).toHaveBeenLastCalledWith(64);

			controller.close();
			clock = 320;
			await new Promise((resolve) => setTimeout(resolve, 30));
			expect(dock.left!.visibleCols()).toBe(36);
			checkSlide();
			await new Promise((resolve) => setTimeout(resolve, 30));
			clock = 360;
			await waitFor(() => dock.left!.visibleCols() < 36);
			checkSlide();
			clock = 450;
			await waitFor(() => !controller.isOpen);
			expect(new Set(chat.render.mock.calls.map(([width]) => width))).toEqual(new Set([100, 64]));
		} finally {
			time.mockRestore();
			controller.dispose();
		}
	});

	it("resizes fast chats live, defers costly reflows until rest or release, and restores width on restart", async () => {
		const { dir, dock, controller, sidebar, render } = makeDockFixture();
		const config = join(dir, "subagents.json");
		writeFileSync(config, JSON.stringify({ maxDepth: 3, extra: "kept" }));
		const first = controller();
		first.open();
		const panel = sidebar();
		const mouse = (type: TuiMouseEvent["type"], x: number) => panel.handleMouse(makeMouseEvent({ type, x }));
		render();
		mouse("press", 1);
		mouse("drag", 44);
		expect(dock.left!.visibleCols()).toBe(45);
		expect(dock.left!.baseWidth?.()).toBe(55);
		const time = spyOn(performance, "now").mockReturnValueOnce(100).mockReturnValue(125);
		try {
			render();
		} finally {
			time.mockRestore();
		}
		mouse("drag", 51);
		expect(dock.left!.visibleCols()).toBe(52);
		expect(dock.left!.baseWidth?.()).toBe(55);
		await waitFor(() => dock.left!.baseWidth?.() === 48);
		mouse("drag", 57);
		expect(dock.left!.baseWidth?.()).toBe(48);
		expect(loadSidebarWidth(dir)).toBeUndefined();
		mouse("release", 57);
		expect(dock.left!.baseWidth?.()).toBe(42);
		expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({ maxDepth: 3, extra: "kept", sidebarWidth: 0.58 });
		first.dispose();

		const next = controller();
		next.open();
		expect(dock.left!.reservedCols()).toBe(58);
		sidebar().handleInput("+");
		expect(loadSidebarWidth(dir)).toBe(0.62);
		sidebar().handleInput("-");
		expect(loadSidebarWidth(dir)).toBe(0.58);
		next.dispose();
		saveSidebarWidth(0.3336, dir);
		expect(loadSidebarWidth(dir)).toBe(0.334);
		saveSidebarWidth(1, dir);
		expect(loadSidebarWidth(dir)).toBe(0.72);
		saveSidebarWidth(0, dir);
		saveSidebarWidth(NaN, dir);
		expect(loadSidebarWidth(dir)).toBe(0.2);
		writeFileSync(config, "invalid");
		saveSidebarWidth(0.5, dir);
		expect(readFileSync(config, "utf8")).toBe("invalid");
	});

	for (const rightFirst of [true, false]) {
		it(`shares width, focus, hover, and dimming when the ${rightFirst ? "right" : "left"} pane opens first`, async () => {
			const { tui, dock, getFocused, chat, controller, sidebar, render } = makeDockFixture();
			const left = controller();
			const rightPane = { focused: false, handleInput() {}, render: (width: number) => ["R".repeat(width)], invalidate() {} };
			let rightCols = 30;
			const outer = {
				children: [chat as Component, rightPane],
				render: () => [],
				invalidate() {},
				[Symbol.for("@earendil-works/pi-tui/layout-node")]() {
					return {
						type: "hstack", gap: 0, align: "stretch",
						entries: [
							{ component: this.children[0], basis: 100 - rightCols },
							{ component: rightPane, basis: rightCols },
						],
					};
				},
			};
			const right: SidebarDockPeer = {
				side: "right",
				visibleCols: () => rightCols,
				reservedCols: () => rightCols,
				baseWidth: () => 100 - rightCols,
				isFocused: () => rightPane.focused,
				isOpen: () => true,
				sidebarComponent: () => rightPane,
				splitRoot: () => outer,
				getBase: () => outer.children[0],
				setBase: mock((base) => { outer.children[0] = base; }),
				onPeerChange: mock(() => {}),
				clearHover: mock(() => true),
			};
			if (!rightFirst) left.open();
			outer.children[0] = tui.layoutRoot!;
			tui.setLayoutRoot(outer);
			dock.right = right;
			dock.left?.onPeerChange();
			tui.setFocus(rightPane);
			left.open();
			expect(Symbol.keyFor(SIDEBAR_DOCK_SYMBOL)).toBe("pi-plugins:sidebar-dock:v1");
			expect(tui.layoutRoot).toBe(outer);
			const split = outer.children[0];
			if (!(split instanceof LeftSplitRoot)) throw new Error("Expected nested left split");
			if (rightFirst) expect(right.setBase).toHaveBeenCalledWith(split);
			expect(dock.left!.splitRoot()).toBe(split);
			const panel = sidebar();
			render();
			expect(chat.render.mock.calls.every(([width]) => width === 70)).toBe(true);
			await waitFor(() => dock.left!.baseWidth?.() === 34);
			render();
			expect(chat.render).toHaveBeenLastCalledWith(34);
			panel.handleMouse(makeMouseEvent({ type: "move", x: 5 }));
			expect(right.clearHover).toHaveBeenCalled();
			split.handleMouse(makeMouseEvent({ type: "press", x: 70 }));
			expect(getFocused()).toBe(panel);
			split.handleMouse(makeMouseEvent({ type: "press", x: 69 }));
			expect(getFocused()).toBe(chat);
			left.open();
			panel.handleMouse(makeMouseEvent({ type: "press", x: 35 }));
			panel.handleMouse(makeMouseEvent({ type: "drag", x: 90 }));
			panel.handleMouse(makeMouseEvent({ type: "release", x: 90 }));
			expect(dock.left!.visibleCols()).toBe(50);
			expect(dock.left!.baseWidth?.()).toBe(20);
			rightCols = 45;
			dock.left!.onPeerChange();
			expect(dock.left!.visibleCols()).toBe(35);
			expect(dock.left!.baseWidth?.()).toBe(20);
			const row = "L".repeat(35) + "C".repeat(20) + "R".repeat(45);
			renderLayoutFrame(outer, 100, 24, tui.requestRender);
			const dimmed = tui.resolveFakeCursors([row])[0];
			expect(dimmed).toContain("L".repeat(35) + "\x1b[0m\x1b[2m" + "C".repeat(20) + "\x1b[22m");
			expect(dimmed.endsWith("R".repeat(45))).toBe(true);
			expect(visibleWidth(dimmed)).toBe(100);
			if (rightFirst) {
				tui.setFocus(rightPane);
				left.dispose();
				expect(getFocused()).toBe(rightPane);
				expect(tui.layoutRoot).toBe(outer);
				expect(right.getBase?.()).toBe(chat);
				expect(dock.right).toBe(right);
				expect(right.onPeerChange).toHaveBeenCalled();
			} else {
				dock.right = undefined;
				tui.setLayoutRoot(split);
				dock.left!.onPeerChange();
				expect(dock.left!.visibleCols()).toBe(50);
				expect(dock.left!.baseWidth?.()).toBe(50);
				left.dispose();
				expect(tui.layoutRoot).toBe(chat);
			}
			expect(dock.left).toBeUndefined();
		});
	}

	it("changes the ticker interval with the visible tab and stops it on a finished transcript", () => {
		const fixture = createSidebarFixture("pi-sidebar-timer-");
		const running = makeRunningRecord(fixture, "sa-1", 1000);
		const done = makeCompletedRecord(fixture, "sa-2", 1000);
		const waiting = { ...makeRunningRecord(fixture, "sa-3", 1000), status: "waiting" as const };
		fixture.store.put(waiting);
		fixture.store.put(done);
		const sync = spyOn(SpinnerTicker.prototype, "sync");
		const { sidebar } = makeSidebar(fixture);
		try {
			expect(sync).toHaveBeenLastCalledWith(true, 1000);
			fixture.store.put(running);
			sidebar.openSubagentTab(running.id);
			expect(sync).toHaveBeenLastCalledWith(true, 120);
			sidebar.openSubagentTab(done.id);
			expect(sync.mock.calls.at(-1)?.[0]).toBe(false);
			sidebar.openSubagentTab(waiting.id);
			expect(sync).toHaveBeenLastCalledWith(true, 1000);
			sidebar.closeTab();
			expect(sync.mock.calls.at(-1)?.[0]).toBe(false);
			sidebar.showList();
			expect(sync).toHaveBeenLastCalledWith(true, 120);
		} finally {
			sidebar.dispose();
			sync.mockRestore();
		}
	});
});
