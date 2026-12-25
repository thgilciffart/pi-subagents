import {
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { contentText } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
	isSubagentId,
	parseParentSessionId,
	parseSubagentId,
	type ParentSessionId,
	type SubagentId,
	type SubagentRecord,
	type SubagentTranscriptEntry,
	ThinkingLevelSchema,
	type UnansweredToolCall,
	UnansweredToolCallSchema,
	WorktreeInfoSchema,
} from "./types.ts";
import { isWorktreeDirty } from "./worktrees.ts";

const BaseRecordSchemaProps = {
	id: Type.String({ minLength: 1 }),
	parentId: Type.Optional(Type.String({ minLength: 1 })),
	replyOwnerId: Type.Optional(Type.String({ minLength: 1 })),
	parentSessionId: Type.String({ minLength: 1 }),
	depth: Type.Integer({ minimum: 1 }),
	agent: Type.Optional(Type.String()),
	task: Type.String(),
	model: Type.Optional(Type.String()),
	thinkingLevel: Type.Optional(ThinkingLevelSchema),
	cwd: Type.String({ minLength: 1 }),
	worktree: Type.Optional(WorktreeInfoSchema),
	forkedFrom: Type.Optional(Type.String()),
	sessionFile: Type.String({ minLength: 1 }),
	createdAt: Type.Number(),
	updatedAt: Type.Number(),
	startedAt: Type.Optional(Type.Number()),
	lastActivity: Type.Optional(Type.String()),
	notified: Type.Boolean(),
};

const PersistedRecordSchema = Type.Union([
	Type.Object({ ...BaseRecordSchemaProps, status: Type.Literal("queued"), summary: Type.Optional(Type.String()) }),
	Type.Object({
		...BaseRecordSchemaProps,
		status: Type.Literal("running"),
		startedAt: Type.Number(),
		summary: Type.Optional(Type.String()),
	}),
	Type.Object({
		...BaseRecordSchemaProps,
		status: Type.Literal("waiting"),
		startedAt: Type.Number(),
		summary: Type.Optional(Type.String()),
	}),
	Type.Object({
		...BaseRecordSchemaProps,
		status: Type.Literal("completed"),
		finishedAt: Type.Number(),
		summary: Type.String(),
	}),
	Type.Object({
		...BaseRecordSchemaProps,
		status: Type.Literal("failed"),
		finishedAt: Type.Number(),
		error: Type.String(),
		summary: Type.Optional(Type.String()),
	}),
	Type.Object({
		...BaseRecordSchemaProps,
		status: Type.Literal("cancelled"),
		finishedAt: Type.Number(),
		summary: Type.Optional(Type.String()),
	}),
	Type.Object({
		...BaseRecordSchemaProps,
		status: Type.Literal("interrupted"),
		finishedAt: Type.Number(),
		summary: Type.Optional(Type.String()),
		unansweredToolCalls: Type.Optional(Type.Array(UnansweredToolCallSchema)),
	}),
]);

const PersistedIndexSchema = Type.Object({
	version: Type.Literal(1),
	parentSessionId: Type.String({ minLength: 1 }),
	counter: Type.Integer({ minimum: 0 }),
	pendingRecoveryIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
	records: Type.Array(PersistedRecordSchema),
});

interface PersistedIndexPayload {
	version: 1;
	parentSessionId: ParentSessionId;
	counter: number;
	pendingRecoveryIds: SubagentId[];
	records: SubagentRecord[];
}

export interface SessionInspection {
	messages: SubagentTranscriptEntry[];
	totalMessages: number;
	lastAssistantText?: string;
	lastActivity?: string;
	unansweredToolCalls: UnansweredToolCall[];
}

function isContainedPath(options: { rootDir: string; candidatePath: string }): boolean {
	const rel = relative(resolve(options.rootDir), resolve(options.candidatePath));
	return rel.length > 0 && !rel.startsWith("..") && !rel.includes("..");
}

function scanMaxDiskCounter(rootDir: string): number {
	if (!existsSync(rootDir)) return 0;
	let maxCounter = 0;
	try {
		for (const entry of readdirSync(rootDir)) {
			if (!entry.endsWith(".jsonl")) continue;
			const stem = basename(entry, ".jsonl");
			const match = /-(\d+)$/.exec(stem);
			if (match) {
				const num = Number.parseInt(match[1], 10);
				if (Number.isSafeInteger(num) && num > maxCounter) {
					maxCounter = num;
				}
			}
		}
	} catch {
		return maxCounter;
	}
	return maxCounter;
}

