import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Api,
	type AssistantMessage,
	contentText,
	type Context,
	createAssistantMessageEventStream,
	type Model,
} from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "bun:test";
import type { ChildResourceFactory } from "../src/coordinator.ts";
import { createSubagentsExtension } from "../src/index.ts";
import { SubagentStore } from "../src/storage.ts";
import { parseParentSessionId, parseSubagentId } from "../src/types.ts";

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

function assistantMsg(options: {
	model: Model<Api>;
	content: AssistantMessage["content"];
	stopReason?: AssistantMessage["stopReason"];
	errorMessage?: string;
}): AssistantMessage {
	return {
		role: "assistant",
		api: options.model.api,
		provider: options.model.provider,
		model: options.model.id,
		content: options.content,
		stopReason: options.stopReason ?? "stop",
		errorMessage: options.errorMessage,
		timestamp: Date.now(),
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

function lastMessageText(context: Context): string {
	const last = context.messages[context.messages.length - 1];
	if (!last) return "";
	if (typeof last.content === "string") return last.content;
	if (!Array.isArray(last.content)) return "";
	return contentText(last.content);
}

function getSystemPromptText(context: Context): string {
	if (typeof context.systemPrompt === "string") return context.systemPrompt;
	const parts: string[] = [];
	for (const msg of context.messages) {
		if (msg.role !== "system") continue;
		if (typeof msg.content === "string" && msg.content) parts.push(msg.content);
		if (msg.sections) {
			for (const val of Object.values(msg.sections)) {
				if (typeof val === "string") parts.push(val);
			}
		}
	}
	return parts.join("\n");
}

function getDeclaredToolNames(context: Context): Set<string> {
	const names = new Set<string>();
	for (const t of context.tools ?? []) {
		names.add(t.name);
	}
	for (const msg of context.messages) {
		if (msg.role !== "system") continue;
		for (const added of msg.toolsAdded ?? []) {
			names.add(added.name);
		}
		for (const removed of msg.toolsRemoved ?? []) {
			names.delete(removed.name);
		}
	}
	return names;
}

function finalAssistantText(messages: readonly { role: string; content?: unknown }[]): string {
	const finalMsg = [...messages].reverse().find((m) => m.role === "assistant");
	if (!finalMsg || !Array.isArray(finalMsg.content)) return "";
	return contentText(finalMsg.content);
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) {
			throw new Error("Timed out waiting for condition.");
		}
		await new Promise((r) => setTimeout(r, 15));
	}
}

function createIsolatedChildResources(): ChildResourceFactory {
	return async (ctx) => {
		const settingsManager = SettingsManager.inMemory();
		const resourceLoader = new DefaultResourceLoader({
			cwd: ctx.cwd,
			agentDir: ctx.agentDir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: [ctx.nestedExtension],
			appendSystemPromptOverride: (base) => [...base, ...ctx.appendInstructions],
		});
		return { resourceLoader, settingsManager };
	};
}

