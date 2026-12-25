import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { formatWaitResolution, type SubagentCoordinator } from "./coordinator.ts";
import { truncateInline } from "./storage.ts";
import {
	type MessageAction,
	type OwnerContext,
	type SubagentId,
	type SubagentRecord,
	type SubagentStatus,
	ThinkingLevelSchema,
	type WaitResolution,
} from "./types.ts";
import { statusGlyph } from "./ui.ts";

const StartParamsSchema = Type.Object({
	task: Type.String({ description: "Task" }),
	agent: Type.Optional(Type.String({ description: "Profile" })),
	model: Type.Optional(Type.String({ description: "provider/id" })),
	thinking: Type.Optional(ThinkingLevelSchema),
	fork: Type.Optional(Type.Boolean({ description: "Copy parent chat" })),
	worktree: Type.Optional(Type.Boolean({ description: "Git worktree" })),
});

const MessageParamsSchema = Type.Object({
	id: Type.String({ description: "Id" }),
	message: Type.String({ description: "Text" }),
});

const WaitParamsSchema = Type.Object({
	ids: Type.Optional(Type.Array(Type.String(), { description: "Ids (default all active)" })),
});

const ReadParamsSchema = Type.Object({
	id: Type.Optional(Type.String({ description: "Id (omit to list)" })),
	tail: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: "Last N messages" })),
});

const StopParamsSchema = Type.Object({
	id: Type.String({ description: "Id" }),
});

type StartToolDetails =
	| { kind: "started"; id: SubagentId; status: SubagentStatus; record: SubagentRecord }
	| { kind: "error" };

type MessageToolDetails =
	| { kind: "messaged"; id: SubagentId; action: MessageAction; status: SubagentStatus }
	| { kind: "error" };

type WaitToolDetails =
	| { kind: "waiting"; waited: true; ids: SubagentId[] }
	| { kind: "combined_batch"; waited: false; combinedBatch: true }
	| {
			kind: "immediate";
			waited: false;
			ids: SubagentId[];
			reason: WaitResolution["kind"];
			statuses: Array<{ id: SubagentId; status: SubagentStatus }>;
	  }
	| { kind: "error" };

type ReadToolDetails =
	| { kind: "list"; count: number; ids?: SubagentId[] }
	| { kind: "single"; id: SubagentId; status: SubagentStatus; totalMessages: number }
	| { kind: "error" };

type StopToolDetails =
	| { kind: "stopped"; cancelledIds: SubagentId[]; alreadyTerminalIds: SubagentId[] }
	| { kind: "error" };

type ToolOutcome<TDetails> =
	| { content: Array<{ type: "text"; text: string }>; details: TDetails; isError?: false; terminate?: boolean }
	| { content: Array<{ type: "text"; text: string }>; details: TDetails; isError: true };

function okResult<TDetails>(text: string, details: TDetails, terminate?: boolean): ToolOutcome<TDetails> {
	return terminate ? { content: [{ type: "text", text }], details, terminate: true } : { content: [{ type: "text", text }], details };
}

function errResult<TDetails>(text: string, details: TDetails): ToolOutcome<TDetails> {
	return { content: [{ type: "text", text }], details, isError: true };
}

function formatRecordLine(r: SubagentRecord): string {
	const indent = r.depth > 1 ? "  ".repeat(r.depth - 1) : "";
	const meta = [r.status, r.agent, r.model].filter(Boolean).join(" | ");
	const activity = r.lastActivity ? ` - ${r.lastActivity}` : "";
	return `${indent}${r.id} [${meta}] ${truncateInline(r.task, 72)}${activity}`;
}

function firstText(content: readonly { type: string; text?: string }[]): string {
	for (const block of content) {
		if (block.type === "text" && typeof block.text === "string") return block.text;
	}
	return "";
}

function previewLines(text: string, maxLines: number, expanded: boolean, dim: (s: string) => string): string {
	const lines = text.split("\n");
	if (expanded || lines.length <= maxLines) return text;
	return `${lines.slice(0, maxLines).join("\n")}\n${dim(`… (${lines.length - maxLines} more lines)`)}`;
}

