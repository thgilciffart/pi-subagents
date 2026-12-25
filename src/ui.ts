import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import {
	DynamicBorder,
	type ExtensionAPI,
	type ExtensionContext,
	highlightCode,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	Box,
	type Component,
	Container,
	decodePrintableKey,
	Markdown,
	type MarkdownTheme,
	matchesKey,
	type SettingItem,
	SettingsList,
	type SettingsListTheme,
	Text,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import {
	type ConfigScope,
	DEFAULT_CONFIG,
	loadConfig,
	MAX_CONCURRENCY_LIMIT,
	MAX_DEPTH_LIMIT,
	parseBoundedInt,
	saveConfig,
} from "./config.ts";
import type { SubagentCoordinator } from "./coordinator.ts";
import type { SubagentsSidebarController } from "./sidebar.ts";
import { truncateInline } from "./storage.ts";
import {
	isTerminalStatus,
	type OwnerContext,
	type SubagentId,
	type SubagentRecord,
	type SubagentsConfig,
	type SubagentStatus,
} from "./types.ts";

export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
export const MAIN_SENTINEL = "__main__" as const;
const WIDGET_KEY = "pi-subagents-live";
const COLLAPSED_TOOL_LINES = 8;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/g;
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const CONCURRENCY_PRESETS = ["1", "2", "4", "6", "8", "12", "16", "24", "32", "64"];
const DEPTH_PRESETS = ["1", "2", "3", "4", "6", "8"];

const STATUS_COLORS: Record<SubagentStatus, "success" | "error" | "warning" | "accent" | "muted"> = {
	completed: "success",
	failed: "error",
	interrupted: "warning",
	waiting: "warning",
	running: "accent",
	queued: "muted",
	cancelled: "muted",
};

const STATIC_STATUS_GLYPHS: Record<Exclude<SubagentStatus, "running">, string> = {
	waiting: "◔",
	queued: "○",
	completed: "✓",
	failed: "✗",
	cancelled: "⊘",
	interrupted: "!",
};

type SwitcherSelection = typeof MAIN_SENTINEL | SubagentId;

export function decodeShortcutKey(data: string): string {
	return decodePrintableKey(data) ?? data;
}

export function decodeTextInput(data: string): string | undefined {
	if (data.length === 0) return undefined;
	if (data.startsWith("\x1b[200~")) {
		const cleaned = data.replace(/^\x1b\[200~/, "").replace(/\x1b\[201~$/, "").replace(/[\r\n]+/g, " ").replace(CONTROL_CHARS_RE, "");
		return cleaned || undefined;
	}
	const decoded = decodePrintableKey(data);
	if (decoded !== undefined) {
		const cleaned = decoded.replace(CONTROL_CHARS_RE, "");
		return cleaned || undefined;
	}
	if (data.startsWith("\x1b")) return undefined;
	const cleaned = data.replace(/[\r\n]+/g, " ").replace(CONTROL_CHARS_RE, "");
	return cleaned || undefined;
}

export function deleteLastGrapheme(text: string): string {
	if (!text) return "";
	let lastIndex = 0;
	for (const seg of GRAPHEME_SEGMENTER.segment(text)) lastIndex = seg.index;
	return text.slice(0, lastIndex);
}

export function formatTokens(tokens: number): string {
	if (tokens < 1000) return `${tokens}`;
	return tokens < 100_000 ? `${(tokens / 1000).toFixed(1)}k` : `${Math.round(tokens / 1000)}k`;
}

export function formatElapsed(startMs: number, endMs: number = Date.now()): string {
	const seconds = Math.max(0, Math.round((endMs - startMs) / 1000));
	if (seconds < 60) return `${seconds}s`;
	const mins = Math.floor(seconds / 60);
	const rem = seconds % 60;
	return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

export function recordEndTime(rec: SubagentRecord, now: number): number {
	switch (rec.status) {
		case "completed":
		case "failed":
		case "cancelled":
		case "interrupted":
			return rec.finishedAt;
		case "queued":
		case "running":
		case "waiting":
			return now;
		default: {
			const _exhaustive: never = rec;
			return _exhaustive;
		}
	}
}

export function activeActivityFor(coordinator: SubagentCoordinator, rec: SubagentRecord): string | undefined {
	const currentTool = coordinator.getMetrics(rec.id).currentTool;
	if (currentTool) return currentTool;
	return rec.lastActivity && rec.lastActivity !== "starting" && rec.lastActivity !== "queued"
		? rec.lastActivity
		: undefined;
}

export function buildNativeSettingsListTheme(theme: Theme): SettingsListTheme {
	return {
		label: (text, selected) => (selected ? theme.fg("accent", text) : text),
		value: (text, selected) => (selected ? theme.fg("accent", text) : theme.fg("muted", text)),
		description: (text) => theme.fg("dim", text),
		cursor: theme.fg("accent", "→ "),
		hint: (text) => theme.fg("dim", text),
	};
}

export function buildNativeMarkdownTheme(theme: Theme): MarkdownTheme {
	return {
		heading: (text) => theme.fg("mdHeading", text),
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
		underline: (text) => theme.underline(text),
		strikethrough: (text) => theme.strikethrough(text),
		highlightCode,
	};
}

export function formatStatusBarText(coordinator: SubagentCoordinator, theme: Theme): string | undefined {
	const summary = formatActiveCountsSummary(coordinator);
	return summary ? theme.fg("accent", `subagents: ${summary}`) : undefined;
}

function formatActiveCountsSummary(coordinator: SubagentCoordinator): string {
	const { running, waiting, queued } = coordinator.getActiveCounts();
	const parts: string[] = [];
	if (running > 0) parts.push(`${running} running`);
	if (waiting > 0) parts.push(`${waiting} waiting`);
	if (queued > 0) parts.push(`${queued} queued`);
	return parts.join(", ");
}

export function sortTreeOrder(records: SubagentRecord[]): SubagentRecord[] {
	const byParent = new Map<SubagentId | undefined, SubagentRecord[]>();
	for (const rec of records) {
		const list = byParent.get(rec.parentId) ?? [];
		list.push(rec);
		byParent.set(rec.parentId, list);
	}
	const ordered: SubagentRecord[] = [];
	const seen = new Set<SubagentId>();
	const visit = (parentId: SubagentId | undefined) => {
		const children = byParent.get(parentId) ?? [];
		children.sort((a, b) => a.createdAt - b.createdAt);
		for (const child of children) {
			if (seen.has(child.id)) continue;
			seen.add(child.id);
			ordered.push(child);
			visit(child.id);
		}
	};
	visit(undefined);
	for (const rec of records) {
		if (!seen.has(rec.id)) ordered.push(rec);
	}
	return ordered;
}

export function statusColor(status: SubagentStatus): "success" | "error" | "warning" | "accent" | "muted" {
	return STATUS_COLORS[status];
}

export function statusGlyph(status: SubagentStatus, frameIndex = 0): string {
	return status === "running"
		? SPINNER_FRAMES[frameIndex % SPINNER_FRAMES.length]
		: STATIC_STATUS_GLYPHS[status];
}

export class SpinnerTicker {
	private currentFrame = 0;
	private intervalMs = 0;
	private timer: ReturnType<typeof setInterval> | undefined;
	private disposed = false;
	private readonly onTick: () => void;

	constructor(onTick: () => void) {
		this.onTick = onTick;
	}

	get frame(): number {
		return this.currentFrame;
	}

	sync(active: boolean, intervalMs = 120): void {
		const next = active ? intervalMs : 0;
		if (this.disposed || this.intervalMs === next) return;
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		this.intervalMs = next;
		if (!next) return;
		this.timer = setInterval(() => {
			if (this.disposed) return;
			this.currentFrame = (this.currentFrame + 1) % SPINNER_FRAMES.length;
			this.onTick();
		}, next);
		this.timer.unref?.();
	}

	dispose(): void {
		this.sync(false);
		this.disposed = true;
	}
}

function shortModelLabel(model?: string): string | undefined {
	if (!model) return undefined;
	const parts = model.replace(/:(off|minimal|low|medium|high|xhigh|max)$/i, "").split("/");
	return parts[parts.length - 1] || model;
}

function formatRecordMeta(coordinator: SubagentCoordinator, rec: SubagentRecord, now: number): string {
	const metrics = coordinator.getMetrics(rec.id);
	const parts = [
		rec.agent,
		shortModelLabel(rec.model),
		metrics.toolUses > 0 ? `${metrics.toolUses} tool ${metrics.toolUses === 1 ? "use" : "uses"}` : undefined,
		metrics.totalTokens > 0 ? `${formatTokens(metrics.totalTokens)} tokens` : undefined,
		formatElapsed(rec.startedAt ?? rec.createdAt, recordEndTime(rec, now)),
	];
	return parts.filter(Boolean).join(" · ");
}

function formatToolArgs(args: Record<string, unknown> | undefined): string {
	if (!args) return "";
	for (const key of ["path", "command", "pattern", "task", "id", "query", "url"]) {
		const val = args[key];
		if (typeof val === "string" && val.trim().length > 0) return truncateInline(val, 72);
	}
	const entries = Object.entries(args)
		.filter(([, v]) => v !== undefined)
		.slice(0, 3)
		.map(([k, v]) => `${k}=${typeof v === "string" ? truncateInline(v, 32) : JSON.stringify(v)}`);
	return truncateInline(entries.join(" "), 72);
}

function extractTextFromBlocks(content: string | readonly { type: string; text?: string }[]): string {
	if (typeof content === "string") return content;
	const parts: string[] = [];
	for (const block of content) {
		if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) parts.push(block.text);
	}
	return parts.join("\n");
}

function renderToolExecutionBox(options: {
	call: ToolCall;
	result?: ToolResultMessage;
	theme: Theme;
	expanded: boolean;
	width: number;
}): string[] {
	const { call, result, theme, expanded, width } = options;
	const bgKey = result === undefined ? "toolPendingBg" : result.isError ? "toolErrorBg" : "toolSuccessBg";
	const argPreview = formatToolArgs(call.arguments);
	const bodyLines = [
		argPreview
			? `${theme.fg("toolTitle", theme.bold(call.name))} ${theme.fg("muted", argPreview)}`
			: theme.fg("toolTitle", theme.bold(call.name)),
	];
	if (result === undefined) {
		bodyLines.push(theme.fg("dim", "Running..."));
	} else {
		const rawOutput = extractTextFromBlocks(result.content).trim();
		if (rawOutput.length > 0) {
			const split = rawOutput.split("\n");
			const visible = expanded ? split : split.slice(0, COLLAPSED_TOOL_LINES);
			for (const line of visible) bodyLines.push(theme.fg(result.isError ? "error" : "toolOutput", line));
			if (split.length > visible.length) {
				bodyLines.push(theme.fg("muted", `... (${split.length - visible.length} more lines, ctrl+o to expand)`));
			}
		}
	}
	const box = new Box(1, 1, (s) => theme.bg(bgKey, s));
	box.addChild(new Text(bodyLines.join("\n"), 0, 0));
	return [...box.render(width)];
}

function renderSingleMessageLines(options: {
	msg: AgentMessage;
	toolResultsById: ReadonlyMap<string, ToolResultMessage>;
	theme: Theme;
	markdownTheme: MarkdownTheme;
	width: number;
	expandTools: boolean;
	showThinking: boolean;
	padToWidth: boolean;
}): string[] {
	const { msg, toolResultsById, theme, markdownTheme, width, expandTools, showThinking, padToWidth } = options;
	const blankLine = padToWidth ? " ".repeat(width) : "";
	const out: string[] = [];
	const pushLines = (lines: readonly string[]) => {
		if (lines.length === 0) return;
		if (out.length > 0) out.push(blankLine);
		for (const line of lines) {
			const clipped = truncateToWidth(line, width);
			if (padToWidth) {
				const pad = width - visibleWidth(clipped);
				out.push(pad > 0 ? `${clipped}${" ".repeat(pad)}` : clipped);
			} else {
				out.push(clipped);
			}
		}
	};

	switch (msg.role) {
		case "system":
		case "toolResult":
			break;
		case "user": {
			const text = extractTextFromBlocks(msg.content).trim();
			if (!text) break;
			pushLines(
				new Markdown(text, 1, 1, markdownTheme, {
					color: (c) => theme.fg("userMessageText", c),
					bgColor: (c) => theme.bg("userMessageBg", c),
				}).render(width),
			);
			break;
		}
		case "assistant": {
			for (const block of msg.content) {
				if (block.type === "thinking") {
					const thinkingText = block.thinking.trim();
					if (!thinkingText) continue;
					pushLines(
						showThinking
							? new Markdown(thinkingText, 1, 0, markdownTheme, {
									color: (c) => theme.fg("thinkingText", c),
									italic: true,
								}).render(width)
							: new Text(theme.fg("dim", theme.italic("Thinking... (ctrl+t to show)")), 1, 0).render(width),
					);
				} else if (block.type === "text" && block.text.trim()) {
					pushLines(new Markdown(block.text.trim(), 1, 0, markdownTheme).render(width));
				} else if (block.type === "toolCall") {
					pushLines(
						renderToolExecutionBox({ call: block, result: toolResultsById.get(block.id), theme, expanded: expandTools, width }),
					);
				}
			}
			if (msg.stopReason === "error" && msg.errorMessage) {
				const errBox = new Box(1, 1, (s) => theme.bg("toolErrorBg", s));
				errBox.addChild(new Text(theme.fg("error", `Error: ${msg.errorMessage}`), 0, 0));
				pushLines(errBox.render(width));
			}
			break;
		}
		case "custom": {
			const text = extractTextFromBlocks(msg.content).trim();
			if (!text) break;
			const box = new Box(1, 0, (s) => theme.bg("customMessageBg", s));
			box.addChild(new Markdown(text, 0, 0, markdownTheme));
			pushLines(box.render(width));
			break;
		}
		case "bashExecution": {
			const box = new Box(1, 1, (s) => theme.bg(msg.exitCode === 0 ? "toolSuccessBg" : "toolErrorBg", s));
			const content = [theme.fg("toolTitle", theme.bold(`$ ${msg.command}`)), theme.fg("toolOutput", msg.output.trim())]
				.filter(Boolean)
				.join("\n");
			box.addChild(new Text(content, 0, 0));
			pushLines(box.render(width));
			break;
		}
		case "branchSummary":
		case "compactionSummary": {
			const box = new Box(1, 0, (s) => theme.bg("customMessageBg", s));
			box.addChild(new Markdown(msg.summary, 0, 0, markdownTheme));
			pushLines(box.render(width));
			break;
		}
		default: {
			const _exhaustive: never = msg;
			void _exhaustive;
		}
	}
	return out;
}

function assistantToolResultsSignature(
	msg: AgentMessage,
	toolResultsById: ReadonlyMap<string, ToolResultMessage>,
): string {
	if (msg.role !== "assistant") return "";
	let sig = "";
	for (const block of msg.content) {
		if (block.type === "toolCall") {
			const res = toolResultsById.get(block.id);
			sig += res ? `${block.id}:${res.isError ? "e" : "o"}:${res.timestamp};` : `${block.id}:p;`;
		}
	}
	return sig;
}

export class PiSessionRenderCache {
	private layoutKey = "";
	private readonly messageLines = new Map<AgentMessage, { sig: string; lines: string[] }>();
	private lastFrame:
		| {
				id: string;
				version: number;
				width: number;
				expandTools: boolean;
				showThinking: boolean;
				padToWidth: boolean;
				messagesRef: readonly AgentMessage[];
				messageCount: number;
				lines: string[];
		  }
		| undefined;

	render(options: {
		id: string;
		version: number;
		messages: readonly AgentMessage[];
		theme: Theme;
		markdownTheme: MarkdownTheme;
		width: number;
		expandTools: boolean;
		showThinking: boolean;
		padToWidth?: boolean;
	}): string[] {
		const w = Math.max(1, options.width);
		const padToWidth = options.padToWidth ?? false;
		const prev = this.lastFrame;
		if (
			prev &&
			prev.id === options.id &&
			prev.version === options.version &&
			prev.width === w &&
			prev.expandTools === options.expandTools &&
			prev.showThinking === options.showThinking &&
			prev.padToWidth === padToWidth &&
			prev.messagesRef === options.messages &&
			prev.messageCount === options.messages.length
		) {
			return prev.lines;
		}

		const nextLayoutKey = `${options.id}|${w}|${options.expandTools ? 1 : 0}|${options.showThinking ? 1 : 0}|${padToWidth ? 1 : 0}`;
		if (nextLayoutKey !== this.layoutKey) {
			this.layoutKey = nextLayoutKey;
			this.messageLines.clear();
		}

		const toolResultsById = new Map<string, ToolResultMessage>();
		for (const msg of options.messages) {
			if (msg.role === "toolResult") toolResultsById.set(msg.toolCallId, msg);
		}

		const blankLine = padToWidth ? " ".repeat(w) : "";
		const out: string[] = [];
		const lastIdx = options.messages.length - 1;
		for (let i = 0; i <= lastIdx; i += 1) {
			const msg = options.messages[i];
			if (msg.role === "system" || msg.role === "toolResult") continue;
			const isTail = i === lastIdx;
			const sig = assistantToolResultsSignature(msg, toolResultsById);
			const cached = isTail ? undefined : this.messageLines.get(msg);
			const blockLines =
				cached && cached.sig === sig
					? cached.lines
					: renderSingleMessageLines({
							msg,
							toolResultsById,
							theme: options.theme,
							markdownTheme: options.markdownTheme,
							width: w,
							expandTools: options.expandTools,
							showThinking: options.showThinking,
							padToWidth,
						});
			if (!isTail && (!cached || cached.sig !== sig)) {
				this.messageLines.set(msg, { sig, lines: blockLines });
			}
			if (blockLines.length > 0) {
				if (out.length > 0) out.push(blankLine);
				for (const line of blockLines) out.push(line);
			}
		}

		let result: string[];
		if (out.length > 0) {
			result = out;
		} else {
			const placeholder = truncateToWidth(options.theme.fg("dim", "  Waiting for first response..."), w);
			result = [padToWidth ? `${placeholder}${" ".repeat(Math.max(0, w - visibleWidth(placeholder)))}` : placeholder];
		}
		this.lastFrame = {
			id: options.id,
			version: options.version,
			width: w,
			expandTools: options.expandTools,
			showThinking: options.showThinking,
			padToWidth,
			messagesRef: options.messages,
			messageCount: options.messages.length,
			lines: result,
		};
		return result;
	}

	clear(): void {
		this.layoutKey = "";
		this.messageLines.clear();
		this.lastFrame = undefined;
	}
}

export function renderPiSessionMessages(options: {
	messages: readonly AgentMessage[];
	theme: Theme;
	markdownTheme: MarkdownTheme;
	width: number;
	expandTools: boolean;
	showThinking: boolean;
}): string[] {
	return new PiSessionRenderCache().render({ id: "__oneshot__", version: 0, ...options });
}

export function renderPlainWidgetLines(coordinator: SubagentCoordinator): string[] {
	const active = sortTreeOrder(coordinator.list().filter((r) => !isTerminalStatus(r.status)));
	if (active.length === 0) return [];
	const now = Date.now();
	const lines = [`Subagents (${formatActiveCountsSummary(coordinator)} · Shift+Left to inspect)`];
	for (let i = 0; i < active.length; i += 1) {
		const rec = active[i];
		const lead = i === 0 ? "└  " : "   ";
		const indent = rec.depth > 1 ? "  ".repeat(rec.depth - 1) : "";
		lines.push(`${lead}${indent}${statusGlyph(rec.status, 0)} ${rec.id} (${formatRecordMeta(coordinator, rec, now)}) ${truncateInline(rec.task, 48)}`);
		const activity = activeActivityFor(coordinator, rec);
		if (activity) lines.push(`   ${indent}  └─ ${truncateInline(activity, 60)}`);
	}
	return lines;
}

export class SubagentWidgetComponent implements Component {
	private readonly ticker: SpinnerTicker;
	private disposed = false;
	private unsubscribe: (() => void) | undefined;
	private readonly coordinator: SubagentCoordinator;
	private readonly theme: Theme;
	private readonly requestRender: () => void;

	constructor(options: { coordinator: SubagentCoordinator; theme: Theme; requestRender: () => void }) {
		this.coordinator = options.coordinator;
		this.theme = options.theme;
		this.requestRender = options.requestRender;
		this.ticker = new SpinnerTicker(() => this.requestRender());
		this.unsubscribe = this.coordinator.subscribe(() => {
			this.syncTimer();
			if (!this.disposed) this.requestRender();
		});
		this.syncTimer();
	}

	private syncTimer(): void {
		const { running, waiting, queued } = this.coordinator.getActiveCounts();
		this.ticker.sync(running + waiting + queued > 0, running ? 120 : 1000);
	}

	dispose(): void {
		this.disposed = true;
		this.ticker.dispose();
		this.unsubscribe?.();
		this.unsubscribe = undefined;
	}

	invalidate(): void {}

	render(width: number): string[] {
		const w = Math.max(1, width);
		const active = sortTreeOrder(this.coordinator.list().filter((r) => !isTerminalStatus(r.status)));
		if (active.length === 0) return [];

		const lines = [
			truncateToWidth(
				`${this.theme.bold("Subagents")} ${this.theme.fg("dim", `(${formatActiveCountsSummary(this.coordinator)} · Shift+Left to inspect)`)}`,
				w,
			),
		];
		const now = Date.now();
		for (let i = 0; i < active.length; i += 1) {
			const rec = active[i];
			const lead = i === 0 ? this.theme.fg("dim", "└  ") : "   ";
			const indent = rec.depth > 1 ? "  ".repeat(rec.depth - 1) : "";
			const glyph = this.theme.fg(statusColor(rec.status), statusGlyph(rec.status, this.ticker.frame));
			const meta = formatRecordMeta(this.coordinator, rec, now);
			lines.push(
				truncateToWidth(
					`${lead}${indent}${glyph} ${this.theme.bold(rec.id)} ${this.theme.fg("dim", `(${meta})`)} ${this.theme.fg("muted", truncateInline(rec.task, Math.max(12, w - 44)))}`,
					w,
				),
			);
			const activity = activeActivityFor(this.coordinator, rec);
			if (activity) {
				lines.push(truncateToWidth(`   ${indent}  ${this.theme.fg("dim", `└─ ${truncateInline(activity, Math.max(10, w - 12))}`)}`, w));
			}
		}
		return lines;
	}
}

export function syncSubagentWidget(ctx: ExtensionContext, coordinator: SubagentCoordinator): void {
	if (!ctx.hasUI) return;
	const { running, waiting, queued } = coordinator.getActiveCounts();
	if (running + waiting + queued === 0) {
		ctx.ui.setWidget(WIDGET_KEY, undefined);
		return;
	}
	if (ctx.mode === "rpc") {
		ctx.ui.setWidget(WIDGET_KEY, renderPlainWidgetLines(coordinator));
		return;
	}
	ctx.ui.setWidget(WIDGET_KEY, (tui, theme) =>
		new SubagentWidgetComponent({ coordinator, theme, requestRender: () => tui.requestRender() }),
	);
}

export function clearSubagentWidget(ctx: ExtensionContext): void {
	if (ctx.hasUI) ctx.ui.setWidget(WIDGET_KEY, undefined);
}

type ViewerMode =
	| { kind: "switcher" }
	| { kind: "session"; targetId: SubagentId; scrollOffset: number; followBottom: boolean }
	| { kind: "steer"; targetId: SubagentId; buffer: string };

export interface MainSessionSummary {
	name?: string;
	model?: string;
	thinking?: string;
	idle: boolean;
}

export interface SubagentViewerOptions {
	coordinator: SubagentCoordinator;
	rootOwner: Extract<OwnerContext, { kind: "root" }>;
	theme: Theme;
	getMainSummary?: () => MainSessionSummary;
	getViewportRows?: () => number;
	requestRender: () => void;
	done: () => void;
}

export class SubagentViewerComponent implements Component {
	private mode: ViewerMode = { kind: "switcher" };
	private selected: SwitcherSelection = MAIN_SENTINEL;
	private expandTools = false;
	private showThinking = true;
	private readonly ticker: SpinnerTicker;
	private notice = "";
	private disposed = false;
	private unsubscribe: (() => void) | undefined;
	private readonly coordinator: SubagentCoordinator;
	private readonly rootOwner: Extract<OwnerContext, { kind: "root" }>;
	private readonly theme: Theme;
	private readonly markdownTheme: MarkdownTheme;
	private readonly renderCache = new PiSessionRenderCache();
	private readonly border: DynamicBorder;
	private readonly getMainSummary: () => MainSessionSummary;
	private readonly getViewportRows: () => number;
	private readonly requestRender: () => void;
	private readonly done: () => void;

	constructor(options: SubagentViewerOptions) {
		this.coordinator = options.coordinator;
		this.rootOwner = options.rootOwner;
		this.theme = options.theme;
		this.markdownTheme = buildNativeMarkdownTheme(options.theme);
		this.border = new DynamicBorder((s) => this.theme.fg("border", s));
		this.getMainSummary = options.getMainSummary ?? (() => ({ idle: true }));
		this.getViewportRows = options.getViewportRows ?? (() => process.stdout.rows ?? 32);
		this.requestRender = options.requestRender;
		this.done = options.done;
		this.ticker = new SpinnerTicker(() => this.safeRender());
		this.unsubscribe = this.coordinator.subscribe(() => {
			this.syncTimer();
			this.safeRender();
		});
		this.syncTimer();
	}

	private syncTimer(): void {
		const { running, waiting, queued } = this.coordinator.getActiveCounts();
		this.ticker.sync(running + waiting + queued > 0, running ? 120 : 1000);
	}

	dispose(): void {
		this.disposed = true;
		this.ticker.dispose();
		this.unsubscribe?.();
		this.unsubscribe = undefined;
	}

	invalidate(): void {
		this.border.invalidate();
		this.renderCache.clear();
	}

	private safeRender(): void {
		if (!this.disposed) this.requestRender();
	}

	private viewportHeight(): number {
		return Math.max(8, Math.min(this.getViewportRows() - 9, 44));
	}

	private runAction(promise: Promise<string>): void {
		void promise
			.then((msg) => {
				if (this.disposed) return;
				this.notice = msg;
				this.safeRender();
			})
			.catch((err) => {
				if (this.disposed) return;
				this.notice = err instanceof Error ? err.message : String(err);
				this.safeRender();
			});
	}

	private requestStop(targetId: SubagentId): void {
		this.runAction(this.coordinator.stop({ owner: this.rootOwner, id: targetId }).then(() => `Cancelled ${targetId}`));
	}

	private requestSend(targetId: SubagentId, text: string): void {
		this.runAction(
			this.coordinator
				.message({ owner: this.rootOwner, id: targetId, text })
				.then((res) => `Sent (${res.action}) to ${targetId}`),
		);
	}

	private close(): void {
		this.dispose();
		this.done();
	}

	handleInput(data: string): void {
		this.notice = "";
		if (this.mode.kind === "steer") this.handleSteerInput(this.mode, data);
		else if (this.mode.kind === "session") this.handleSessionInput(this.mode, data);
		else this.handleSwitcherInput(data);
	}

	private handleSteerInput(mode: Extract<ViewerMode, { kind: "steer" }>, data: string): void {
		if (matchesKey(data, "escape") || matchesKey(data, "return")) {
			const text = matchesKey(data, "return") ? mode.buffer.trim() : "";
			this.mode = { kind: "session", targetId: mode.targetId, scrollOffset: Number.MAX_SAFE_INTEGER, followBottom: true };
			if (text) this.requestSend(mode.targetId, text);
			this.safeRender();
			return;
		}
		if (matchesKey(data, "backspace")) {
			this.mode = { ...mode, buffer: deleteLastGrapheme(mode.buffer) };
			this.safeRender();
			return;
		}
		const text = decodeTextInput(data);
		if (text) {
			this.mode = { ...mode, buffer: mode.buffer + text };
			this.safeRender();
		}
	}

	private handleSessionInput(mode: Extract<ViewerMode, { kind: "session" }>, data: string): void {
		const key = decodeShortcutKey(data);
		if (matchesKey(data, "shift+left") || matchesKey(data, "tab") || matchesKey(data, "escape") || key === "b") {
			this.selected = mode.targetId;
			this.mode = { kind: "switcher" };
			this.safeRender();
			return;
		}
		if (key === "q") return this.close();
		if (matchesKey(data, "ctrl+o") || key === "o") {
			this.expandTools = !this.expandTools;
			return this.safeRender();
		}
		if (matchesKey(data, "ctrl+t") || key === "t") {
			this.showThinking = !this.showThinking;
			return this.safeRender();
		}
		const pageStep = Math.max(4, Math.floor(this.viewportHeight() / 2));
		if (matchesKey(data, "up") || key === "k") {
			this.mode = { ...mode, scrollOffset: Math.max(0, mode.scrollOffset - 1), followBottom: false };
			return this.safeRender();
		}
		if (matchesKey(data, "down") || key === "j") {
			this.mode = { ...mode, scrollOffset: mode.scrollOffset + 1 };
			return this.safeRender();
		}
		if (matchesKey(data, "pageUp") || matchesKey(data, "ctrl+u")) {
			this.mode = { ...mode, scrollOffset: Math.max(0, mode.scrollOffset - pageStep), followBottom: false };
			return this.safeRender();
		}
		if (matchesKey(data, "pageDown") || matchesKey(data, "ctrl+d")) {
			this.mode = { ...mode, scrollOffset: mode.scrollOffset + pageStep };
			return this.safeRender();
		}
		if (matchesKey(data, "home") || key === "g") {
			this.mode = { ...mode, scrollOffset: 0, followBottom: false };
			return this.safeRender();
		}
		if (matchesKey(data, "end") || key === "G") {
			this.mode = { ...mode, scrollOffset: Number.MAX_SAFE_INTEGER, followBottom: true };
			return this.safeRender();
		}
		if (key === "[" || key === "]") {
			const records = sortTreeOrder(this.coordinator.list());
			const idx = records.findIndex((r) => r.id === mode.targetId);
			if (idx >= 0 && records.length > 1) {
				const next = records[(idx + (key === "[" ? -1 : 1) + records.length) % records.length];
				this.selected = next.id;
				this.mode = { kind: "session", targetId: next.id, scrollOffset: Number.MAX_SAFE_INTEGER, followBottom: true };
				this.safeRender();
			}
			return;
		}
		if (key === "m" || key === "i") {
			this.mode = { kind: "steer", targetId: mode.targetId, buffer: "" };
			return this.safeRender();
		}
		if (key === "x") this.requestStop(mode.targetId);
	}

	private handleSwitcherInput(data: string): void {
		const key = decodeShortcutKey(data);
		if (matchesKey(data, "escape") || matchesKey(data, "shift+left") || key === "q") return this.close();
		const records = sortTreeOrder(this.coordinator.list());
		const ids: SwitcherSelection[] = [MAIN_SENTINEL, ...records.map((r) => r.id)];
		const selectedIndex = Math.max(0, ids.indexOf(this.selected));
		this.selected = ids[selectedIndex];

		if (matchesKey(data, "up") || key === "k") {
			this.selected = ids[Math.max(0, selectedIndex - 1)];
			return this.safeRender();
		}
		if (matchesKey(data, "down") || key === "j") {
			this.selected = ids[Math.min(ids.length - 1, selectedIndex + 1)];
			return this.safeRender();
		}
		const currentId = ids[selectedIndex];
		if (matchesKey(data, "return")) {
			if (currentId === MAIN_SENTINEL) return this.close();
			this.mode = { kind: "session", targetId: currentId, scrollOffset: Number.MAX_SAFE_INTEGER, followBottom: true };
			return this.safeRender();
		}
		if (currentId === MAIN_SENTINEL) return;
		if (key === "m" || key === "i") {
			this.mode = { kind: "steer", targetId: currentId, buffer: "" };
			return this.safeRender();
		}
		if (key === "x") this.requestStop(currentId);
	}

	render(width: number): string[] {
		const w = Math.max(1, width);
		const borderLine = this.border.render(w)[0];
		return this.mode.kind === "switcher" ? this.renderSwitcher(w, borderLine) : this.renderSessionView(w, borderLine, this.mode);
	}

	private renderSwitcher(w: number, borderLine: string): string[] {
		const records = sortTreeOrder(this.coordinator.list());
		const ids: SwitcherSelection[] = [MAIN_SENTINEL, ...records.map((r) => r.id)];
		const selectedIndex = Math.max(0, ids.indexOf(this.selected));
		this.selected = ids[selectedIndex];
		const { running, waiting, queued } = this.coordinator.getActiveCounts();
		const activeTotal = running + waiting + queued;
		const countSummary = activeTotal > 0 ? `${activeTotal} active · ${records.length} subagents` : `${records.length} subagents`;

		const main = this.getMainSummary();
		const mainSelected = selectedIndex === 0;
		const mainMeta = [main.idle ? "ready" : "working", shortModelLabel(main.model), main.thinking].filter(Boolean).join(" · ");
		const mainTitle = main.name ? `  ${this.theme.fg("muted", truncateInline(main.name, Math.max(10, w - 36)))}` : "";
		const lines: string[] = [
			borderLine,
			truncateToWidth(`${this.theme.bold("Agents")} ${this.theme.fg("dim", `(${countSummary})`)}`, w),
			"",
			truncateToWidth(
				`${mainSelected ? this.theme.fg("accent", "→ ") : "  "}${main.idle ? this.theme.fg("success", "●") : this.theme.fg("accent", SPINNER_FRAMES[this.ticker.frame])} ${mainSelected ? this.theme.fg("accent", "main") : this.theme.bold("main")} ${this.theme.fg("dim", `(${mainMeta})`)}${mainTitle}`,
				w,
			),
		];

		const now = Date.now();
		if (records.length === 0) {
			lines.push(truncateToWidth(this.theme.fg("dim", "  No subagents started yet."), w));
		} else {
			for (let i = 0; i < records.length; i += 1) {
				const rec = records[i];
				const selected = selectedIndex === i + 1;
				const indent = rec.depth > 1 ? "  ".repeat(rec.depth - 1) : "";
				const glyph = this.theme.fg(statusColor(rec.status), statusGlyph(rec.status, this.ticker.frame));
				lines.push(
					truncateToWidth(
						`${selected ? this.theme.fg("accent", "→ ") : "  "}${indent}${glyph} ${selected ? this.theme.fg("accent", rec.id) : rec.id} ${this.theme.fg("dim", `(${formatRecordMeta(this.coordinator, rec, now)})`)}  ${this.theme.fg("muted", truncateInline(rec.task, Math.max(8, w - 38)))}`,
						w,
					),
				);
				if (!isTerminalStatus(rec.status)) {
					const activity = activeActivityFor(this.coordinator, rec);
					if (activity) {
						lines.push(truncateToWidth(`    ${indent}${this.theme.fg("dim", `└─ ${truncateInline(activity, Math.max(10, w - 12))}`)}`, w));
					}
				}
			}
		}

		lines.push("");
		if (this.notice) lines.push(truncateToWidth(this.theme.fg("accent", this.notice), w));
		lines.push(truncateToWidth(this.theme.fg("dim", "↑/↓ select · enter open · m steer/continue · x stop · esc close"), w));
		lines.push(borderLine);
		return lines;
	}

	private renderSessionView(
		w: number,
		borderLine: string,
		mode: Extract<ViewerMode, { kind: "session" | "steer" }>,
	): string[] {
		const target = this.coordinator.store.get(mode.targetId);
		if (!target) {
			this.mode = { kind: "switcher" };
			return this.renderSwitcher(w, borderLine);
		}
		const rendered = this.renderCache.render({
			id: target.id,
			version: this.coordinator.getMessageVersion(target.id),
			messages: this.coordinator.getSessionMessages(target.id),
			theme: this.theme,
			markdownTheme: this.markdownTheme,
			width: w,
			expandTools: this.expandTools,
			showThinking: this.showThinking,
		});
		const maxVisible = this.viewportHeight();
		const maxOffset = Math.max(0, rendered.length - maxVisible);
		let offset = maxOffset;
		let isFollowing = true;
		if (mode.kind === "session") {
			if (mode.followBottom || mode.scrollOffset >= maxOffset) {
				if (!mode.followBottom || mode.scrollOffset !== maxOffset) {
					this.mode = { ...mode, scrollOffset: maxOffset, followBottom: true };
				}
			} else {
				offset = Math.max(0, Math.min(mode.scrollOffset, maxOffset));
				isFollowing = false;
			}
		}

		const badge =
			isFollowing && !isTerminalStatus(target.status)
				? this.theme.fg("accent", "LIVE")
				: maxOffset === 0
					? this.theme.fg("dim", "100%")
					: this.theme.fg("dim", `${Math.round(((offset + maxVisible) / rendered.length) * 100)}%`);
		const glyph = this.theme.fg(statusColor(target.status), statusGlyph(target.status, this.ticker.frame));
		const lines = [
			borderLine,
			truncateToWidth(`${glyph} ${this.theme.bold(target.id)} ${this.theme.fg("dim", `(${target.status} · ${formatRecordMeta(this.coordinator, target, Date.now())})`)}  ${badge}`, w),
			"",
			...rendered.slice(offset, offset + maxVisible),
			"",
		];
		if (mode.kind === "steer") {
			lines.push(truncateToWidth(`${this.theme.fg("accent", "> ")}${mode.buffer}█`, w));
			lines.push(truncateToWidth(this.theme.fg("dim", "enter send · esc cancel"), w));
		} else {
			if (this.notice) lines.push(truncateToWidth(this.theme.fg("accent", this.notice), w));
			lines.push(
				truncateToWidth(
					this.theme.fg("dim", "shift+left agents · [/] switch · ↑/↓/pgup/pgdn scroll · ctrl+o tools · ctrl+t thinking · m message · x stop · q main"),
					w,
				),
			);
		}
		lines.push(borderLine);
		return lines;
	}
}

export interface RegisterSubagentUIOptions {
	pi: ExtensionAPI;
	getCoordinator: () => SubagentCoordinator | undefined;
	getRootOwner: () => Extract<OwnerContext, { kind: "root" }> | undefined;
	getSidebarController?: () => SubagentsSidebarController | undefined;
	ensureSidebarAttached?: (ctx: ExtensionContext) => void;
	configOverride?: Partial<SubagentsConfig>;
}

function buildValuesList(presets: readonly string[], current: number): string[] {
	const currentStr = String(current);
	return presets.includes(currentStr) ? [...presets] : [...presets, currentStr].sort((a, b) => Number(a) - Number(b));
}

function parseSettingsCommandArgs(args: string):
	| { kind: "open" }
	| { kind: "reset"; scope: ConfigScope }
	| { kind: "set"; scope: ConfigScope; patch: Partial<SubagentsConfig> }
	| { kind: "error"; message: string } {
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	let scope: ConfigScope = "global";
	const positional: string[] = [];
	for (const token of tokens) {
		if (token === "--project" || token === "project") scope = "project";
		else if (token === "--global" || token === "global") scope = "global";
		else positional.push(token);
	}
	if (positional.length === 0) return { kind: "open" };
	const key = positional[0].toLowerCase();
	if (key === "reset") return { kind: "reset", scope };
	const rawValue = positional[1];
	if (!rawValue) {
		return {
			kind: "error",
			message: `Usage: /subagents [maxConcurrency <1-${MAX_CONCURRENCY_LIMIT}> | maxDepth <1-${MAX_DEPTH_LIMIT}> | reset] [--global|--project]`,
		};
	}
	if (key === "maxconcurrency" || key === "concurrency" || key === "max") {
		const parsed = parseBoundedInt(rawValue, MAX_CONCURRENCY_LIMIT);
		return parsed === undefined
			? { kind: "error", message: `maxConcurrency must be an integer between 1 and ${MAX_CONCURRENCY_LIMIT}.` }
			: { kind: "set", scope, patch: { maxConcurrency: parsed } };
	}
	if (key === "maxdepth" || key === "depth") {
		const parsed = parseBoundedInt(rawValue, MAX_DEPTH_LIMIT);
		return parsed === undefined
			? { kind: "error", message: `maxDepth must be an integer between 1 and ${MAX_DEPTH_LIMIT}.` }
			: { kind: "set", scope, patch: { maxDepth: parsed } };
	}
	return { kind: "error", message: `Unknown setting "${positional[0]}". Use maxConcurrency, maxDepth, or reset.` };
}

class SubagentSettingsPanel extends Container {
	private scope: ConfigScope = "global";
	private readonly list: SettingsList;
	private readonly coordinator: SubagentCoordinator;
	private readonly ctx: ExtensionContext;
	private readonly configOverride?: Partial<SubagentsConfig>;
	private readonly requestRender: () => void;

	constructor(options: {
		coordinator: SubagentCoordinator;
		ctx: ExtensionContext;
		theme: Theme;
		configOverride?: Partial<SubagentsConfig>;
		requestRender: () => void;
		done: () => void;
	}) {
		super();
		this.coordinator = options.coordinator;
		this.ctx = options.ctx;
		this.configOverride = options.configOverride;
		this.requestRender = options.requestRender;

		const borderColor = (str: string) => options.theme.fg("border", str);
		this.addChild(new DynamicBorder(borderColor));
		this.list = new SettingsList(
			this.buildItems(),
			10,
			buildNativeSettingsListTheme(options.theme),
			(id, value) => this.handleSettingChange(id, value),
			() => options.done(),
			{ enableSearch: true },
		);
		this.addChild(this.list);
		this.addChild(new DynamicBorder(borderColor));
	}

	private buildItems(): SettingItem[] {
		const canUseProject = this.ctx.isProjectTrusted();
		const cfg = this.coordinator.config;
		return [
			{
				id: "scope",
				label: "Save target",
				description: canUseProject
					? "Where changes are written (global ~/.pi/agent/subagents.json or project .pi/subagents.json)"
					: "Project is untrusted; saving to global ~/.pi/agent/subagents.json",
				currentValue: this.scope,
				values: canUseProject ? ["global", "project"] : ["global"],
			},
			{
				id: "maxConcurrency",
				label: "Max concurrent subagents",
				description: `Maximum subagents running at once (default ${DEFAULT_CONFIG.maxConcurrency}, max ${MAX_CONCURRENCY_LIMIT}). Extra subagents queue.`,
				currentValue: String(cfg.maxConcurrency),
				values: buildValuesList(CONCURRENCY_PRESETS, cfg.maxConcurrency),
			},
			{
				id: "maxDepth",
				label: "Max nesting depth",
				description: `Levels of nested helpers (default ${DEFAULT_CONFIG.maxDepth}, max ${MAX_DEPTH_LIMIT}). 1 disables nesting.`,
				currentValue: String(cfg.maxDepth),
				values: buildValuesList(DEPTH_PRESETS, cfg.maxDepth),
			},
			{
				id: "reset",
				label: "Reset to defaults",
				description: `Reset maxConcurrency to ${DEFAULT_CONFIG.maxConcurrency} and maxDepth to ${DEFAULT_CONFIG.maxDepth}.`,
				currentValue: "press enter",
				values: ["press enter", "reset"],
			},
		];
	}

	private applyPatch(patch: Partial<SubagentsConfig>): void {
		saveConfig({ scope: this.scope, cwd: this.ctx.cwd, patch });
		const reloaded = loadConfig({ cwd: this.ctx.cwd, projectTrusted: this.ctx.isProjectTrusted(), override: this.configOverride });
		this.coordinator.updateConfig(reloaded);
		this.list.updateValue("maxConcurrency", String(reloaded.maxConcurrency));
		this.list.updateValue("maxDepth", String(reloaded.maxDepth));
		this.list.updateValue("reset", "press enter");
		this.requestRender();
	}

	private handleSettingChange(id: string, value: string): void {
		if (id === "scope") {
			this.scope = value === "project" && this.ctx.isProjectTrusted() ? "project" : "global";
			this.list.updateValue("scope", this.scope);
			this.requestRender();
		} else if (id === "maxConcurrency") {
			const parsed = parseBoundedInt(value, MAX_CONCURRENCY_LIMIT);
			if (parsed !== undefined) this.applyPatch({ maxConcurrency: parsed });
		} else if (id === "maxDepth") {
			const parsed = parseBoundedInt(value, MAX_DEPTH_LIMIT);
			if (parsed !== undefined) this.applyPatch({ maxDepth: parsed });
		} else if (id === "reset") {
			this.applyPatch({ maxConcurrency: DEFAULT_CONFIG.maxConcurrency, maxDepth: DEFAULT_CONFIG.maxDepth });
		}
	}

	handleInput(data: string): void {
		this.list.handleInput(data);
	}
}

export function registerSubagentUI(options: RegisterSubagentUIOptions): void {
	const { pi, getCoordinator, getRootOwner, getSidebarController, ensureSidebarAttached, configOverride } = options;

	const openViewer = async (ctx: ExtensionContext) => {
		const coordinator = getCoordinator();
		const rootOwner = getRootOwner();
		if (!coordinator || !rootOwner) {
			ctx.ui.notify("Subagent runtime is not ready.", "warning");
			return;
		}
		if (!ctx.hasUI || ctx.mode === "rpc") {
			const list = coordinator.list();
			ctx.ui.notify(
				list.length === 0 ? "No subagents." : list.map((r) => `${r.id} [${r.status}] ${truncateInline(r.task, 60)}`).join("\n"),
				"info",
			);
			return;
		}
		ensureSidebarAttached?.(ctx);
		if (getSidebarController?.()?.toggle()) return;
		await ctx.ui.custom<void>(
			(tui, theme, _kb, done) =>
				new SubagentViewerComponent({
					coordinator,
					rootOwner,
					theme,
					getMainSummary: () => ({
						name: pi.getSessionName(),
						model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
						thinking: ctx.thinkingLevel,
						idle: ctx.isIdle(),
					}),
					getViewportRows: () => tui.terminal.rows,
					requestRender: () => tui.requestRender(),
					done: () => done(undefined),
				}),
			{ overlay: true, overlayOptions: { width: "96%", maxHeight: "94%", anchor: "center" } },
		);
	};

	pi.registerCommand("agents", {
		description: "Open agent switcher to inspect running subagents, view transcripts, or steer them",
		handler: async (_args, ctx) => openViewer(ctx),
	});

	pi.registerCommand("subagents", {
		description: "Configure subagent settings (maxConcurrency, maxDepth)",
		getArgumentCompletions(argumentPrefix) {
			const trimmed = argumentPrefix.trimStart();
			if (trimmed.includes(" ")) return null;
			const lower = trimmed.toLowerCase();
			return [
				{ value: "maxConcurrency ", label: "maxConcurrency", description: `Max concurrent subagents (1-${MAX_CONCURRENCY_LIMIT})` },
				{ value: "maxDepth ", label: "maxDepth", description: `Max nesting depth (1-${MAX_DEPTH_LIMIT})` },
				{ value: "reset", label: "reset", description: "Reset settings to defaults" },
			].filter((c) => c.label.toLowerCase().startsWith(lower));
		},
		async handler(args, ctx) {
			const coordinator = getCoordinator();
			if (!coordinator) return ctx.ui.notify("Subagent runtime is not ready.", "warning");
			const parsed = parseSettingsCommandArgs(args);
			if (parsed.kind === "error") return ctx.ui.notify(parsed.message, "error");
			if (parsed.kind === "set" || parsed.kind === "reset") {
				if (parsed.scope === "project" && !ctx.isProjectTrusted()) {
					return ctx.ui.notify("Project is untrusted; omit --project to save globally.", "warning");
				}
				const patch =
					parsed.kind === "reset"
						? { maxConcurrency: DEFAULT_CONFIG.maxConcurrency, maxDepth: DEFAULT_CONFIG.maxDepth }
						: parsed.patch;
				const { path } = saveConfig({ scope: parsed.scope, cwd: ctx.cwd, patch });
				const reloaded = loadConfig({ cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted(), override: configOverride });
				coordinator.updateConfig(reloaded);
				return ctx.ui.notify(
					`Subagents config updated: maxConcurrency=${reloaded.maxConcurrency}, maxDepth=${reloaded.maxDepth} (${path})`,
					"info",
				);
			}
			if (!ctx.hasUI || ctx.mode === "rpc") {
				return ctx.ui.notify(
					`Subagents settings: maxConcurrency=${coordinator.config.maxConcurrency}, maxDepth=${coordinator.config.maxDepth}`,
					"info",
				);
			}
			await ctx.ui.custom<void>((tui, theme, _kb, done) =>
				new SubagentSettingsPanel({
					coordinator,
					ctx,
					theme,
					configOverride,
					requestRender: () => tui.requestRender(),
					done: () => done(undefined),
				}),
			);
		},
	});

	for (const shortcut of ["shift+left", "alt+a"] as const) {
		pi.registerShortcut(shortcut, { description: "Open agent switcher panel", handler: async (ctx) => openViewer(ctx) });
	}

	pi.registerMessageRenderer("subagent-update", (message, { expanded }, theme) => {
		const box = new Box(1, 0, (s) => theme.bg("customMessageBg", s));
		const content = typeof message.content === "string" ? message.content : "";
		const lines = content.split("\n");
		const preview =
			expanded || lines.length <= 8
				? content
				: `${lines.slice(0, 8).join("\n")}\n${theme.fg("dim", `… (${lines.length - 8} more lines)`)}`;
		box.addChild(new Text(preview, 0, 0));
		return box;
	});

	pi.registerMessageRenderer("subagent-recovery", (message, _options, theme) => {
		return new Text(theme.fg("warning", typeof message.content === "string" ? message.content : ""), 0, 0);
	});
}
