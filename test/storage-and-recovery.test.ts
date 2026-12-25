import { appendFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "bun:test";
import {
	formatRecoveryNote,
	inspectSessionFile,
	repairOrphanedToolCalls,
	SubagentStore,
	writeForkedSessionFromContext,
} from "../src/storage.ts";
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

describe("SubagentStore and crash recovery", () => {
	it("stores subagent files under .subagents/<parentSessionId> beside the parent session", () => {
		const sessionDir = makeTempDir("pi-sub-store-");
		const parentSessionFile = join(sessionDir, "2026-12-25_parent-abc.jsonl");
		const store = new SubagentStore({
			parentSessionFile,
			parentSessionId: "parent-abc",
		});

		expect(store.rootDir).toBe(join(sessionDir, ".subagents", "parent-abc"));
		const id = store.nextId("Explore");
		expect(id).toBe(parseSubagentId("explore-1"));
		expect(store.sessionFileFor(id)).toBe(
			join(sessionDir, ".subagents", "parent-abc", "explore-1.jsonl"),
		);
	});

	it("marks active subagents as interrupted, preserves pending recovery across reloads, and repairs trailing tool calls", () => {
		const sessionDir = makeTempDir("pi-sub-crash-");
		const parentSessionFile = join(sessionDir, "parent.jsonl");
		const parentSessionId = parseParentSessionId("sess-1");

		const store1 = new SubagentStore({
			parentSessionFile,
			parentSessionId,
		});
		const id1 = parseSubagentId("sa-1");
		const id2 = parseSubagentId("sa-2");
		const file1 = store1.sessionFileFor(id1);
		const sm = SessionManager.open(file1, store1.rootDir, sessionDir);
		sm.appendMessage({ role: "user", content: "edit config.ts", timestamp: 1 });
		sm.appendMessage({
			role: "assistant",
			api: "openai-completions",
			provider: "mock",
			model: "m1",
			content: [
				{ type: "text", text: "Updating config.ts" },
				{ type: "toolCall", id: "tc_write_1", name: "edit", arguments: { path: "config.ts" } },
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
		appendFileSync(file1, '{"type":"message","broken":', "utf8");

		store1.put({
			id: id1,
			parentSessionId,
			depth: 1,
			task: "edit config.ts",
			cwd: sessionDir,
			sessionFile: file1,
			status: "running",
			startedAt: 1,
			createdAt: 1,
			updatedAt: 2,
			notified: false,
		});
		store1.put({
			id: id2,
			parentSessionId,
			depth: 1,
			task: "already done",
			cwd: sessionDir,
			sessionFile: store1.sessionFileFor(id2),
			status: "completed",
			summary: "done",
			finishedAt: 2,
			createdAt: 1,
			updatedAt: 2,
			notified: true,
		});

		const store2 = new SubagentStore({
			parentSessionFile,
			parentSessionId,
		});
		const recovered = store2.recoverInterrupted();

		expect(recovered).toHaveLength(1);
		expect(recovered[0].id).toBe(id1);
		expect(recovered[0].status).toBe("interrupted");
		if (recovered[0].status === "interrupted") {
			expect(recovered[0].unansweredToolCalls).toEqual([{ id: "tc_write_1", name: "edit" }]);
		}
		expect(store2.get(id2)?.status).toBe("completed");

		const note = formatRecoveryNote(recovered);
		expect(note).toContain("sa-1");
		expect(note).toContain("unanswered tools: edit");
		expect(note).toContain("Check side effects");

		const store3 = new SubagentStore({
			parentSessionFile,
			parentSessionId,
		});
		expect(store3.recoverInterrupted()).toHaveLength(1);
		store3.acknowledgeRecovery();
		const store4 = new SubagentStore({
			parentSessionFile,
			parentSessionId,
		});
		expect(store4.recoverInterrupted()).toHaveLength(0);

		const reopened = SessionManager.open(file1, store2.rootDir, sessionDir);
		const repaired = repairOrphanedToolCalls(reopened);
		expect(repaired).toEqual([{ id: "tc_write_1", name: "edit" }]);
		expect(inspectSessionFile(file1).unansweredToolCalls).toEqual([]);
	});

	it("never reuses an existing transcript id when index.json is corrupt", () => {
		const sessionDir = makeTempDir("pi-sub-corrupt-");
		const parentSessionFile = join(sessionDir, "parent.jsonl");
		const store1 = new SubagentStore({
			parentSessionFile,
			parentSessionId: "sess-corrupt",
		});
		const firstId = store1.nextId("sa");
		expect(firstId).toBe(parseSubagentId("sa-1"));
		const firstFile = store1.sessionFileFor(firstId);
		writeFileSync(firstFile, '{"type":"session","version":3}\n', "utf8");
		writeFileSync(store1.indexPath, "{not-valid-json", "utf8");

		const store2 = new SubagentStore({
			parentSessionFile,
			parentSessionId: "sess-corrupt",
		});
		expect(store2.nextId("sa")).toBe(parseSubagentId("sa-2"));
	});

	it("forks effective session context (including context edits) and records target cwd in header", () => {
		const dir = makeTempDir("pi-sub-fork-ctx-");
		const targetCwd = makeTempDir("pi-sub-fork-wt-");
		const parentSm = SessionManager.inMemory(dir);
		const msgId = parentSm.appendMessage({
			role: "user",
			content: "secret-before-edit",
			timestamp: 1,
		});
		parentSm.appendContextEdit(msgId, { content: "redacted-after-edit" });

		const childFile = join(dir, "forked-child.jsonl");
		writeForkedSessionFromContext({
			messages: parentSm.buildSessionContext().messages,
			sessionFile: childFile,
			cwd: targetCwd,
		});

		const reopened = SessionManager.open(childFile, dir);
		expect(reopened.getHeader()?.cwd).toBe(targetCwd);
		const serialized = JSON.stringify(reopened.buildSessionContext().messages);
		expect(serialized).toContain("redacted-after-edit");
		expect(serialized).not.toContain("secret-before-edit");
	});
});