function atomicWriteJson(options: { targetPath: string; content: string; durable: boolean }): void {
	const dir = dirname(options.targetPath);
	if (!existsSync(dir)) {
		mkdirSync(dir, { recursive: true });
	}
	const tempPath = `${options.targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	let fd: number | undefined;
	try {
		fd = openSync(tempPath, "wx", 0o600);
		writeSync(fd, options.content, undefined, "utf8");
		if (options.durable) {
			fsyncSync(fd);
		}
		closeSync(fd);
		fd = undefined;
		renameSync(tempPath, options.targetPath);
	} catch (err) {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {}
		}
		if (existsSync(tempPath)) {
			try {
				unlinkSync(tempPath);
			} catch {}
		}
		throw err;
	}
}

export class SubagentStore {
	readonly rootDir: string;
	readonly worktreeRootDir: string;
	readonly indexPath: string;
	readonly parentSessionId: ParentSessionId;
	private readonly ephemeral: boolean;
	private counter = 0;
	private stateVersion = 0;
	private pendingRecoveryIds = new Set<SubagentId>();
	private readonly records = new Map<SubagentId, SubagentRecord>();

	get version(): number {
		return this.stateVersion;
	}

	constructor(options: { parentSessionFile?: string; parentSessionId: string }) {
		this.parentSessionId = parseParentSessionId(options.parentSessionId);
		if (options.parentSessionFile) {
			this.rootDir = join(dirname(options.parentSessionFile), ".subagents", this.parentSessionId);
			this.worktreeRootDir = join(this.rootDir, "worktrees");
			this.ephemeral = false;
		} else {
			this.rootDir = mkdtempSync(join(tmpdir(), `pi-subagents-${this.parentSessionId}-`));
			this.worktreeRootDir = join(tmpdir(), "pi-subagents-worktrees", this.parentSessionId);
			this.ephemeral = true;
		}
		this.indexPath = join(this.rootDir, "index.json");
		this.load();
	}

	private dirEnsured = false;

	private ensureDir(): void {
		if (this.dirEnsured) return;
		if (!existsSync(this.rootDir)) {
			mkdirSync(this.rootDir, { recursive: true });
		}
		this.dirEnsured = true;
	}

	private persistSnapshot(
		records: Iterable<SubagentRecord>,
		counter: number,
		pendingRecoveryIds: Iterable<SubagentId>,
	): void {
		this.ensureDir();
		const payload: PersistedIndexPayload = {
			version: 1,
			parentSessionId: this.parentSessionId,
			counter,
			pendingRecoveryIds: [...pendingRecoveryIds],
			records: [...records],
		};
		atomicWriteJson({ targetPath: this.indexPath, content: `${JSON.stringify(payload)}\n`, durable: !this.ephemeral });
	}

	private load(): void {
		const diskCounter = scanMaxDiskCounter(this.rootDir);
		this.counter = diskCounter;
		if (!existsSync(this.indexPath)) return;

		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(this.indexPath, "utf8"));
		} catch {
			return;
		}

		if (!Value.Check(PersistedIndexSchema, parsed) || parsed.parentSessionId !== this.parentSessionId) {
			return;
		}

		this.counter = Math.max(parsed.counter, diskCounter);
		for (const raw of parsed.records) {
			if (
				!isSubagentId(raw.id) ||
				(raw.parentId !== undefined && !isSubagentId(raw.parentId)) ||
				(raw.replyOwnerId !== undefined && !isSubagentId(raw.replyOwnerId)) ||
				raw.parentSessionId !== this.parentSessionId
			) {
				continue;
			}
			const sessionFile = join(this.rootDir, `${raw.id}.jsonl`);
			if (!isContainedPath({ rootDir: this.rootDir, candidatePath: sessionFile })) continue;

			const record: SubagentRecord = {
				...raw,
				id: raw.id,
				parentId: raw.parentId,
				replyOwnerId: raw.replyOwnerId,
				parentSessionId: this.parentSessionId,
				sessionFile,
			};
			this.records.set(record.id, record);
		}
		for (const rawId of parsed.pendingRecoveryIds ?? []) {
			if (isSubagentId(rawId) && this.records.has(rawId)) {
				this.pendingRecoveryIds.add(rawId);
			}
		}
	}

	nextId(prefix?: string): SubagentId {
		const clean = prefix
			? prefix
					.toLowerCase()
					.replace(/[^a-z0-9]+/g, "-")
					.replace(/^-+|-+$/g, "")
					.slice(0, 18)
			: "sa";
		const stem = clean || "sa";
		while (true) {
			this.counter += 1;
			const candidate = parseSubagentId(`${stem}-${this.counter}`);
			const candidateFile = join(this.rootDir, `${candidate}.jsonl`);
			if (!this.records.has(candidate) && !existsSync(candidateFile)) {
				return candidate;
			}
		}
	}

	sessionFileFor(id: SubagentId): string {
		this.ensureDir();
		const path = join(this.rootDir, `${id}.jsonl`);
		if (!isContainedPath({ rootDir: this.rootDir, candidatePath: path })) {
			throw new Error(`Session path escaped store root for "${id}".`);
		}
		return path;
	}

	worktreeDirFor(id: SubagentId): string {
		if (!existsSync(this.worktreeRootDir)) {
			mkdirSync(this.worktreeRootDir, { recursive: true });
		}
		const path = join(this.worktreeRootDir, id);
		if (!isContainedPath({ rootDir: this.worktreeRootDir, candidatePath: path })) {
			throw new Error(`Worktree path escaped root for "${id}".`);
		}
		return path;
	}

	get(id: SubagentId): SubagentRecord | undefined {
		return this.records.get(id);
	}

	list(): SubagentRecord[] {
		return [...this.records.values()];
	}

	listByParent(parentId: SubagentId | undefined): SubagentRecord[] {
		return [...this.records.values()].filter((r) => r.parentId === parentId);
	}

	private persistWithOverrides(overrides: ReadonlyMap<SubagentId, SubagentRecord>): void {
		const snapshot: SubagentRecord[] = [];
		for (const [id, cur] of this.records) {
			snapshot.push(overrides.get(id) ?? cur);
		}
		for (const [id, rec] of overrides) {
			if (!this.records.has(id)) snapshot.push(rec);
		}
		this.persistSnapshot(snapshot, this.counter, this.pendingRecoveryIds);
		for (const [id, rec] of overrides) {
			this.records.set(id, rec);
		}
		this.stateVersion += 1;
	}

	put(record: SubagentRecord): void {
		this.persistWithOverrides(new Map([[record.id, record]]));
	}

	replace(id: SubagentId, transform: (current: SubagentRecord) => SubagentRecord): SubagentRecord | undefined {
		const existing = this.records.get(id);
		if (!existing) return undefined;
		const next = transform(existing);
		if (next.id !== id) {
			throw new Error(`Cannot change record id from "${id}" to "${next.id}".`);
		}
		this.persistWithOverrides(new Map([[id, next]]));
		return next;
	}

	updateTransient(
		id: SubagentId,
		transform: (current: SubagentRecord) => SubagentRecord,
	): SubagentRecord | undefined {
		const existing = this.records.get(id);
		if (!existing) return undefined;
		const next = transform(existing);
		if (next.id !== id) {
			throw new Error(`Cannot change record id from "${id}" to "${next.id}".`);
		}
		this.records.set(id, next);
		this.stateVersion += 1;
		return next;
	}

	batchReplace(
		updates: ReadonlyArray<{ id: SubagentId; transform: (current: SubagentRecord) => SubagentRecord }>,
	): SubagentRecord[] {
		if (updates.length === 0) return [];
		const overrides = new Map<SubagentId, SubagentRecord>();
		const updated: SubagentRecord[] = [];
		for (const item of updates) {
			const existing = overrides.get(item.id) ?? this.records.get(item.id);
			if (!existing) continue;
			const next = item.transform(existing);
			if (next.id !== item.id) {
				throw new Error(`Cannot change record id from "${item.id}" to "${next.id}".`);
			}
			overrides.set(item.id, next);
			updated.push(next);
		}
		if (overrides.size > 0) this.persistWithOverrides(overrides);
		return updated;
	}

	recoverInterrupted(): SubagentRecord[] {
		const now = Date.now();
		const nextRecords = new Map(this.records);
		const nextPending = new Set(this.pendingRecoveryIds);
		let changed = false;

		for (const rec of this.records.values()) {
			if (rec.status === "running" || rec.status === "queued" || rec.status === "waiting") {
				const inspection = inspectSessionFile(rec.sessionFile);
				const updated: SubagentRecord = {
					...rec,
					status: "interrupted",
					finishedAt: now,
					updatedAt: now,
					lastActivity: inspection.lastActivity ?? rec.lastActivity ?? "interrupted before first output",
					summary: inspection.lastAssistantText ?? rec.summary,
					unansweredToolCalls:
						inspection.unansweredToolCalls.length > 0 ? inspection.unansweredToolCalls : undefined,
				};
				nextRecords.set(rec.id, updated);
				nextPending.add(rec.id);
				changed = true;
			}
		}

		if (changed) {
			this.persistSnapshot(nextRecords.values(), this.counter, nextPending);
			for (const [id, rec] of nextRecords) {
				this.records.set(id, rec);
			}
			this.pendingRecoveryIds = nextPending;
		}

		const pending: SubagentRecord[] = [];
		for (const id of this.pendingRecoveryIds) {
			const rec = this.records.get(id);
			if (rec && rec.status === "interrupted") {
				pending.push(rec);
			}
		}
		return pending;
	}

	acknowledgeRecovery(): void {
		if (this.pendingRecoveryIds.size === 0) return;
		const empty = new Set<SubagentId>();
		this.persistSnapshot(this.records.values(), this.counter, empty);
		this.pendingRecoveryIds = empty;
	}

	cleanupIfEphemeral(): void {
		if (!this.ephemeral) return;
		if (existsSync(this.rootDir)) {
			try {
				rmSync(this.rootDir, { recursive: true, force: true });
			} catch {}
		}
		const hasDirtyWorktree = [...this.records.values()].some(
			(rec) => rec.worktree !== undefined && isWorktreeDirty(rec.worktree),
		);
		if (!hasDirtyWorktree && existsSync(this.worktreeRootDir)) {
			try {
				rmSync(this.worktreeRootDir, { recursive: true, force: true });
			} catch {}
		}
	}
}

function extractMessageText(content: string | readonly { type: string; text?: string }[]): string {
	if (typeof content === "string") return content.trim();
	const parts: string[] = [];
	for (const block of content) {
		if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
			parts.push(block.text);
		}
	}
	return parts.join("\n").trim();
}

export function inspectMessages(rawMessages: readonly AgentMessage[]): SessionInspection {
	const entries: SubagentTranscriptEntry[] = [];
	let trailingPendingCalls = new Map<string, UnansweredToolCall>();
	let lastAssistantText: string | undefined;
	let lastActivity: string | undefined;

	for (const msg of rawMessages) {
		switch (msg.role) {
			case "user": {
				const text = extractMessageText(msg.content);
				trailingPendingCalls = new Map();
				entries.push({ role: "user", text, timestamp: msg.timestamp });
				if (text) lastActivity = `user: ${truncateInline(text, 80)}`;
				break;
			}
			case "assistant": {
				const text = contentText(msg.content).trim();
				const calls: UnansweredToolCall[] = [];
				for (const block of msg.content) {
					if (block.type === "toolCall") {
						calls.push({ id: block.id, name: block.name });
					}
				}
				trailingPendingCalls = new Map(calls.map((c) => [c.id, c]));
				if (text) {
					lastAssistantText = text;
					lastActivity = `assistant: ${truncateInline(text, 80)}`;
				}
				if (calls.length > 0) {
					lastActivity = `tool: ${calls.map((c) => c.name).join(", ")}`;
				}
				entries.push({
					role: "assistant",
					text,
					toolCalls: calls.length > 0 ? calls.map((c) => c.name) : undefined,
					timestamp: msg.timestamp,
				});
				break;
			}
			case "toolResult": {
				trailingPendingCalls.delete(msg.toolCallId);
				const text = extractMessageText(msg.content);
				entries.push({
					role: "toolResult",
					text,
					toolName: msg.toolName,
					isError: msg.isError,
					timestamp: msg.timestamp,
				});
				lastActivity = `${msg.isError ? "tool error" : "tool result"}: ${msg.toolName}`;
				break;
			}
			case "custom": {
				const text = extractMessageText(msg.content);
				entries.push({ role: "custom", text, timestamp: msg.timestamp });
				break;
			}
			case "bashExecution": {
				const text = `$ ${msg.command}\n${msg.output}`.trim();
				entries.push({ role: "custom", text, timestamp: msg.timestamp });
				break;
			}
			case "branchSummary":
			case "compactionSummary": {
				entries.push({ role: "custom", text: msg.summary, timestamp: msg.timestamp });
				break;
			}
			case "system":
				break;
			default: {
				const _exhaustive: never = msg;
				void _exhaustive;
			}
		}
	}

	return {
		messages: entries,
		totalMessages: entries.length,
		lastAssistantText,
		lastActivity,
		unansweredToolCalls: [...trailingPendingCalls.values()],
	};
}

export function inspectSessionFile(sessionFile: string): SessionInspection {
	if (!existsSync(sessionFile)) {
		return {
			messages: [],
			totalMessages: 0,
			unansweredToolCalls: [],
		};
	}
	try {
		const sm = SessionManager.open(sessionFile, dirname(sessionFile));
		const ctx = sm.buildSessionContext();
		return inspectMessages(ctx.messages);
	} catch {
		return {
			messages: [],
			totalMessages: 0,
			unansweredToolCalls: [],
		};
	}
}

export function repairOrphanedToolCalls(sessionManager: SessionManager): UnansweredToolCall[] {
	const ctx = sessionManager.buildSessionContext();
	const inspection = inspectMessages(ctx.messages);
	if (inspection.unansweredToolCalls.length === 0) return [];
	const now = Date.now();
	for (const call of inspection.unansweredToolCalls) {
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [
				{
					type: "text",
					text: "Interrupted before this tool finished. Check any side effects before retrying.",
				},
			],
			isError: true,
			timestamp: now,
		});
	}
	return inspection.unansweredToolCalls;
}

function selectForkableMessages(messages: readonly AgentMessage[]): AgentMessage[] {
	const copy: AgentMessage[] = [];
	for (const msg of messages) {
		// Do not copy the parent's system prompt entry; the child generates its own.
		if (msg.role === "system") continue;
		copy.push(msg);
	}
	return copy;
}

function dropTrailingToolCallMessages(messages: AgentMessage[]): void {
	while (messages.length > 0) {
		const last = messages[messages.length - 1];
		if (last.role === "assistant" && last.content.some((block) => block.type === "toolCall")) {
			messages.pop();
			continue;
		}
		break;
	}
}

function persistForkWithoutConversation(sessionManager: SessionManager, sessionFile: string): void {
	if (existsSync(sessionFile)) return;
	const header = sessionManager.getHeader();
	const entries = sessionManager.getEntries();
	if (!header || entries.length === 0) return;
	const lines = [JSON.stringify(header), ...entries.map((entry) => JSON.stringify(entry))];
	writeFileSync(sessionFile, `${lines.join("\n")}\n`, "utf8");
}

export function writeForkedSessionFromContext(options: {
	messages: readonly AgentMessage[];
	sessionFile: string;
	cwd: string;
}): void {
	const dir = dirname(options.sessionFile);
	if (!existsSync(dir)) {
		mkdirSync(dir, { recursive: true });
	}
	const sm = SessionManager.open(options.sessionFile, dir, options.cwd);
	const forkable = selectForkableMessages(options.messages);
	dropTrailingToolCallMessages(forkable);

	for (const msg of forkable) {
		switch (msg.role) {
			case "custom":
				sm.appendCustomMessageEntry(msg.customType, msg.content, msg.display, msg.details);
				break;
			case "user":
			case "assistant":
			case "toolResult":
			case "bashExecution":
				sm.appendMessage(msg);
				break;
			case "compactionSummary":
			case "branchSummary":
				sm.appendCustomMessageEntry("fork-summary", msg.summary, false);
				break;
			case "system":
				break;
			default: {
				const _exhaustive: never = msg;
				void _exhaustive;
			}
		}
	}
	repairOrphanedToolCalls(sm);
	persistForkWithoutConversation(sm, options.sessionFile);
}

export function truncateInline(text: string, maxLen: number): string {
	const oneLine = text.replace(/\s+/g, " ").trim();
	if (oneLine.length <= maxLen) return oneLine;
	return `${oneLine.slice(0, Math.max(0, maxLen - 1))}…`;
}

export function formatRecoveryNote(records: SubagentRecord[]): string {
	const lines = ["Interrupted subagents from a previous session (none restarted automatically):"];
	let hasUnanswered = false;
	for (const r of records) {
		const unansweredCalls = r.status === "interrupted" ? r.unansweredToolCalls : undefined;
		if (unansweredCalls && unansweredCalls.length > 0) {
			hasUnanswered = true;
		}
		const unanswered =
			unansweredCalls && unansweredCalls.length > 0
				? ` | unanswered tools: ${unansweredCalls.map((c) => c.name).join(", ")}`
				: "";
		const activity = r.lastActivity ? ` | last: ${r.lastActivity}` : "";
		lines.push(
			`- ${r.id}${r.agent ? ` (${r.agent})` : ""}: "${truncateInline(r.task, 80)}"${activity}${unanswered}`,
		);
	}
	if (hasUnanswered) {
		lines.push("Check side effects of unanswered write or shell calls before continuing.");
	}
	return lines.join("\n");
}
