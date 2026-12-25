import type { ExtensionContext, Theme, ThemeBg } from "@earendil-works/pi-coding-agent";
import {
	type Color,
	colorToRgb,
	type Component,
	type Focusable,
	HStack,
	indexedColor,
	isViewportTUI,
	type MarkdownTheme,
	matchesKey,
	sliceByColumn,
	stripTerminalSequences,
	truncateToWidth,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	type ViewportTUI,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { SubagentCoordinator } from "./coordinator.ts";
import { truncateInline } from "./storage.ts";
import { isTerminalStatus, type OwnerContext, type SubagentId, type SubagentRecord } from "./types.ts";
import {
	activeActivityFor,
	buildNativeMarkdownTheme,
	decodeShortcutKey,
	decodeTextInput,
	deleteLastGrapheme,
	formatElapsed,
	formatTokens,
	MAIN_SENTINEL,
	type MainSessionSummary,
	PiSessionRenderCache,
	recordEndTime,
	sortTreeOrder,
	SPINNER_FRAMES,
	SpinnerTicker,
	statusColor,
	statusGlyph,
} from "./ui.ts";

const LAYOUT_NODE_SYMBOL = Symbol.for("@earendil-works/pi-tui/layout-node");
const SGR = /\x1b\[([0-9;]*)m/g;
const LAVENDER_RGB: readonly [number, number, number] = [175, 135, 215];
const LAVENDER_BG = `\x1b[48;2;${LAVENDER_RGB.join(";")}m`;
const DARK_INK = "\x1b[38;2;15;20;32m";
const CLOSE_HOVER_BRIGHTNESS = 0.85;
const DEFAULT_WIDTH_RATIO = 0.36;
const MIN_WIDTH_RATIO = 0.22;
const MAX_WIDTH_RATIO = 0.72;
const WIDTH_STEP = 0.04;
const CONTROLS_WIDTH = 7;
const MIN_PILL_WIDTH = 12;
const MAX_PILL_WIDTH = 24;
const ANIM_DURATION_MS = 110;
const ANIM_STEP_MS = 16;
const SLOW_FRAME_MS = 40;

type SwitcherTarget = typeof MAIN_SENTINEL | SubagentId;
type Viewport = ViewportTUI & {
	layoutRoot?: Component;
	getFocusedComponent?(): Component | null;
	resolveFakeCursors?: (lines: string[]) => string[];
};

export interface LeftSplitGeometry {
	columns: number;
	sidebar: number;
	base: number;
	pane: number;
}

type BarAction =
	| { kind: "tab"; index: number }
	| { kind: "close"; index: number }
	| { kind: "list" }
	| { kind: "collapse" };

interface BarRegion {
	from: number;
	to: number;
	action: BarAction;
}

type HoverTarget =
	| "border"
	| "collapse"
	| "list"
	| { kind: "tab"; index: number }
	| { kind: "close"; index: number }
	| { kind: "row"; target: SwitcherTarget };

interface OpenSubagentTab {
	id: SubagentId;
	scrollOffset: number;
	lastMaxScrollOffset: number;
	followBottom: boolean;
	expandTools: boolean;
	showThinking: boolean;
	composing: boolean;
	draft: string;
	renderCache: PiSessionRenderCache;
}

function sameHover(a: HoverTarget | undefined, b: HoverTarget | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || typeof a === "string" || typeof b === "string" || a.kind !== b.kind) return false;
	return a.kind === "row" && b.kind === "row" ? a.target === b.target : a.kind !== "row" && b.kind !== "row" && a.index === b.index;
}

function dimSgr(_match: string, params: string): string {
	if (!params) return "\x1b[0;2m";
	const parts = params.split(";");
	const out: string[] = [];
	for (let i = 0; i < parts.length; i += 1) {
		const p = parts[i];
		if (p === "38" || p === "48") {
			const count = parts[i + 1] === "5" ? 3 : parts[i + 1] === "2" ? 5 : 1;
			out.push(...parts.slice(i, i + count));
			i += count - 1;
		} else if (p === "" || p === "0") {
			out.push("0", "2");
		} else {
			out.push(p === "1" || p === "22" ? "2" : p);
		}
	}
	return `\x1b[${out.join(";")}m`;
}

function dimLine(line: string): string {
	return !line || line.startsWith("\x1b_G") || line.startsWith("\x1b]1337;") ? line : `\x1b[2m${line.replace(SGR, dimSgr)}\x1b[22m`;
}

function dimRightPane(line: string, splitX: number, totalWidth: number): string {
	if (splitX <= 0 || splitX >= totalWidth || !line || line.startsWith("\x1b_G") || line.startsWith("\x1b]1337;")) return line;
	const left = sliceByColumn(line, 0, splitX, true);
	const right = sliceByColumn(line, splitX, Math.max(0, totalWidth - splitX), true);
	return `${left}${" ".repeat(Math.max(0, splitX - visibleWidth(left)))}\x1b[0m${dimLine(right)}`;
}

function wrapAnsi(start: string, text: string, end: string, restoreOnFg: boolean): string {
	const patched = text.replace(SGR, (match, params: string) => {
		if (!params) return `${match}${start}`;
		const parts = params.split(";");
		for (let i = 0; i < parts.length; i += 1) {
			const p = parts[i];
			if (p === "38" || p === "48") {
				i += parts[i + 1] === "5" ? 2 : parts[i + 1] === "2" ? 4 : 0;
				continue;
			}
			if (p === "" || p === "0" || p === "49" || (restoreOnFg && p === "39")) return `${match}${start}`;
		}
		return match;
	});
	return `${start}${patched}${end}`;
}

function paintBg(theme: Theme, bg: ThemeBg, text: string): string {
	const start = theme.getBgAnsi?.(bg);
	return start ? wrapAnsi(start, text, "\x1b[49m", false) : theme.bg(bg, text);
}

function scaleBgAnsi(r: number, g: number, b: number, factor: number): string {
	const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v * factor)));
	return `\x1b[48;2;${clamp(r)};${clamp(g)};${clamp(b)}m`;
}

function isColor(value: unknown): value is Color {
	if (!value || typeof value !== "object") return false;
	const kind: unknown = Reflect.get(value, "kind");
	if (kind === "indexed") return typeof Reflect.get(value, "index") === "number";
	if (kind === "rgb") {
		return (
			typeof Reflect.get(value, "r") === "number" &&
			typeof Reflect.get(value, "g") === "number" &&
			typeof Reflect.get(value, "b") === "number"
		);
	}
	if (kind === "oklch") {
		return (
			typeof Reflect.get(value, "l") === "number" &&
			typeof Reflect.get(value, "c") === "number" &&
			typeof Reflect.get(value, "h") === "number"
		);
	}
	return false;
}