async function createMockParentSession(
	handler: (model: Model<Api>, context: Context, signal?: AbortSignal) => Promise<AssistantMessage>,
	options?: {
		mode?: "tui" | "print";
		maxConcurrency?: number;
		maxDepth?: number;
		sessionDir?: string;
		sessionFile?: string;
	},
) {
	const dir = options?.sessionDir ?? makeTempDir("pi-int-");
	const runtime = await ModelRuntime.create({
		authPath: join(dir, "auth.json"),
		modelsPath: join(dir, "models.json"),
		refreshOnCreate: false,
	});
	runtime.registerProvider("mock", {
		baseUrl: "http://localhost",
		apiKey: "test-key",
		api: "mock-api",
		models: [
			{
				id: "fast",
				name: "Mock Fast",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 32000,
				maxTokens: 2048,
			},
		],
		streamSimple(model, context, streamOpts) {
			const stream = createAssistantMessageEventStream();
			void (async () => {
				try {
					const msg = await handler(model, context, streamOpts?.signal);
					if (msg.stopReason === "error" || msg.stopReason === "aborted") {
						stream.push({ type: "error", reason: msg.stopReason, error: msg });
					} else if (msg.stopReason !== "pending") {
						stream.push({ type: "done", reason: msg.stopReason, message: msg });
					}
				} catch (err) {
					const msg = assistantMsg({
						model,
						content: [],
						stopReason: "error",
						errorMessage: err instanceof Error ? err.message : String(err),
					});
					stream.push({ type: "error", reason: "error", error: msg });
				}
			})();
			return stream;
		},
	});

	const extension = createSubagentsExtension({
		createChildResources: createIsolatedChildResources(),
		configOverride: {
			maxConcurrency: options?.maxConcurrency ?? 4,
			maxDepth: options?.maxDepth ?? 2,
		},
	});

	const loader = new DefaultResourceLoader({
		cwd: dir,
		agentDir: dir,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories: [{ name: "pi-subagents", factory: extension }],
	});
	await loader.reload();

	const sessionManager = options?.sessionFile
		? SessionManager.open(options.sessionFile, dir, dir)
		: SessionManager.create(dir, dir);

	const { session } = await createAgentSession({
		cwd: dir,
		agentDir: dir,
		modelRuntime: runtime,
		model: runtime.getModel("mock", "fast"),
		resourceLoader: loader,
		sessionManager,
		settingsManager: SettingsManager.inMemory(),
	});

	await session.bindExtensions({ mode: options?.mode ?? "tui" });
	const cleanup = async () => {
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
		await runtime.dispose();
	};
	return { dir, runtime, session, sessionManager, cleanup };
}