export interface RegisterSubagentToolsOptions {
	pi: ExtensionAPI;
	getCoordinator: () => SubagentCoordinator | undefined;
	getOwner: () => OwnerContext | undefined;
	getCurrentBatchToolCount?: () => number;
}

export function registerSubagentTools(options: RegisterSubagentToolsOptions): void {
	const { pi, getCoordinator, getOwner, getCurrentBatchToolCount } = options;

	const runWithRuntime = async <TDetails extends { kind: string }>(
		errorDetails: TDetails,
		fn: (coordinator: SubagentCoordinator, owner: OwnerContext) => ToolOutcome<TDetails> | Promise<ToolOutcome<TDetails>>,
	): Promise<ToolOutcome<TDetails>> => {
		const coordinator = getCoordinator();
		const owner = getOwner();
		if (!coordinator || !owner) {
			return errResult("Subagent runtime is not initialized.", errorDetails);
		}
		try {
			return await fn(coordinator, owner);
		} catch (err) {
			return errResult(err instanceof Error ? err.message : String(err), errorDetails);
		}
	};

	const startTool = {
		name: "subagent_start",
		label: "Start Subagent",
		description: "Start background subagent; returns id.",
		parameters: StartParamsSchema,
		execute(_toolCallId, params) {
			return runWithRuntime<StartToolDetails>({ kind: "error" }, (coordinator, owner) => {
				const record = coordinator.start({ owner, input: params });
				const parts = [`Started ${record.id} (${record.status})`];
				if (record.agent) parts.push(`agent=${record.agent}`);
				if (record.model) parts.push(`model=${record.model}`);
				if (record.worktree) parts.push(`worktree=${record.worktree.branch}`);
				if (record.forkedFrom) parts.push("forked=true");
				return okResult(parts.join(" | "), { kind: "started", id: record.id, status: record.status, record });
			});
		},
		renderCall(args, theme) {
			const badges = [args.agent, args.model, args.fork ? "fork" : undefined, args.worktree ? "worktree" : undefined]
				.filter(Boolean)
				.join(" · ");
			const meta = badges ? ` ${theme.fg("muted", `(${badges})`)}` : "";
			return new Text(
				`${theme.fg("toolTitle", theme.bold("subagent_start"))}${meta} ${theme.fg("dim", truncateInline(args.task ?? "", 72))}`,
				0,
				0,
			);
		},
		renderResult(result, { expanded }, theme) {
			const text = firstText(result.content);
			if (result.isError) return new Text(theme.fg("error", `└ ${text}`), 0, 0);
			if (!expanded && result.details?.kind === "started") {
				return new Text(
					`${theme.fg("dim", "└ ")}${theme.fg("accent", result.details.id)} ${theme.fg("muted", `· ${result.details.status}`)}`,
					0,
					0,
				);
			}
			return new Text(theme.fg("dim", `└ ${text}`), 0, 0);
		},
	} satisfies ToolDefinition<typeof StartParamsSchema, StartToolDetails>;

	const messageTool = {
		name: "subagent_message",
		label: "Message Subagent",
		description: "Steer running or continue finished subagent.",
		parameters: MessageParamsSchema,
		execute(_toolCallId, params) {
			return runWithRuntime<MessageToolDetails>({ kind: "error" }, async (coordinator, owner) => {
				const { record, action } = await coordinator.message({ owner, id: params.id, text: params.message });
				return okResult(`${record.id}: ${action} (${record.status})`, {
					kind: "messaged",
					id: record.id,
					action,
					status: record.status,
				});
			});
		},
		renderCall(args, theme) {
			return new Text(
				`${theme.fg("toolTitle", theme.bold("subagent_message"))} ${theme.fg("accent", args.id)} ${theme.fg("dim", truncateInline(args.message ?? "", 68))}`,
				0,
				0,
			);
		},
		renderResult(result, _options, theme) {
			return new Text(theme.fg(result.isError ? "error" : "dim", `└ ${firstText(result.content)}`), 0, 0);
		},
	} satisfies ToolDefinition<typeof MessageParamsSchema, MessageToolDetails>;

	const waitTool = {
		name: "subagent_wait",
		label: "Wait For Subagents",
		description: "Pause turn until subagents finish and auto-wake. Must be the sole tool call in its turn; do not poll with subagent_read.",
		parameters: WaitParamsSchema,
		execute(_toolCallId, params, signal) {
			return runWithRuntime<WaitToolDetails>({ kind: "error" }, async (coordinator, owner) => {
				const isAsyncPauseMode = !(owner.kind === "root" && owner.blockingWait);
				if (isAsyncPauseMode && (getCurrentBatchToolCount?.() ?? 1) > 1) {
					return errResult(
						"subagent_wait must be called alone in its turn (it was combined with other tool calls, so the turn did not pause). Call subagent_wait alone now.",
						{ kind: "combined_batch", waited: false, combinedBatch: true },
					);
				}
				const outcome = await coordinator.wait({ owner, requestedIds: params.ids, signal });
				if (outcome.kind === "immediate") {
					return okResult(formatWaitResolution(outcome.resolution), {
						kind: "immediate",
						waited: false,
						ids: outcome.resolution.records.map((r) => r.id),
						reason: outcome.resolution.kind,
						statuses: outcome.resolution.records.map((r) => ({ id: r.id, status: r.status })),
					});
				}
				return okResult(
					`Waiting for ${outcome.ids.join(", ")}. Turn paused until completion.`,
					{ kind: "waiting", waited: true, ids: outcome.ids },
					true,
				);
			});
		},
		renderCall(args, theme) {
			const target = args.ids && args.ids.length > 0 ? args.ids.join(", ") : "all active";
			return new Text(`${theme.fg("toolTitle", theme.bold("subagent_wait"))} ${theme.fg("muted", target)}`, 0, 0);
		},
		renderResult(result, { expanded }, theme) {
			const text = firstText(result.content);
			if (result.isError) return new Text(theme.fg("error", `└ ${text}`), 0, 0);
			if (result.details?.kind === "waiting") {
				return new Text(theme.fg("dim", `└ paused until ${result.details.ids.join(", ") || "subagents"} finish`), 0, 0);
			}
			if (!expanded && result.details?.kind === "immediate" && result.details.statuses.length > 0) {
				const rows = result.details.statuses.map((entry, idx, arr) => {
					const branch = idx === arr.length - 1 ? "└─" : "├─";
					const color = entry.status === "failed" ? "error" : entry.status === "completed" ? "success" : "muted";
					return `${theme.fg("dim", `${branch} `)}${theme.fg(color, statusGlyph(entry.status, 0))} ${entry.id} ${theme.fg("dim", `(${entry.status})`)}`;
				});
				return new Text(rows.join("\n"), 0, 0);
			}
			return new Text(previewLines(text, 6, expanded, (s) => theme.fg("dim", s)), 0, 0);
		},
	} satisfies ToolDefinition<typeof WaitParamsSchema, WaitToolDetails>;

	const readTool = {
		name: "subagent_read",
		label: "Read Subagent",
		description: "List subagents or inspect a transcript (not for polling).",
		parameters: ReadParamsSchema,
		execute(_toolCallId, params) {
			return runWithRuntime<ReadToolDetails>({ kind: "error" }, (coordinator, owner) => {
				if (!params.id) {
					const records = coordinator.listForOwner(owner);
					if (records.length === 0) return okResult("No subagents in this session.", { kind: "list", count: 0 });
					return okResult(records.map(formatRecordLine).join("\n"), {
						kind: "list",
						count: records.length,
						ids: records.map((r) => r.id),
					});
				}

				const data = coordinator.read({ owner, id: params.id, readOptions: { tail: params.tail } });
				const r = data.record;
				const headerLines = [
					`${r.id}${r.agent ? ` (${r.agent})` : ""} | status: ${r.status} | depth: ${r.depth}`,
					`task: ${r.task}`,
				];
				if (r.model) headerLines.push(`model: ${r.model}`);
				if (data.worktreeSummary) headerLines.push(`worktree: ${data.worktreeSummary}`);
				if (r.status === "failed") headerLines.push(`error: ${r.error}`);
				if (r.status === "interrupted" && r.unansweredToolCalls && r.unansweredToolCalls.length > 0) {
					headerLines.push(`unanswered tools: ${r.unansweredToolCalls.map((c) => c.name).join(", ")}`);
				}

				const transcriptLines = data.messages.map((m) => {
					switch (m.role) {
						case "toolResult":
							return `[tool ${m.toolName}${m.isError ? " error" : ""}] ${truncateInline(m.text, 400)}`;
						case "assistant": {
							if (m.toolCalls && m.toolCalls.length > 0 && !m.text) {
								return `[assistant] called: ${m.toolCalls.join(", ")}`;
							}
							const tools = m.toolCalls && m.toolCalls.length > 0 ? ` (tools: ${m.toolCalls.join(", ")})` : "";
							return `[assistant]${tools} ${m.text}`;
						}
						case "user":
						case "custom":
							return `[${m.role}] ${m.text}`;
						default: {
							const _exhaustive: never = m;
							return _exhaustive;
						}
					}
				});

				const text = [
					headerLines.join("\n"),
					"",
					transcriptLines.length > 0
						? `Transcript (showing ${transcriptLines.length}/${data.totalMessages}):\n${transcriptLines.join("\n")}`
						: "Transcript: (empty)",
				].join("\n");
				return okResult(text, { kind: "single", id: r.id, status: r.status, totalMessages: data.totalMessages });
			});
		},
		renderCall(args, theme) {
			const target = args.id ? theme.fg("accent", args.id) : theme.fg("muted", "list");
			return new Text(`${theme.fg("toolTitle", theme.bold("subagent_read"))} ${target}`, 0, 0);
		},
		renderResult(result, { expanded }, theme) {
			const text = firstText(result.content);
			if (result.isError) return new Text(theme.fg("error", `└ ${text}`), 0, 0);
			return new Text(previewLines(text, 6, expanded, (s) => theme.fg("dim", s)), 0, 0);
		},
	} satisfies ToolDefinition<typeof ReadParamsSchema, ReadToolDetails>;

	const stopTool = {
		name: "subagent_stop",
		label: "Stop Subagent",
		description: "Cancel subagent and its helpers.",
		parameters: StopParamsSchema,
		execute(_toolCallId, params) {
			return runWithRuntime<StopToolDetails>({ kind: "error" }, async (coordinator, owner) => {
				const result = await coordinator.stop({ owner, id: params.id });
				const parts: string[] = [];
				if (result.cancelled.length > 0) {
					parts.push(`Cancelled: ${result.cancelled.map((r) => r.id).join(", ")}`);
				}
				if (result.alreadyTerminal.length > 0) {
					parts.push(`Already stopped: ${result.alreadyTerminal.map((r) => `${r.id} (${r.status})`).join(", ")}`);
				}
				return okResult(parts.join(" | ") || "No subagents changed.", {
					kind: "stopped",
					cancelledIds: result.cancelled.map((r) => r.id),
					alreadyTerminalIds: result.alreadyTerminal.map((r) => r.id),
				});
			});
		},
		renderCall(args, theme) {
			return new Text(`${theme.fg("toolTitle", theme.bold("subagent_stop"))} ${theme.fg("accent", args.id)}`, 0, 0);
		},
		renderResult(result, _options, theme) {
			return new Text(theme.fg(result.isError ? "error" : "dim", `└ ${firstText(result.content)}`), 0, 0);
		},
	} satisfies ToolDefinition<typeof StopParamsSchema, StopToolDetails>;

	pi.registerTool<typeof StartParamsSchema, StartToolDetails>(startTool);
	pi.registerTool<typeof MessageParamsSchema, MessageToolDetails>(messageTool);
	pi.registerTool<typeof WaitParamsSchema, WaitToolDetails>(waitTool);
	pi.registerTool<typeof ReadParamsSchema, ReadToolDetails>(readTool);
	pi.registerTool<typeof StopParamsSchema, StopToolDetails>(stopTool);
}
