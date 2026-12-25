import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ToolCall } from "@earendil-works/pi-ai";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

export type SubagentId = string & { readonly __brand: "SubagentId" };
export type ParentSessionId = string & { readonly __brand: "ParentSessionId" };
export type ToolCallId = string & { readonly __brand: "ToolCallId" };

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isSubagentId(value: string): value is SubagentId {
	return SAFE_ID_RE.test(value);
}

export function parseSubagentId(value: string): SubagentId {
	const trimmed = value.trim();
	if (!isSubagentId(trimmed)) {
		throw new Error(`Invalid subagent id "${value}".`);
	}
	return trimmed;
}

export function isParentSessionId(value: string): value is ParentSessionId {
	return SAFE_ID_RE.test(value);
}

export function parseParentSessionId(value: string): ParentSessionId {
	const trimmed = value.trim();
	if (!isParentSessionId(trimmed)) {
		throw new Error(`Invalid parent session id "${value}".`);
	}
	return trimmed;
}

export function isToolCallId(value: string): value is ToolCallId {
	return value.trim().length > 0;
}

export function parseToolCallId(value: string): ToolCallId {
	if (!isToolCallId(value)) {
		throw new Error("Tool call id must not be empty.");
	}
	return value;
}

export const ThinkingLevelSchema = Type.Union([
	Type.Literal("off"),
	Type.Literal("minimal"),
	Type.Literal("low"),
	Type.Literal("medium"),
	Type.Literal("high"),
	Type.Literal("xhigh"),
	Type.Literal("max"),
]);

export type SchemaThinkingLevel = Static<typeof ThinkingLevelSchema>;
type AssertEqual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const _thinkingCheck: AssertEqual<ThinkingLevel, SchemaThinkingLevel> = true;
void _thinkingCheck;

export function parseThinkingLevel(value: unknown): ThinkingLevel | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toLowerCase();
	return Value.Check(ThinkingLevelSchema, normalized) ? normalized : undefined;
}

export type SubagentStatus =
	| "queued"
	| "running"
	| "waiting"
	| "completed"
	| "failed"
	| "cancelled"
	| "interrupted";

export function isTerminalStatus(status: SubagentStatus): boolean {
	switch (status) {
		case "queued":
		case "running":
		case "waiting":
			return false;
		case "completed":
		case "failed":
		case "cancelled":
		case "interrupted":
			return true;
		default: {
			const _exhaustive: never = status;
			return _exhaustive;
		}
	}
}

export const WorktreeInfoSchema = Type.Object({
	path: Type.String({ minLength: 1 }),
	branch: Type.String({ minLength: 1 }),
	baseCommit: Type.String({ minLength: 1 }),
});

export type WorktreeInfo = Static<typeof WorktreeInfoSchema>;

export const UnansweredToolCallSchema = Type.Object({
	id: Type.String({ minLength: 1 }),
	name: Type.String({ minLength: 1 }),
});

export type UnansweredToolCall = Pick<ToolCall, "id" | "name">;

export interface SubagentRecordBase {
	id: SubagentId;
	parentId?: SubagentId;
	replyOwnerId?: SubagentId;
	parentSessionId: ParentSessionId;
	depth: number;
	agent?: string;
	task: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	cwd: string;
	worktree?: WorktreeInfo;
	forkedFrom?: string;
	sessionFile: string;
	createdAt: number;
	updatedAt: number;
	startedAt?: number;
	lastActivity?: string;
	notified: boolean;
}

export type SubagentRecord =
	| (SubagentRecordBase & { status: "queued"; summary?: string })
	| (SubagentRecordBase & { status: "running"; startedAt: number; summary?: string })
	| (SubagentRecordBase & { status: "waiting"; startedAt: number; summary?: string })
	| (SubagentRecordBase & { status: "completed"; finishedAt: number; summary: string })
	| (SubagentRecordBase & { status: "failed"; finishedAt: number; error: string; summary?: string })
	| (SubagentRecordBase & { status: "cancelled"; finishedAt: number; summary?: string })
	| (SubagentRecordBase & {
			status: "interrupted";
			finishedAt: number;
			summary?: string;
			unansweredToolCalls?: UnansweredToolCall[];
	  });

export interface SubagentsConfig {
	maxConcurrency: number;
	maxDepth: number;
}

export interface AgentDefinition {
	name: string;
	description: string;
	instructions: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	sourcePath: string;
}

export interface StartSubagentInput {
	task: string;
	agent?: string;
	model?: string;
	thinking?: ThinkingLevel;
	fork?: boolean;
	worktree?: boolean;
}

export interface ReadSubagentOptions {
	tail?: number;
	maxChars?: number;
}

export type SubagentTranscriptEntry =
	| { role: "user"; text: string; timestamp?: number }
	| { role: "assistant"; text: string; toolCalls?: string[]; timestamp?: number }
	| { role: "toolResult"; text: string; toolName: string; isError: boolean; timestamp?: number }
	| { role: "custom"; text: string; timestamp?: number };

export interface SubagentReadResult {
	record: SubagentRecord;
	messages: SubagentTranscriptEntry[];
	totalMessages: number;
	worktreeSummary?: string;
}

export type WaitResolution =
	| { kind: "all_done"; records: SubagentRecord[] }
	| { kind: "failed"; triggerId: SubagentId; records: SubagentRecord[] }
	| { kind: "cancelled"; triggerId: SubagentId; records: SubagentRecord[] };

export type WakeDetails =
	| { kind: "background_completion"; ids: SubagentId[]; status: SubagentStatus }
	| { kind: "wait_resolved"; reason: WaitResolution["kind"]; ids: SubagentId[] };

export type OwnerContext =
	| {
			kind: "root";
			depth: 0;
			cwd: string;
			sessionFile?: string;
			blockingWait: boolean;
			deliverWake(content: string, details: WakeDetails): void;
	  }
	| {
			kind: "subagent";
			ownerId: SubagentId;
			depth: number;
			cwd: string;
			sessionFile: string;
			blockingWait: false;
			deliverWake(content: string, details: WakeDetails): void;
	  };

export type MessageAction = "steered" | "queued" | "waking" | "continued";

export interface SubagentMetrics {
	toolUses: number;
	totalTokens: number;
	currentTool?: string;
}