describe("Subagent runtime integration", () => {
	it("pauses parent turn on wait (terminate: true) and wakes automatically when subagents finish", async () => {
		let parentTurns = 0;
		const { session, dir, cleanup } = await createMockParentSession(async (model, context) => {
			const sys = getSystemPromptText(context);
			const lastText = lastMessageText(context);

			if (sys.includes('You are subagent "')) {
				await new Promise((r) => setTimeout(r, 50));
				return assistantMsg({ model, content: [{ type: "text", text: `Child result for: ${lastText}` }] });
			}

			parentTurns += 1;
			if (parentTurns === 1) {
				return assistantMsg({
					model,
					content: [
						{ type: "toolCall", id: "c1", name: "subagent_start", arguments: { task: "task alpha" } },
						{ type: "toolCall", id: "c2", name: "subagent_start", arguments: { task: "task beta" } },
					],
					stopReason: "toolUse",
				});
			}
			if (parentTurns === 2) {
				return assistantMsg({
					model,
					content: [{ type: "toolCall", id: "c3", name: "subagent_wait", arguments: {} }],
					stopReason: "toolUse",
				});
			}
			return assistantMsg({ model, content: [{ type: "text", text: `Synthesized:\n${lastText}` }] });
		});

		try {
			await session.prompt("run two tasks");
			expect(parentTurns).toBe(2);

			await waitFor(() => parentTurns >= 3 && session.isIdle);
			const text = finalAssistantText(session.messages);
			expect(text).toContain("Child result for: task alpha");
			expect(text).toContain("Child result for: task beta");

			const subDir = join(dir, ".subagents", session.sessionId);
			expect(existsSync(join(subDir, "sa-1.jsonl"))).toBe(true);
			expect(existsSync(join(subDir, "sa-2.jsonl"))).toBe(true);
		} finally {
			await cleanup();
		}
	});

	it("supports 2-level nesting without deadlocking at maxConcurrency=1, declares tools at depth 1, and omits them at depth 2", async () => {
		let parentTurns = 0;
		let depth1Turns = 0;
		let depth1SawSubagentTools: boolean | undefined;
		let depth2SawSubagentTools: boolean | undefined;

		const { session, cleanup } = await createMockParentSession(
			async (model, context) => {
				const sys = getSystemPromptText(context);
				const lastText = lastMessageText(context);
				const tools = getDeclaredToolNames(context);

				if (sys.includes("depth 2/2")) {
					depth2SawSubagentTools = tools.has("subagent_start");
					await new Promise((r) => setTimeout(r, 30));
					return assistantMsg({ model, content: [{ type: "text", text: "helper-42" }] });
				}

				if (sys.includes("depth 1/2")) {
					depth1SawSubagentTools = tools.has("subagent_start");
					depth1Turns += 1;
					if (depth1Turns === 1) {
						return assistantMsg({
							model,
							content: [
								{ type: "toolCall", id: "d1_start", name: "subagent_start", arguments: { task: "compute helper" } },
							],
							stopReason: "toolUse",
						});
					}
					if (depth1Turns === 2) {
						return assistantMsg({
							model,
							content: [{ type: "toolCall", id: "d1_wait", name: "subagent_wait", arguments: {} }],
							stopReason: "toolUse",
						});
					}
					return assistantMsg({ model, content: [{ type: "text", text: `depth1 got: ${lastText}` }] });
				}

				parentTurns += 1;
				if (parentTurns === 1) {
					return assistantMsg({
						model,
						content: [
							{ type: "toolCall", id: "p_start", name: "subagent_start", arguments: { task: "delegate to helper" } },
						],
						stopReason: "toolUse",
					});
				}
				if (parentTurns === 2) {
					return assistantMsg({
						model,
						content: [{ type: "toolCall", id: "p_wait", name: "subagent_wait", arguments: {} }],
						stopReason: "toolUse",
					});
				}
				return assistantMsg({ model, content: [{ type: "text", text: `root final: ${lastText}` }] });
			},
			{ maxConcurrency: 1, maxDepth: 2 },
		);

		try {
			await session.prompt("run nested with maxConcurrency=1");
			await waitFor(() => parentTurns >= 3 && session.isIdle, 8000);

			expect(depth1SawSubagentTools).toBe(true);
			expect(depth2SawSubagentTools).toBe(false);
			expect(finalAssistantText(session.messages)).toContain("helper-42");
		} finally {
			await cleanup();
		}
	});

	it("cascades stop across depth-1 and depth-2 without waking the cancelled parent", async () => {
		let parentTurns = 0;
		let depth1Turns = 0;
		let depth2Started = false;
		let depth2Aborted = false;
		let depth1WokeAfterStop = false;

		const { session, cleanup } = await createMockParentSession(
			async (model, context, signal) => {
				const sys = getSystemPromptText(context);

				if (sys.includes("depth 2/2")) {
					depth2Started = true;
					await new Promise<void>((resolve) => {
						const t = setTimeout(resolve, 4000);
						signal?.addEventListener("abort", () => {
							depth2Aborted = true;
							clearTimeout(t);
							resolve();
						});
					});
					return assistantMsg({ model, content: [{ type: "text", text: "never" }] });
				}

				if (sys.includes("depth 1/2")) {
					depth1Turns += 1;
					if (depth1Turns === 1) {
						return assistantMsg({
							model,
							content: [{ type: "toolCall", id: "cs_d1_s", name: "subagent_start", arguments: { task: "slow helper" } }],
							stopReason: "toolUse",
						});
					}
					if (depth1Turns === 2) {
						return assistantMsg({
							model,
							content: [{ type: "toolCall", id: "cs_d1_w", name: "subagent_wait", arguments: {} }],
							stopReason: "toolUse",
						});
					}
					depth1WokeAfterStop = true;
					return assistantMsg({ model, content: [{ type: "text", text: "should not wake" }] });
				}

				parentTurns += 1;
				if (parentTurns === 1) {
					return assistantMsg({
						model,
						content: [{ type: "toolCall", id: "cs_p_s", name: "subagent_start", arguments: { task: "parent child" } }],
						stopReason: "toolUse",
					});
				}
				if (parentTurns === 2) {
					await waitFor(() => depth2Started, 3000);
					return assistantMsg({
						model,
						content: [{ type: "toolCall", id: "cs_p_stop", name: "subagent_stop", arguments: { id: "sa-1" } }],
						stopReason: "toolUse",
					});
				}
				return assistantMsg({ model, content: [{ type: "text", text: lastMessageText(context) }] });
			},
			{ mode: "print", maxConcurrency: 4, maxDepth: 2 },
		);

		try {
			await session.prompt("start nested tree then stop depth 1");
			await new Promise((r) => setTimeout(r, 60));
			expect(depth2Started).toBe(true);
			expect(depth2Aborted).toBe(true);
			expect(depth1WokeAfterStop).toBe(false);
			expect(finalAssistantText(session.messages)).toContain("sa-1");
			expect(finalAssistantText(session.messages)).toContain("sa-2");
		} finally {
			await cleanup();
		}
	});

	it("rejects self-stop and self-wait from a nested subagent without deadlocking", async () => {
		let parentTurns = 0;
		let childTurns = 0;
		const childErrors: string[] = [];

		const { session, cleanup } = await createMockParentSession(
			async (model, context) => {
				const sys = getSystemPromptText(context);
				const lastText = lastMessageText(context);

				if (sys.includes("depth 1/2")) {
					childTurns += 1;
					if (childTurns === 1) {
						return assistantMsg({
							model,
							content: [{ type: "toolCall", id: "self_stop", name: "subagent_stop", arguments: { id: "sa-1" } }],
							stopReason: "toolUse",
						});
					}
					if (childTurns === 2) {
						childErrors.push(lastText);
						return assistantMsg({
							model,
							content: [{ type: "toolCall", id: "self_wait", name: "subagent_wait", arguments: { ids: ["sa-1"] } }],
							stopReason: "toolUse",
						});
					}
					childErrors.push(lastText);
					return assistantMsg({ model, content: [{ type: "text", text: "both rejected cleanly" }] });
				}

				parentTurns += 1;
				if (parentTurns === 1) {
					return assistantMsg({
						model,
						content: [{ type: "toolCall", id: "p_s", name: "subagent_start", arguments: { task: "try self ops" } }],
						stopReason: "toolUse",
					});
				}
				if (parentTurns === 2) {
					return assistantMsg({
						model,
						content: [{ type: "toolCall", id: "p_w", name: "subagent_wait", arguments: {} }],
						stopReason: "toolUse",
					});
				}
				return assistantMsg({ model, content: [{ type: "text", text: lastText }] });
			},
			{ mode: "print" },
		);

		try {
			await session.prompt("verify self-stop and self-wait rejection");
			expect(childErrors).toHaveLength(2);
			expect(childErrors[0]).toContain("cannot stop itself");
			expect(childErrors[1]).toContain("cannot wait on itself");
		} finally {
			await cleanup();
		}
	});

	it("continues a completed subagent via subagent_message preserving its saved transcript", async () => {
		let parentTurns = 0;
		let childCalls = 0;
		let childSawPriorHistory = false;

		const { session, cleanup } = await createMockParentSession(async (model, context) => {
			const sys = getSystemPromptText(context);
			const lastText = lastMessageText(context);

			if (sys.includes('You are subagent "')) {
				childCalls += 1;
				if (childCalls === 1) {
					return assistantMsg({ model, content: [{ type: "text", text: "secret-code-99" }] });
				}
				const fullHistory = context.messages
					.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
					.join("\n");
				childSawPriorHistory = fullHistory.includes("secret-code-99");
				return assistantMsg({ model, content: [{ type: "text", text: `continued: ${lastText}` }] });
			}

			parentTurns += 1;
			if (parentTurns === 1) {
				return assistantMsg({
					model,
					content: [{ type: "toolCall", id: "p1", name: "subagent_start", arguments: { task: "remember 99" } }],
					stopReason: "toolUse",
				});
			}
			if (parentTurns === 2) {
				return assistantMsg({
					model,
					content: [{ type: "toolCall", id: "p2", name: "subagent_wait", arguments: {} }],
					stopReason: "toolUse",
				});
			}
			if (parentTurns === 3) {
				return assistantMsg({
					model,
					content: [
						{
							type: "toolCall",
							id: "p3",
							name: "subagent_message",
							arguments: { id: "sa-1", message: "what was the secret?" },
						},
					],
					stopReason: "toolUse",
				});
			}
			if (parentTurns === 4) {
				return assistantMsg({
					model,
					content: [{ type: "toolCall", id: "p4", name: "subagent_wait", arguments: { ids: ["sa-1"] } }],
					stopReason: "toolUse",
				});
			}
			return assistantMsg({ model, content: [{ type: "text", text: `all done: ${lastText}` }] });
		});

		try {
			await session.prompt("start and continue");
			await waitFor(() => parentTurns >= 5 && session.isIdle, 8000);
			expect(childCalls).toBe(2);
			expect(childSawPriorHistory).toBe(true);
		} finally {
			await cleanup();
		}
	});

	it("wakes wait immediately when one subagent fails", async () => {
		let parentTurns = 0;
		const { session, cleanup } = await createMockParentSession(async (model, context, signal) => {
			const sys = getSystemPromptText(context);
			const lastText = lastMessageText(context);

			if (sys.includes('You are subagent "')) {
				if (lastText.includes("fail-fast")) {
					await new Promise((r) => setTimeout(r, 25));
					return assistantMsg({
						model,
						content: [],
						stopReason: "error",
						errorMessage: "boom provider error",
					});
				}
				await new Promise<void>((resolve) => {
					const t = setTimeout(resolve, 4000);
					signal?.addEventListener("abort", () => {
						clearTimeout(t);
						resolve();
					});
				});
				return assistantMsg({ model, content: [{ type: "text", text: "slow done" }] });
			}

			parentTurns += 1;
			if (parentTurns === 1) {
				return assistantMsg({
					model,
					content: [
						{ type: "toolCall", id: "s1", name: "subagent_start", arguments: { task: "fail-fast" } },
						{ type: "toolCall", id: "s2", name: "subagent_start", arguments: { task: "slow-job" } },
					],
					stopReason: "toolUse",
				});
			}
			if (parentTurns === 2) {
				return assistantMsg({
					model,
					content: [{ type: "toolCall", id: "w1", name: "subagent_wait", arguments: {} }],
					stopReason: "toolUse",
				});
			}
			if (parentTurns === 3) {
				return assistantMsg({
					model,
					content: [{ type: "toolCall", id: "st1", name: "subagent_stop", arguments: { id: "sa-2" } }],
					stopReason: "toolUse",
				});
			}
			return assistantMsg({ model, content: [{ type: "text", text: `handled failure: ${lastText}` }] });
		});

		try {
			const startedAt = Date.now();
			await session.prompt("run failing and slow");
			await waitFor(() => parentTurns >= 4 && session.isIdle, 4000);
			expect(Date.now() - startedAt).toBeLessThan(2000);
		} finally {
			await cleanup();
		}
	});

	it("injects crash recovery note on next user message without spending tokens on reopen", async () => {
		const dir = makeTempDir("pi-reopen-");
		const parentSm = SessionManager.create(dir, dir);
		parentSm.appendMessage({ role: "user", content: "earlier turn", timestamp: 1 });
		const parentFile = parentSm.getSessionFile();
		if (!parentFile) throw new Error("Expected persisted parent session file");
		const parentId = parseParentSessionId(parentSm.getSessionId());

		const store = new SubagentStore({ parentSessionFile: parentFile, parentSessionId: parentId });
		const id1 = parseSubagentId("sa-1");
		const childFile = store.sessionFileFor(id1);
		const childSm = SessionManager.open(childFile, store.rootDir, dir);
		childSm.appendMessage({ role: "user", content: "fix auth", timestamp: 1 });
		store.put({
			id: id1,
			parentSessionId: parentId,
			depth: 1,
			task: "fix auth",
			cwd: dir,
			sessionFile: childFile,
			status: "running",
			startedAt: 1,
			createdAt: 1,
			updatedAt: 2,
			notified: false,
		});

		let modelCalls = 0;
		let sawRecoveryMessage = false;

		const { session, cleanup } = await createMockParentSession(
			async (model, context) => {
				modelCalls += 1;
				const serialized = JSON.stringify(context.messages);
				sawRecoveryMessage =
					serialized.includes("Interrupted subagents") && serialized.includes("sa-1");
				return assistantMsg({ model, content: [{ type: "text", text: "noted interrupted sa-1" }] });
			},
			{ sessionDir: dir, sessionFile: parentFile },
		);

		try {
			expect(modelCalls).toBe(0);
			await session.prompt("hello again");
			expect(modelCalls).toBe(1);
			expect(sawRecoveryMessage).toBe(true);
		} finally {
			await cleanup();
		}
	});

	it("treats slash-prefixed task text as literal prompt input rather than executing commands", async () => {
		let parentTurns = 0;
		let childSawSlashTask = false;

		const { session, cleanup } = await createMockParentSession(
			async (model, context) => {
				const sys = getSystemPromptText(context);
				const lastText = lastMessageText(context);

				if (sys.includes('You are subagent "')) {
					childSawSlashTask = lastText.includes("/agents");
					return assistantMsg({ model, content: [{ type: "text", text: "literal slash prompt received" }] });
				}
				parentTurns += 1;
				if (parentTurns === 1) {
					return assistantMsg({
						model,
						content: [{ type: "toolCall", id: "sl1", name: "subagent_start", arguments: { task: "/agents explain this" } }],
						stopReason: "toolUse",
					});
				}
				if (parentTurns === 2) {
					return assistantMsg({
						model,
						content: [{ type: "toolCall", id: "sl2", name: "subagent_wait", arguments: {} }],
						stopReason: "toolUse",
					});
				}
				return assistantMsg({ model, content: [{ type: "text", text: lastText }] });
			},
			{ mode: "print" },
		);

		try {
			await session.prompt("send slash task");
			expect(childSawSlashTask).toBe(true);
		} finally {
			await cleanup();
		}
	});

	it("copies parent history when fork=true and reads transcripts via subagent_read", async () => {
		let parentTurns = 0;
		let childSawParentContext = false;
		let readOutput = "";

		const { session, cleanup } = await createMockParentSession(
			async (model, context) => {
				const sys = getSystemPromptText(context);
				const lastText = lastMessageText(context);
				if (sys.includes('You are subagent "')) {
					const serialized = JSON.stringify(context.messages);
					childSawParentContext = serialized.includes("alpha-context-token");
					return assistantMsg({ model, content: [{ type: "text", text: "forked-child-reply" }] });
				}
				parentTurns += 1;
				if (parentTurns === 1) {
					return assistantMsg({
						model,
						content: [
							{
								type: "toolCall",
								id: "f1",
								name: "subagent_start",
								arguments: { task: "use parent context", fork: true },
							},
						],
						stopReason: "toolUse",
					});
				}
				if (parentTurns === 2) {
					return assistantMsg({
						model,
						content: [{ type: "toolCall", id: "f2", name: "subagent_wait", arguments: {} }],
						stopReason: "toolUse",
					});
				}
				if (parentTurns === 3) {
					return assistantMsg({
						model,
						content: [{ type: "toolCall", id: "f3", name: "subagent_read", arguments: { id: "sa-1" } }],
						stopReason: "toolUse",
					});
				}
				readOutput = lastText;
				return assistantMsg({ model, content: [{ type: "text", text: "done reading" }] });
			},
			{ mode: "print" },
		);

		try {
			await session.prompt("remember alpha-context-token and fork");
			expect(childSawParentContext).toBe(true);
			expect(readOutput).toContain("forked-child-reply");
		} finally {
			await cleanup();
		}
	});

	it("steers a running subagent mid-turn via subagent_message", async () => {
		let parentTurns = 0;
		let childTurns = 0;
		let childSawSteer = false;

		const { session, cleanup } = await createMockParentSession(
			async (model, context) => {
				const sys = getSystemPromptText(context);
				if (sys.includes('You are subagent "')) {
					childTurns += 1;
					const serialized = JSON.stringify(context.messages);
					if (serialized.includes("switch-to-plan-B")) {
						childSawSteer = true;
						return assistantMsg({ model, content: [{ type: "text", text: "executed plan B" }] });
					}
					if (childTurns === 1) {
						await new Promise((r) => setTimeout(r, 80));
						return assistantMsg({
							model,
							content: [{ type: "toolCall", id: "ch_r", name: "subagent_read", arguments: {} }],
							stopReason: "toolUse",
						});
					}
					return assistantMsg({ model, content: [{ type: "text", text: "executed plan A" }] });
				}
				parentTurns += 1;
				if (parentTurns === 1) {
					return assistantMsg({
						model,
						content: [{ type: "toolCall", id: "st_s", name: "subagent_start", arguments: { task: "do plan A" } }],
						stopReason: "toolUse",
					});
				}
				if (parentTurns === 2) {
					return assistantMsg({
						model,
						content: [
							{
								type: "toolCall",
								id: "st_m",
								name: "subagent_message",
								arguments: { id: "sa-1", message: "switch-to-plan-B" },
							},
						],
						stopReason: "toolUse",
					});
				}
				if (parentTurns === 3) {
					return assistantMsg({
						model,
						content: [{ type: "toolCall", id: "st_w", name: "subagent_wait", arguments: { ids: ["sa-1"] } }],
						stopReason: "toolUse",
					});
				}
				return assistantMsg({
					model,
					content: [{ type: "text", text: `steered result: ${lastMessageText(context)}` }],
				});
			},
			{ mode: "print" },
		);

		try {
			await session.prompt("start and steer");
			expect(childSawSteer).toBe(true);
		} finally {
			await cleanup();
		}
	});

	it("handles a nested helper finishing while depth-1 wait is unwinding without double-prompting", async () => {
		let parentTurns = 0;
		let depth1Turns = 0;
		let depth1Errors = 0;

		const { session, cleanup } = await createMockParentSession(
			async (model, context) => {
				const sys = getSystemPromptText(context);
				const lastText = lastMessageText(context);

				if (sys.includes("depth 2/2")) {
					return assistantMsg({ model, content: [{ type: "text", text: "fast-helper-ok" }] });
				}

				if (sys.includes("depth 1/2")) {
					depth1Turns += 1;
					if (depth1Turns === 1) {
						return assistantMsg({
							model,
							content: [{ type: "toolCall", id: "r_d1_s", name: "subagent_start", arguments: { task: "fast helper" } }],
							stopReason: "toolUse",
						});
					}
					if (depth1Turns === 2) {
						return assistantMsg({
							model,
							content: [{ type: "toolCall", id: "r_d1_w", name: "subagent_wait", arguments: {} }],
							stopReason: "toolUse",
						});
					}
					return assistantMsg({ model, content: [{ type: "text", text: `depth1 got: ${lastText}` }] });
				}

				parentTurns += 1;
				if (parentTurns === 1) {
					return assistantMsg({
						model,
						content: [{ type: "toolCall", id: "r_p_s", name: "subagent_start", arguments: { task: "run fast nested" } }],
						stopReason: "toolUse",
					});
				}
				if (parentTurns === 2) {
					return assistantMsg({
						model,
						content: [{ type: "toolCall", id: "r_p_w", name: "subagent_wait", arguments: {} }],
						stopReason: "toolUse",
					});
				}
				if (lastText.includes("failed") || lastText.includes("already processing")) {
					depth1Errors += 1;
				}
				return assistantMsg({ model, content: [{ type: "text", text: `parent done: ${lastText}` }] });
			},
			{ mode: "print", maxConcurrency: 4, maxDepth: 2 },
		);

		try {
			await session.prompt("test fast nested unwind");
			expect(depth1Errors).toBe(0);
			expect(finalAssistantText(session.messages)).toContain("fast-helper-ok");
		} finally {
			await cleanup();
		}
	});
});