function bgRgb(theme: Theme, bg: ThemeBg): readonly [number, number, number] | undefined {
	const ansi = theme.getBgAnsi?.(bg);
	const tc = ansi?.match(/\x1b\[48;2;(\d+);(\d+);(\d+)m/);
	if (tc) return [Number(tc[1]), Number(tc[2]), Number(tc[3])];
	const colorsObj: unknown = Reflect.get(theme, "colors");
	if (colorsObj && typeof colorsObj === "object") {
		const color: unknown = Reflect.get(colorsObj, bg);
		if (isColor(color)) {
			const rgb = colorToRgb(color);
			return [rgb.r, rgb.g, rgb.b];
		}
	}
	const idx = ansi?.match(/\x1b\[48;5;(\d+)m/);
	if (idx) {
		const { r, g, b } = colorToRgb(indexedColor(Number(idx[1])));
		return [r, g, b];
	}
	return undefined;
}

function paintActivePill(theme: Theme, text: string): string {
	return typeof theme.getFgAnsi !== "function"
		? paintBg(theme, "selectedBg", theme.fg("text", text))
		: wrapAnsi(LAVENDER_BG + DARK_INK, text, "\x1b[39;49m", true);
}

function paintCloseHover(theme: Theme, text: string, active: boolean): string {
	if (active) {
		return typeof theme.getFgAnsi !== "function"
			? paintBg(theme, "selectedBg", theme.bold(theme.fg("text", text)))
			: `${scaleBgAnsi(...LAVENDER_RGB, CLOSE_HOVER_BRIGHTNESS)}\x1b[1m${DARK_INK}${text}\x1b[22;39;49m`;
	}
	const fg = theme.bold(theme.fg("text", text));
	const rgb = bgRgb(theme, "userMessageBg");
	return rgb ? wrapAnsi(scaleBgAnsi(...rgb, CLOSE_HOVER_BRIGHTNESS), fg, "\x1b[49m", false) : paintBg(theme, "userMessageBg", fg);
}

function formatHints(theme: Theme, items: readonly (readonly [string, string])[]): string {
	const sep = theme.fg("dim", " · ");
	return items.map(([key, label]) => `${theme.bold(theme.fg("text", key))} ${theme.fg("dim", label)}`).join(sep);
}

function isComponent(value: unknown): value is Component {
	return typeof value === "object" && value !== null && "render" in value && typeof value.render === "function";
}

function getViewport(tui: TUI): Viewport | undefined {
	return isViewportTUI(tui) ? tui : undefined;
}

function getLayoutRoot(tui: TUI): Component | undefined {
	const root = getViewport(tui)?.layoutRoot;
	return isComponent(root) ? root : undefined;
}

function layoutChildren(root: Component): Component[] {
	const getter: unknown = Reflect.get(root, LAYOUT_NODE_SYMBOL);
	if (typeof getter === "function") {
		const node: unknown = getter.call(root);
		if (node && typeof node === "object") {
			const comp: unknown = Reflect.get(node, "component");
			if (Reflect.get(node, "type") === "scroll" && isComponent(comp)) return [comp];
			const entries: unknown = Reflect.get(node, "entries");
			if (Array.isArray(entries)) {
				const out: Component[] = [];
				for (const entry of entries) {
					const c: unknown = entry && typeof entry === "object" ? Reflect.get(entry, "component") : undefined;
					if (isComponent(c)) out.push(c);
				}
				return out;
			}
			return [];
		}
	}
	const children: unknown = Reflect.get(root, "children");
	return Array.isArray(children) ? children.filter(isComponent) : [];
}

function findFocusable(root: Component): Component | null {
	const children = layoutChildren(root);
	for (let i = children.length - 1; i >= 0; i -= 1) {
		const found = findFocusable(children[i]);
		if (found) return found;
	}
	return "focused" in root && typeof root.focused === "boolean" && typeof root.handleInput === "function" ? root : null;
}

function containsComponent(root: Component, target: Component): boolean {
	if (root === target) return true;
	return layoutChildren(root).some((child) => containsComponent(child, target));
}

function replaceComponentInAncestors(root: Component, target: Component, replacement: Component): boolean {
	for (const key of ["base", "left", "right"] as const) {
		const field: unknown = Reflect.get(root, key);
		if (field === target) {
			Reflect.set(root, key, replacement);
			return true;
		}
		if (isComponent(field) && replaceComponentInAncestors(field, target, replacement)) return true;
	}
	const children: unknown = Reflect.get(root, "children");
	if (Array.isArray(children)) {
		for (let i = 0; i < children.length; i += 1) {
			if (children[i] === target) {
				children[i] = replacement;
				return true;
			}
			if (isComponent(children[i]) && replaceComponentInAncestors(children[i], target, replacement)) return true;
		}
	}
	return false;
}

function widthBounds(columns: number): { min: number; max: number } {
	const min = Math.max(12, Math.min(Math.max(20, Math.ceil(columns * MIN_WIDTH_RATIO)), Math.floor(columns / 2)));
	return { min, max: Math.max(min, Math.min(columns - 12, Math.floor(columns * MAX_WIDTH_RATIO))) };
}

function statusRightLabel(rec: SubagentRecord, now: number): string {
	switch (rec.status) {
		case "running":
			return `Running · ${formatElapsed(rec.startedAt, now)}`;
		case "waiting":
			return `Waiting · ${formatElapsed(rec.startedAt, now)}`;
		case "queued":
			return "Queued";
		case "completed":
			return `Done · ${formatElapsed(rec.startedAt ?? rec.createdAt, rec.finishedAt)}`;
		case "failed":
			return "Failed";
		case "cancelled":
			return "Cancelled";
		case "interrupted":
			return "Interrupted";
		default: {
			const _exhaustive: never = rec;
			return _exhaustive;
		}
	}
}

function clampWidthRatio(value: number): number {
	return Math.max(MIN_WIDTH_RATIO, Math.min(MAX_WIDTH_RATIO, value));
}

export class LeftSplitRoot extends HStack {
	private readonly sidebar: SubagentsSidebar;
	private readonly base: Component;
	private readonly geometry: () => LeftSplitGeometry;
	private readonly onRightMove: () => boolean;
	private readonly onRightPress: () => void;
	private readonly onLayout: () => void;

	constructor(options: {
		sidebar: SubagentsSidebar;
		base: Component;
		geometry: () => LeftSplitGeometry;
		onRightMove: () => boolean;
		onRightPress: () => void;
		onLayout: () => void;
	}) {
		super([
			{ component: options.sidebar, grow: 0, shrink: 0, minSize: 0 },
			{ component: options.base, grow: 0, shrink: 0, minSize: 0 },
		]);
		this.sidebar = options.sidebar;
		this.base = options.base;
		this.geometry = options.geometry;
		this.onRightMove = options.onRightMove;
		this.onRightPress = options.onRightPress;
		this.onLayout = options.onLayout;
	}

	[LAYOUT_NODE_SYMBOL](): { type: "hstack"; entries: object[]; gap: number; align: "stretch" } {
		this.onLayout();
		const { sidebar, base } = this.geometry();
		return {
			type: "hstack",
			entries: [
				{ component: this.sidebar, basis: sidebar, grow: 0, shrink: 0, minSize: 0 },
				{ component: this.base, basis: base, grow: 0, shrink: 0, minSize: 0 },
			],
			gap: 0,
			align: "stretch",
		};
	}

	override handleMouse(event: TuiMouseEvent): ReturnType<HStack["handleMouse"]> {
		if (event.screenX < this.geometry().sidebar) return undefined;
		if (event.type === "move" && this.onRightMove()) {
			return {
				handled: true,
				render: true,
				target: { component: this, originX: 0, originY: 0, width: event.width, height: event.height },
			};
		}
		if (event.type === "press" && event.button === "left") this.onRightPress();
		return undefined;
	}
}

export interface SubagentsSidebarOptions {
	coordinator: SubagentCoordinator;
	rootOwner: Extract<OwnerContext, { kind: "root" }>;
	theme: Theme;
	rows: () => number;
	getMainSummary: () => MainSessionSummary;
	requestRender: () => void;
	blurToMain: () => void;
	closePane: () => void;
	resizeBy: (step: number) => void;
	dragTo: (screenX: number) => void;
	dragEnd: () => void;
}

export class SubagentsSidebar implements Component, Focusable {
	private tabs: OpenSubagentTab[] = [];
	private activeTabIndex = -1;
	private showingList = true;
	private selectedTarget: SwitcherTarget = MAIN_SENTINEL;
	private filterQuery = "";
	private hasFocus = false;
	private regions: BarRegion[] = [];
	private listRowTargets: Array<SwitcherTarget | undefined> = [];
	private listBodyTop = 2;
	private listScrollTop = 0;
	private bodyTopY = 2;
	private lastRenderedWidth = 40;
	private hover: HoverTarget | undefined;
	private draggingBorder = false;
	private readonly ticker: SpinnerTicker;
	private notice: string | undefined;
	private disposed = false;
	private unsubscribe: (() => void) | undefined;
	private cachedFiltered: { listVersion: number; query: string; records: SubagentRecord[] } | undefined;
	private cachedTabBar: { key: string; line: string; regions: BarRegion[] } | undefined;
	private cachedHintRow: { key: string; line: string } | undefined;
	private readonly markdownTheme: MarkdownTheme;
	private readonly options: SubagentsSidebarOptions;

	constructor(options: SubagentsSidebarOptions) {
		this.options = options;
		this.markdownTheme = buildNativeMarkdownTheme(options.theme);
		this.ticker = new SpinnerTicker(() => this.options.requestRender());
		this.unsubscribe = this.options.coordinator.subscribe(() => {
			this.syncTimer();
			if (!this.disposed) this.options.requestRender();
		});
		this.syncTimer();
	}

	get focused(): boolean {
		return this.hasFocus;
	}

	set focused(value: boolean) {
		this.hasFocus = value;
		if (!value) this.draggingBorder = false;
	}

	get capturesViewportInput(): boolean {
		return this.hasFocus;
	}

	get isShowingList(): boolean {
		return this.showingList;
	}

	private get activeTab(): OpenSubagentTab | undefined {
		return this.showingList ? undefined : this.tabs[this.activeTabIndex];
	}

	private syncTimer(): void {
		const { running, waiting, queued } = this.options.coordinator.getActiveCounts();
		this.ticker.sync(running + waiting + queued > 0);
	}

	dispose(): void {
		this.disposed = true;
		this.ticker.dispose();
		this.unsubscribe?.();
		this.unsubscribe = undefined;
	}

	invalidate(): void {
		this.cachedFiltered = undefined;
		this.cachedTabBar = undefined;
		this.cachedHintRow = undefined;
		for (const tab of this.tabs) tab.renderCache.clear();
	}

	clearHover(): boolean {
		const had = this.hover !== undefined || this.draggingBorder;
		this.hover = undefined;
		this.draggingBorder = false;
		return had;
	}

	showList(): void {
		this.showingList = true;
		this.notice = undefined;
		this.options.requestRender();
	}

	openSubagentTab(id: SubagentId, startComposing = false): void {
		const existing = this.tabs.findIndex((t) => t.id === id);
		if (existing >= 0) {
			this.activeTabIndex = existing;
			if (startComposing) this.tabs[existing].composing = true;
		} else {
			this.tabs.push({
				id,
				scrollOffset: Number.MAX_SAFE_INTEGER,
				lastMaxScrollOffset: 0,
				followBottom: true,
				expandTools: false,
				showThinking: true,
				composing: startComposing,
				draft: "",
				renderCache: new PiSessionRenderCache(),
			});
			this.activeTabIndex = this.tabs.length - 1;
		}
		this.showingList = false;
		this.selectedTarget = id;
		this.notice = undefined;
		this.options.requestRender();
	}

	closeTab(index = this.activeTabIndex): void {
		if (index < 0 || index >= this.tabs.length) return;
		this.tabs.splice(index, 1);
		if (this.tabs.length === 0) {
			this.activeTabIndex = -1;
			this.showingList = true;
		} else if (index <= this.activeTabIndex) {
			this.activeTabIndex = Math.max(0, this.activeTabIndex - 1);
		}
		this.options.requestRender();
	}

	private filteredRecords(): SubagentRecord[] {
		const listVersion = this.options.coordinator.getListVersion();
		const q = this.filterQuery.trim().toLowerCase();
		if (this.cachedFiltered && this.cachedFiltered.listVersion === listVersion && this.cachedFiltered.query === q) {
			return this.cachedFiltered.records;
		}
		const all = sortTreeOrder(this.options.coordinator.list());
		const records = q
			? all.filter(
					(rec) =>
						rec.id.toLowerCase().includes(q) ||
						(rec.agent?.toLowerCase().includes(q) ?? false) ||
						rec.task.toLowerCase().includes(q) ||
						rec.status.toLowerCase().includes(q),
				)
			: all;
		this.cachedFiltered = { listVersion, query: q, records };
		return records;
	}

	private runAction(promise: Promise<string>): void {
		void promise
			.then((msg) => {
				if (this.disposed) return;
				this.notice = msg;
				this.options.requestRender();
			})
			.catch((err) => {
				if (this.disposed) return;
				this.notice = err instanceof Error ? err.message : String(err);
				this.options.requestRender();
			});
	}

	private requestStop(targetId: SubagentId): void {
		this.runAction(this.options.coordinator.stop({ owner: this.options.rootOwner, id: targetId }).then(() => `Cancelled ${targetId}`));
	}

	private requestSend(targetId: SubagentId, text: string): void {
		this.runAction(
			this.options.coordinator
				.message({ owner: this.options.rootOwner, id: targetId, text })
				.then((res) => `Sent (${res.action}) to ${targetId}`),
		);
	}

	handleInput(data: string): void {
		this.notice = undefined;
		const tab = this.activeTab;
		if (tab?.composing) return this.handleComposerInput(tab, data);
		if (matchesKey(data, "alt+a")) return this.showingList ? this.options.closePane() : this.showList();
		if (matchesKey(data, "ctrl+w")) return this.showingList ? this.options.closePane() : this.closeTab();
		if ((matchesKey(data, "alt+[") || matchesKey(data, "ctrl+pageUp")) && this.tabs.length > 0) {
			this.showingList = false;
			this.activeTabIndex = (this.activeTabIndex - 1 + this.tabs.length) % this.tabs.length;
			return this.options.requestRender();
		}
		if ((matchesKey(data, "alt+]") || matchesKey(data, "ctrl+pageDown")) && this.tabs.length > 0) {
			this.showingList = false;
			this.activeTabIndex = (this.activeTabIndex + 1) % this.tabs.length;
			return this.options.requestRender();
		}
		if (this.showingList) this.handleListInput(data);
		else if (tab) this.handleTabInput(tab, data);
	}

	private handleComposerInput(tab: OpenSubagentTab, data: string): void {
		if (matchesKey(data, "escape") || matchesKey(data, "return")) {
			const text = matchesKey(data, "return") ? tab.draft.trim() : "";
			tab.composing = false;
			tab.draft = "";
			if (text) {
				tab.followBottom = true;
				tab.scrollOffset = Number.MAX_SAFE_INTEGER;
				this.requestSend(tab.id, text);
			}
			return this.options.requestRender();
		}
		if (matchesKey(data, "backspace")) {
			tab.draft = deleteLastGrapheme(tab.draft);
			return this.options.requestRender();
		}
		const text = decodeTextInput(data);
		if (text) {
			tab.draft += text;
			this.options.requestRender();
		}
	}

	private handleListInput(data: string): void {
		const targets: SwitcherTarget[] = [MAIN_SENTINEL, ...this.filteredRecords().map((r) => r.id)];
		const idx = Math.max(0, targets.indexOf(this.selectedTarget));
		this.selectedTarget = targets[idx] ?? MAIN_SENTINEL;
		const key = decodeShortcutKey(data);

		if (matchesKey(data, "escape")) {
			if (this.filterQuery) {
				this.filterQuery = "";
				return this.options.requestRender();
			}
			if (this.tabs.length > 0) {
				this.showingList = false;
				return this.options.requestRender();
			}
			return this.options.closePane();
		}
		if (matchesKey(data, "shift+left")) return this.options.closePane();
		if (matchesKey(data, "tab") || matchesKey(data, "shift+right")) return this.options.blurToMain();
		if (matchesKey(data, "up") || (this.filterQuery === "" && key === "k")) {
			this.selectedTarget = targets[Math.max(0, idx - 1)];
			return this.options.requestRender();
		}
		if (matchesKey(data, "down") || (this.filterQuery === "" && key === "j")) {
			this.selectedTarget = targets[Math.min(targets.length - 1, idx + 1)];
			return this.options.requestRender();
		}
		if (matchesKey(data, "return")) {
			if (this.selectedTarget === MAIN_SENTINEL) return this.options.blurToMain();
			return this.openSubagentTab(this.selectedTarget);
		}
		if (matchesKey(data, "backspace") && this.filterQuery) {
			this.filterQuery = deleteLastGrapheme(this.filterQuery);
			return this.options.requestRender();
		}
		if (this.filterQuery === "") {
			if (key === "q") return this.options.closePane();
			if (key === "+" || key === "=") return this.options.resizeBy(1);
			if (key === "-" || key === "_") return this.options.resizeBy(-1);
			if (key === "m" || key === "i") {
				if (this.selectedTarget !== MAIN_SENTINEL) this.openSubagentTab(this.selectedTarget, true);
				return;
			}
			if (key === "x") {
				if (this.selectedTarget !== MAIN_SENTINEL) this.requestStop(this.selectedTarget);
				return;
			}
		}
		const text = decodeTextInput(data);
		if (text) {
			this.filterQuery += text;
			this.options.requestRender();
		}
	}

	private scrollTabBy(tab: OpenSubagentTab, delta: number): void {
		const base = tab.followBottom ? tab.lastMaxScrollOffset : tab.scrollOffset;
		tab.scrollOffset = Math.max(0, base + delta);
		if (delta < 0) tab.followBottom = false;
	}

	private handleTabInput(tab: OpenSubagentTab, data: string): void {
		const key = decodeShortcutKey(data);
		if (matchesKey(data, "shift+left") || matchesKey(data, "escape")) return this.showList();
		if (matchesKey(data, "tab") || matchesKey(data, "shift+right")) return this.options.blurToMain();
		if (matchesKey(data, "ctrl+o") || key === "o") {
			tab.expandTools = !tab.expandTools;
			return this.options.requestRender();
		}
		if (matchesKey(data, "ctrl+t") || key === "t") {
			tab.showThinking = !tab.showThinking;
			return this.options.requestRender();
		}
		const pageStep = Math.max(4, Math.floor((this.options.rows() - 5) / 2));
		if (matchesKey(data, "up") || key === "k") {
			this.scrollTabBy(tab, -1);
			return this.options.requestRender();
		}
		if (matchesKey(data, "down") || key === "j") {
			this.scrollTabBy(tab, 1);
			return this.options.requestRender();
		}
		if (matchesKey(data, "pageUp") || matchesKey(data, "ctrl+u")) {
			this.scrollTabBy(tab, -pageStep);
			return this.options.requestRender();
		}
		if (matchesKey(data, "pageDown") || matchesKey(data, "ctrl+d")) {
			this.scrollTabBy(tab, pageStep);
			return this.options.requestRender();
		}
		if (matchesKey(data, "home") || key === "g") {
			tab.scrollOffset = 0;
			tab.followBottom = false;
			return this.options.requestRender();
		}
		if (matchesKey(data, "end") || key === "G") {
			tab.scrollOffset = Number.MAX_SAFE_INTEGER;
			tab.followBottom = true;
			return this.options.requestRender();
		}
		if (key === "m" || key === "i") {
			tab.composing = true;
			return this.options.requestRender();
		}
		if (key === "x") return this.requestStop(tab.id);
		if (key === "+" || key === "=") return this.options.resizeBy(1);
		if (key === "-" || key === "_") return this.options.resizeBy(-1);
		if (key === "q") this.options.closePane();
	}

	private hoverAt(x: number, y: number): HoverTarget | undefined {
		if (x >= this.lastRenderedWidth - 1) return "border";
		if (y === 0) {
			const region = this.regions.find((c) => x >= c.from && x < c.to);
			if (!region) return undefined;
			return region.action.kind === "list" || region.action.kind === "collapse" ? region.action.kind : region.action;
		}
		if (this.showingList) {
			const target = this.listRowTargets[y - this.bodyTopY - this.listBodyTop];
			if (target !== undefined) return { kind: "row", target };
		}
		return undefined;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const isRightBorder = event.x >= this.lastRenderedWidth - 1;
		switch (event.type) {
			case "move": {
				const next = this.hoverAt(event.x, event.y);
				const changed = !sameHover(this.hover, next);
				this.hover = next;
				return { handled: true, render: changed };
			}
			case "wheel": {
				if (!event.wheelDelta) return undefined;
				const tab = this.activeTab;
				if (tab) {
					this.scrollTabBy(tab, event.wheelDelta > 0 ? 3 : -3);
					return { handled: true, render: true };
				}
				const targets: SwitcherTarget[] = [MAIN_SENTINEL, ...this.filteredRecords().map((r) => r.id)];
				const idx = Math.max(0, targets.indexOf(this.selectedTarget));
				this.selectedTarget = targets[Math.max(0, Math.min(targets.length - 1, idx + (event.wheelDelta > 0 ? 1 : -1)))];
				return { handled: true, render: true };
			}
			case "press":
				if (event.button !== "left") return undefined;
				this.notice = undefined;
				this.draggingBorder = isRightBorder;
				return isRightBorder ? { focus: true, capture: true } : { focus: true };
			case "drag":
				if (this.draggingBorder) this.options.dragTo(event.screenX);
				return { handled: true };
			case "release":
				if (this.draggingBorder) {
					this.draggingBorder = false;
					this.options.dragEnd();
				}
				return { handled: true };
			case "click": {
				if (event.button !== "left") return undefined;
				if (event.y === 0) {
					const region = this.regions.find((c) => event.x >= c.from && event.x < c.to);
					if (region) {
						if (region.action.kind === "tab") {
							this.showingList = false;
							this.activeTabIndex = region.action.index;
						} else if (region.action.kind === "close") {
							this.closeTab(region.action.index);
						} else if (region.action.kind === "list") {
							if (this.showingList && this.tabs.length > 0) this.showingList = false;
							else this.showList();
						} else {
							this.options.closePane();
						}
						this.options.requestRender();
					}
					return { handled: true, render: true };
				}
				if (this.showingList) {
					const target = this.listRowTargets[event.y - this.bodyTopY - this.listBodyTop];
					if (target !== undefined) {
						this.selectedTarget = target;
						if (target === MAIN_SENTINEL) this.options.blurToMain();
						else this.openSubagentTab(target);
						return { handled: true, render: true };
					}
				}
				return { handled: true };
			}
			default:
				return undefined;
		}
	}

	private renderTabBar(innerWidth: number): string {
		const hoverKey =
			typeof this.hover === "string"
				? this.hover
				: this.hover?.kind === "tab" || this.hover?.kind === "close"
					? `${this.hover.kind}:${this.hover.index}`
					: "";
		const tabIdsKey = this.tabs
			.map((t) => `${t.id}:${this.options.coordinator.store.get(t.id)?.agent ?? ""}`)
			.join(",");
		const cacheKey = `${innerWidth}|${this.showingList ? 1 : 0}|${this.activeTabIndex}|${hoverKey}|${tabIdsKey}`;
		if (this.cachedTabBar?.key === cacheKey) {
			this.regions = this.cachedTabBar.regions;
			return this.cachedTabBar.line;
		}

		const { theme } = this.options;
		const regions: BarRegion[] = [];
		this.regions = regions;
		const controlsStart = Math.max(1, innerWidth - CONTROLS_WIDTH);
		const room = Math.max(0, controlsStart - 2);
		const pillWidth = Math.max(
			MIN_PILL_WIDTH,
			Math.min(MAX_PILL_WIDTH, Math.floor((room - Math.max(0, this.tabs.length - 1)) / Math.max(1, this.tabs.length))),
		);
		const maxTitle = Math.max(1, pillWidth - 5);

		const items = this.tabs.map((tab, index) => {
			const rec = this.options.coordinator.store.get(tab.id);
			const name = stripTerminalSequences(truncateToWidth(rec?.agent ? `${rec.agent}:${tab.id}` : tab.id, maxTitle, "…"));
			const label = ` ${name}${" ".repeat(Math.max(1, pillWidth - 4 - visibleWidth(name)))}`;
			const close = " × ";
			return { index, label, close, width: visibleWidth(label) + visibleWidth(close) };
		});

		let start = 0;
		const focus = Math.max(0, this.activeTabIndex);
		const rangeWidth = (from: number, to: number) =>
			items.slice(from, to + 1).reduce((sum, item, at) => sum + item.width + (at ? 1 : 0), 0);
		while (start < focus && rangeWidth(start, focus) > room) start += 1;

		let x = 1;
		let bar = " ";
		for (let i = start; i < items.length; i += 1) {
			const { index, label, close, width: itemWidth } = items[i];
			const gap = i > start ? 1 : 0;
			if (x - 1 + gap + itemWidth > room) break;
			if (gap) {
				bar += " ";
				x += 1;
			}
			const active = !this.showingList && index === this.activeTabIndex;
			const hoveredTab = typeof this.hover === "object" && this.hover.kind === "tab" && this.hover.index === index;
			const hoveredClose = typeof this.hover === "object" && this.hover.kind === "close" && this.hover.index === index;
			bar +=
				(active
					? paintActivePill(theme, label)
					: paintBg(theme, "userMessageBg", theme.fg(hoveredTab || hoveredClose ? "text" : "muted", label))) +
				(hoveredClose
					? paintCloseHover(theme, close, active)
					: active
						? paintActivePill(theme, close)
						: paintBg(theme, "userMessageBg", theme.fg("muted", close)));
			const labelWidth = visibleWidth(label);
			regions.push({ from: x, to: x + labelWidth, action: { kind: "tab", index } });
			regions.push({ from: x + labelWidth, to: x + itemWidth, action: { kind: "close", index } });
			x += itemWidth;
		}

		const listStyled = this.showingList || this.hover === "list" ? paintActivePill(theme, " + ") : theme.fg("muted", " + ");
		const collapseStyled =
			this.hover === "collapse" ? paintBg(theme, "userMessageBg", theme.fg("text", " ‹ ")) : theme.fg("muted", " ‹ ");
		if (controlsStart + 3 <= innerWidth) regions.push({ from: controlsStart, to: controlsStart + 3, action: { kind: "list" } });
		if (controlsStart + 4 < innerWidth) regions.push({ from: controlsStart + 4, to: innerWidth, action: { kind: "collapse" } });

		const clipped = truncateToWidth(`${bar}${" ".repeat(Math.max(0, controlsStart - x))}${listStyled} ${collapseStyled}`, innerWidth);
		const padded = `${clipped}${" ".repeat(Math.max(0, innerWidth - visibleWidth(clipped)))}`;
		this.cachedTabBar = { key: cacheKey, line: padded, regions };
		return padded;
	}

	private fullBar(line: string, width: number, bg: "selectedBg" | "userMessageBg"): string {
		const clipped = truncateToWidth(line, width);
		return paintBg(this.options.theme, bg, `${clipped}${" ".repeat(Math.max(0, width - visibleWidth(clipped)))}`);
	}

	private renderListBody(width: number, height: number): string[] {
		const { theme, coordinator } = this.options;
		const records = this.filteredRecords();
		const targets: SwitcherTarget[] = [MAIN_SENTINEL, ...records.map((r) => r.id)];
		if (!targets.includes(this.selectedTarget)) this.selectedTarget = MAIN_SENTINEL;

		const header = this.filterQuery
			? [theme.bold("Subagents"), theme.fg("accent", `> ${this.filterQuery}█`), ""]
			: [theme.bold("Open in sidebar"), ""];
		this.listBodyTop = header.length;

		const rows: string[] = [];
		const rowTargets: Array<SwitcherTarget | undefined> = [];
		const now = Date.now();
		let selectedRowIndex = 0;

		const pushItem = (item: {
			target: SwitcherTarget;
			left: string;
			right: string;
			glyphColor: "success" | "error" | "warning" | "accent" | "muted";
			glyph: string;
			indent: string;
		}) => {
			const selected = this.selectedTarget === item.target;
			if (selected) selectedRowIndex = rows.length;
			const hovered = !selected && typeof this.hover === "object" && this.hover.kind === "row" && this.hover.target === item.target;
			const prefix = selected ? "› " : "  ";
			const rightClipped = truncateToWidth(item.right, Math.max(1, Math.floor(width / 2)), "…");
			const rightWidth = visibleWidth(rightClipped);
			const maxLeft = Math.max(1, width - rightWidth - 2);
			const leadPlain = `${prefix}${item.indent}${item.glyph} `;

			if (selected) {
				const clippedLeft = truncateToWidth(`${leadPlain}${item.left}`, maxLeft, "…");
				const gap = " ".repeat(Math.max(1, width - visibleWidth(clippedLeft) - rightWidth));
				rows.push(this.fullBar(theme.fg("text", `${clippedLeft}${gap}${rightClipped}`), width, "selectedBg"));
			} else {
				const textBudget = Math.max(0, maxLeft - visibleWidth(leadPlain));
				const styledLeft =
					textBudget > 0
						? `${prefix}${item.indent}${theme.fg(item.glyphColor, item.glyph)} ${theme.fg("text", truncateToWidth(item.left, textBudget, "…"))}`
						: truncateToWidth(leadPlain, maxLeft, "…");
				const content = `${styledLeft}${" ".repeat(Math.max(1, width - visibleWidth(styledLeft) - rightWidth))}${theme.fg("dim", rightClipped)}`;
				rows.push(hovered ? this.fullBar(content, width, "userMessageBg") : truncateToWidth(content, width));
			}
			rowTargets.push(item.target);
		};

		const main = this.options.getMainSummary();
		pushItem({
			target: MAIN_SENTINEL,
			left: main.name ? `main · ${main.name}` : "main",
			right: main.idle ? "Return to main chat" : "Working",
			glyphColor: main.idle ? "success" : "accent",
			glyph: main.idle ? "●" : SPINNER_FRAMES[this.ticker.frame],
			indent: "",
		});

		rows.push("", theme.fg("dim", `Subagents  ${records.length}`), "");
		rowTargets.push(undefined, undefined, undefined);

		if (records.length === 0) {
			rows.push(theme.fg("dim", this.filterQuery ? "  No matching subagents" : "  No subagents yet"));
			rowTargets.push(undefined);
		} else {
			for (const rec of records) {
				const indent = rec.depth > 1 ? "  ".repeat(rec.depth - 1) : "";
				pushItem({
					target: rec.id,
					left: rec.agent ? `${rec.id} (${rec.agent})` : rec.id,
					right: statusRightLabel(rec, now),
					glyphColor: statusColor(rec.status),
					glyph: statusGlyph(rec.status, this.ticker.frame),
					indent,
				});
				if (!isTerminalStatus(rec.status)) {
					const activity = activeActivityFor(coordinator, rec);
					if (activity) {
						const subText = theme.fg("dim", `    ${indent}└─ ${truncateInline(activity, Math.max(8, width - 10))}`);
						const subHovered =
							this.selectedTarget !== rec.id && typeof this.hover === "object" && this.hover.kind === "row" && this.hover.target === rec.id;
						rows.push(subHovered ? this.fullBar(subText, width, "userMessageBg") : truncateToWidth(subText, width));
						rowTargets.push(rec.id);
					}
				}
			}
		}

		const listHeight = Math.max(1, height - header.length);
		const maxScroll = Math.max(0, rows.length - listHeight);
		if (selectedRowIndex < this.listScrollTop) this.listScrollTop = selectedRowIndex;
		else if (selectedRowIndex >= this.listScrollTop + listHeight) this.listScrollTop = selectedRowIndex - listHeight + 1;
		this.listScrollTop = Math.max(0, Math.min(this.listScrollTop, maxScroll));

		this.listRowTargets = rowTargets.slice(this.listScrollTop, this.listScrollTop + listHeight);
		const clippedRows = rows.slice(this.listScrollTop, this.listScrollTop + listHeight);
		while (clippedRows.length < listHeight) clippedRows.push("");
		return [...header, ...clippedRows].slice(0, height);
	}

	private renderTabBody(
		tab: OpenSubagentTab,
		width: number,
		height: number,
		padLine: (content: string) => string,
		border: string,
	): string[] {
		const { theme, coordinator } = this.options;
		const rec = coordinator.store.get(tab.id);
		if (!rec) {
			this.showingList = true;
			return this.renderListBody(width, height).map(padLine);
		}
		const metrics = coordinator.getMetrics(tab.id);
		const metaParts = [
			rec.status,
			rec.agent,
			metrics.toolUses > 0 ? `${metrics.toolUses} tools` : undefined,
			metrics.totalTokens > 0 ? `${formatTokens(metrics.totalTokens)} tok` : undefined,
			formatElapsed(rec.startedAt ?? rec.createdAt, recordEndTime(rec, Date.now())),
		].filter(Boolean);

		const rendered = tab.renderCache.render({
			id: tab.id,
			version: coordinator.getMessageVersion(tab.id),
			messages: coordinator.getSessionMessages(tab.id),
			theme,
			markdownTheme: this.markdownTheme,
			width,
			expandTools: tab.expandTools,
			showThinking: tab.showThinking,
			padToWidth: true,
		});

		const headerRows = 2;
		const viewportHeight = Math.max(1, height - headerRows - (tab.composing ? 2 : 0));
		const maxOffset = Math.max(0, rendered.length - viewportHeight);
		tab.lastMaxScrollOffset = maxOffset;
		if (tab.followBottom || tab.scrollOffset >= maxOffset) {
			tab.scrollOffset = maxOffset;
			tab.followBottom = true;
		} else {
			tab.scrollOffset = Math.max(0, Math.min(tab.scrollOffset, maxOffset));
		}

		const badge =
			tab.followBottom && !isTerminalStatus(rec.status)
				? theme.fg("accent", "LIVE")
				: maxOffset === 0
					? theme.fg("dim", "100%")
					: theme.fg("dim", `${Math.round(((tab.scrollOffset + viewportHeight) / rendered.length) * 100)}%`);
		const glyph = theme.fg(statusColor(rec.status), statusGlyph(rec.status, this.ticker.frame));
		const emptyFramed = ` ${" ".repeat(width)} ${border}`;
		const out: string[] = [
			padLine(`${glyph} ${theme.bold(rec.id)} ${theme.fg("dim", `(${metaParts.join(" · ")})`)}  ${badge}`),
			emptyFramed,
		];
		const end = Math.min(rendered.length, tab.scrollOffset + viewportHeight);
		for (let i = tab.scrollOffset; i < end; i += 1) out.push(` ${rendered[i]} ${border}`);
		while (out.length < headerRows + viewportHeight) out.push(emptyFramed);
		if (tab.composing) {
			out.push(padLine(theme.fg("borderMuted", "─".repeat(width))));
			out.push(padLine(`${theme.fg("accent", "> ")}${tab.draft}█`));
		}
		return out.slice(0, height);
	}

	private pruneMissingTabs(): void {
		let changed = false;
		for (let i = this.tabs.length - 1; i >= 0; i -= 1) {
			if (!this.options.coordinator.store.get(this.tabs[i].id)) {
				this.tabs.splice(i, 1);
				if (i < this.activeTabIndex) this.activeTabIndex -= 1;
				else if (i === this.activeTabIndex) this.activeTabIndex = Math.min(this.activeTabIndex, this.tabs.length - 1);
				changed = true;
			}
		}
		if (changed && this.tabs.length === 0) {
			this.activeTabIndex = -1;
			this.showingList = true;
		}
	}

	render(width: number): string[] {
		const w = Math.max(1, width);
		this.lastRenderedWidth = w;
		const { theme } = this.options;
		const height = Math.max(3, this.options.rows());
		const borderAccent = this.hover === "border" || this.draggingBorder;
		const border = theme.fg(borderAccent ? "borderAccent" : "borderMuted", "│");
		if (w < 6) {
			this.regions = [];
			this.listRowTargets = [];
			const narrowRow = truncateToWidth(`${" ".repeat(Math.max(0, w - 1))}${border}`, w);
			const rows = Array.from({ length: height }, () => narrowRow);
			return this.hasFocus ? rows : rows.map(dimLine);
		}
		this.pruneMissingTabs();
		const inner = Math.max(1, w - 3);
		const padRow = (content: string) => {
			const clipped = truncateToWidth(content, inner);
			return ` ${clipped}${" ".repeat(Math.max(0, inner - visibleWidth(clipped)))} ${border}`;
		};

		const emptyFramed = ` ${" ".repeat(inner)} ${border}`;
		const topRows = [`${this.renderTabBar(w - 1)}${border}`];
		if (height >= 5) topRows.push(emptyFramed);
		this.bodyTopY = topRows.length;

		const bodyHeight = Math.max(1, height - topRows.length - 1);
		const tab = this.activeTab;
		const framedBody = tab
			? this.renderTabBody(tab, inner, bodyHeight, padRow, border)
			: this.renderListBody(inner, bodyHeight).map(padRow);

		const hintMode = this.notice ? `n:${this.notice}` : tab?.composing ? "compose" : tab ? "tab" : "list";
		const hintCacheKey = `${inner}|${borderAccent ? 1 : 0}|${hintMode}`;
		let hintRow: string;
		if (this.cachedHintRow?.key === hintCacheKey) {
			hintRow = this.cachedHintRow.line;
		} else {
			const hintText = this.notice
				? theme.fg("accent", this.notice)
				: tab?.composing
					? formatHints(theme, [
							["enter", "send"],
							["esc", "cancel"],
						])
					: tab
						? formatHints(theme, [
								["shift+←", "agents"],
								["m", "message"],
								["^o", "tools"],
								["^t", "thinking"],
								["x", "stop"],
								["^w", "close"],
							])
						: formatHints(theme, [
								["enter", "open"],
								["m", "message"],
								["x", "stop"],
								["↑/↓", "move"],
								["esc", "hide pane"],
							]);
			hintRow = padRow(hintText);
			this.cachedHintRow = { key: hintCacheKey, line: hintRow };
		}

		const rows = [...topRows, ...framedBody];
		while (rows.length < height - 1) rows.push(emptyFramed);
		rows.length = height - 1;
		rows.push(hintRow);
		return this.hasFocus ? rows : rows.map(dimLine);
	}
}

export interface SidebarControllerOptions {
	tui: TUI;
	theme: Theme;
	coordinator: SubagentCoordinator;
	rootOwner: Extract<OwnerContext, { kind: "root" }>;
	getContext: () => ExtensionContext | undefined;
	getSessionName: () => string | undefined;
	onOpenStateChange?: (open: boolean) => void;
}

export class SubagentsSidebarController {
	private readonly tui: Viewport;
	private readonly theme: Theme;
	private readonly coordinator: SubagentCoordinator;
	private readonly rootOwner: Extract<OwnerContext, { kind: "root" }>;
	private readonly getContext: () => ExtensionContext | undefined;
	private readonly getSessionName: () => string | undefined;
	private readonly onOpenStateChange?: (open: boolean) => void;

	private widthRatio = DEFAULT_WIDTH_RATIO;
	private sidebar: SubagentsSidebar | undefined;
	private split:
		| { root: LeftSplitRoot; base: Component; returnFocus: Component | null; geometry: LeftSplitGeometry }
		| undefined;
	private originalResolveFakeCursors: ((lines: string[]) => string[]) | undefined;
	private wrappedResolveFakeCursors: ((lines: string[]) => string[]) | undefined;
	private animTimer: ReturnType<typeof setTimeout> | undefined;
	private closing = false;
	private disposed = false;
	private frameStart: number | undefined;
	private frameMs = 0;

	constructor(options: SidebarControllerOptions) {
		const viewport = getViewport(options.tui);
		if (!viewport) throw new Error("SubagentsSidebarController requires a fullscreen viewport TUI.");
		this.tui = viewport;
		this.theme = options.theme;
		this.coordinator = options.coordinator;
		this.rootOwner = options.rootOwner;
		this.getContext = options.getContext;
		this.getSessionName = options.getSessionName;
		this.onOpenStateChange = options.onOpenStateChange;
		this.hookDimming();
	}

	get isOpen(): boolean {
		return this.split !== undefined && this.sidebar !== undefined;
	}

	private isRootMounted(): boolean {
		const root = getLayoutRoot(this.tui);
		return this.split !== undefined && root !== undefined && containsComponent(root, this.split.root);
	}

	private hookDimming(): void {
		if (this.originalResolveFakeCursors || typeof this.tui.resolveFakeCursors !== "function") return;
		const original = this.tui.resolveFakeCursors.bind(this.tui);
		this.originalResolveFakeCursors = this.tui.resolveFakeCursors;
		const wrapper = (lines: string[]) => {
			const resolved = original(lines);
			if (this.disposed) return resolved;
			let out = resolved;
			if (this.frameStart !== undefined && this.split && this.sidebar?.focused && this.isRootMounted()) {
				const { columns, sidebar: splitX } = this.split.geometry;
				out = resolved.map((line) => dimRightPane(line, splitX, columns));
			}
			if (this.frameStart !== undefined) {
				this.frameMs = performance.now() - this.frameStart;
				this.frameStart = undefined;
			}
			return out;
		};
		this.wrappedResolveFakeCursors = wrapper;
		this.tui.resolveFakeCursors = wrapper;
	}

	private targetCols(): number {
		const columns = this.tui.terminal.columns;
		const { min, max } = widthBounds(columns);
		return Math.max(min, Math.min(max, Math.round(columns * this.widthRatio)));
	}

	private settled(cols: number): LeftSplitGeometry {
		const columns = this.tui.terminal.columns;
		const sidebar = Math.max(12, Math.min(Math.max(12, columns - 12), Math.round(cols)));
		return { columns, sidebar, base: Math.max(1, columns - sidebar), pane: sidebar };
	}

	private currentGeometry(): LeftSplitGeometry {
		if (!this.split) return this.settled(this.targetCols());
		if (this.split.geometry.columns !== this.tui.terminal.columns) {
			this.cancelAnimation();
			this.split.geometry = this.settled(this.targetCols());
		}
		return this.split.geometry;
	}

	private cancelAnimation(): void {
		if (this.animTimer) {
			clearTimeout(this.animTimer);
			this.animTimer = undefined;
		}
	}

	private setGeometry(next: LeftSplitGeometry): void {
		if (!this.split || !this.isRootMounted()) return;
		const g = this.split.geometry;
		if (g.columns === next.columns && g.sidebar === next.sidebar && g.base === next.base) return;
		this.split.geometry = next;
		this.tui.requestRender();
	}

	private animateWidth(fromCols: number, toCols: number, onDone?: () => void): void {
		this.cancelAnimation();
		if (!this.split || !this.isRootMounted() || Math.abs(toCols - fromCols) <= 2 || this.frameMs > SLOW_FRAME_MS) {
			this.setGeometry(this.settled(toCols));
			onDone?.();
			return;
		}
		const started = performance.now();
		const step = () => {
			this.animTimer = undefined;
			if (!this.split || !this.isRootMounted()) return onDone?.();
			const t = Math.min(1, (performance.now() - started) / ANIM_DURATION_MS);
			if (t >= 1 || this.frameMs > SLOW_FRAME_MS) {
				this.setGeometry(this.settled(toCols));
				return onDone?.();
			}
			this.setGeometry(this.settled(Math.round(fromCols + (toCols - fromCols) * (1 - (1 - t) ** 3))));
			this.animTimer = setTimeout(step, ANIM_STEP_MS);
			this.animTimer.unref?.();
		};
		this.animTimer = setTimeout(step, 0);
		this.animTimer.unref?.();
	}

	private focusSidebar(): void {
		if (!this.sidebar) return;
		const current = this.tui.getFocusedComponent?.() ?? null;
		if (current && current !== this.sidebar && this.split) this.split.returnFocus = current;
		this.tui.setFocus(this.sidebar);
		this.tui.requestRender();
	}

	private blurToMain(): void {
		const target = this.split?.returnFocus ?? (this.split ? findFocusable(this.split.base) : null);
		if (target) this.tui.setFocus(target);
		else if (this.sidebar) this.sidebar.focused = false;
		this.tui.requestRender();
	}

	open(): boolean {
		if (this.split && this.sidebar && this.isRootMounted()) {
			const wasClosing = this.closing;
			this.closing = false;
			if (wasClosing) {
				this.cancelAnimation();
				this.animateWidth(this.split.geometry.sidebar, this.targetCols());
			}
			this.focusSidebar();
			return true;
		}
		this.unmount();
		const base = getLayoutRoot(this.tui);
		if (!base) return false;

		const sidebar = new SubagentsSidebar({
			coordinator: this.coordinator,
			rootOwner: this.rootOwner,
			theme: this.theme,
			rows: () => this.tui.terminal.rows,
			getMainSummary: () => {
				const ctx = this.getContext();
				return {
					name: this.getSessionName(),
					model: ctx?.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
					thinking: ctx?.thinkingLevel,
					idle: ctx ? ctx.isIdle() : true,
				};
			},
			requestRender: () => this.tui.requestRender(),
			blurToMain: () => this.blurToMain(),
			closePane: () => this.close(),
			resizeBy: (step) => {
				const from = this.split?.geometry.sidebar ?? this.targetCols();
				this.widthRatio = clampWidthRatio(this.widthRatio + step * WIDTH_STEP);
				this.animateWidth(from, this.targetCols());
			},
			dragTo: (screenX) => {
				this.cancelAnimation();
				const columns = this.tui.terminal.columns;
				const { min, max } = widthBounds(columns);
				const cols = Math.max(min, Math.min(max, screenX + 1));
				this.widthRatio = clampWidthRatio(cols / columns);
				this.setGeometry(this.settled(cols));
			},
			dragEnd: () => {
				if (this.split) this.setGeometry(this.settled(this.split.geometry.sidebar));
			},
		});

		const target = this.targetCols();
		const initialGeometry = this.settled(Math.min(target, 16));
		const root = new LeftSplitRoot({
			sidebar,
			base,
			geometry: () => this.currentGeometry(),
			onRightMove: () => sidebar.clearHover(),
			onRightPress: () => {
				if (sidebar.focused) this.blurToMain();
			},
			onLayout: () => {
				this.frameStart = performance.now();
			},
		});

		const currentFocus = this.tui.getFocusedComponent?.() ?? null;
		this.closing = false;
		this.sidebar = sidebar;
		this.split = {
			root,
			base,
			returnFocus: currentFocus !== sidebar ? currentFocus : null,
			geometry: initialGeometry,
		};
		this.tui.setLayoutRoot(root);
		this.focusSidebar();
		this.onOpenStateChange?.(true);
		this.animateWidth(initialGeometry.sidebar, target);
		return true;
	}

	toggle(): boolean {
		if (!this.isOpen || this.closing) return this.open();
		if (this.sidebar && !this.sidebar.focused) {
			this.focusSidebar();
			return true;
		}
		if (this.sidebar && !this.sidebar.isShowingList) {
			this.sidebar.showList();
			return true;
		}
		this.close();
		return true;
	}

	close(): void {
		if (!this.split) return;
		this.closing = true;
		this.blurToMain();
		this.animateWidth(this.split.geometry.sidebar, 12, () => {
			if (this.closing) this.unmount();
		});
	}

	private unmount(): void {
		this.closing = false;
		this.cancelAnimation();
		const split = this.split;
		const sidebar = this.sidebar;
		this.split = undefined;
		this.sidebar = undefined;
		if (!split || !sidebar) return;
		const currentRoot = getLayoutRoot(this.tui);
		if (currentRoot === split.root) this.tui.setLayoutRoot(split.base);
		else if (currentRoot) replaceComponentInAncestors(currentRoot, split.root, split.base);
		if (this.tui.getFocusedComponent?.() === sidebar || sidebar.focused) {
			const target = split.returnFocus ?? findFocusable(split.base);
			if (target) this.tui.setFocus(target);
		}
		sidebar.dispose();
		this.onOpenStateChange?.(false);
		this.tui.requestRender();
	}

	dispose(): void {
		this.disposed = true;
		this.unmount();
		if (this.originalResolveFakeCursors && this.tui.resolveFakeCursors === this.wrappedResolveFakeCursors) {
			this.tui.resolveFakeCursors = this.originalResolveFakeCursors;
		}
		this.originalResolveFakeCursors = undefined;
		this.wrappedResolveFakeCursors = undefined;
	}
}

export function canMountLeftSidebar(tui: TUI): boolean {
	return getLayoutRoot(tui) !== undefined;
}
