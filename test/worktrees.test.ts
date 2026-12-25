import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import { parseSubagentId } from "../src/types.ts";
import {
	createSubagentWorktree,
	isWorktreeDirty,
	removeSubagentWorktree,
	summarizeWorktree,
} from "../src/worktrees.ts";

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

describe("Git worktrees", () => {
	it("creates an isolated worktree branch, tracks dirty state and edits, and removes cleanly", () => {
		const repo = makeTempDir("pi-wt-repo-");
		const wtParent = makeTempDir("pi-wt-out-");
		execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
		writeFileSync(join(repo, "hello.txt"), "initial\n");
		execFileSync("git", ["add", "hello.txt"], { cwd: repo });
		execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });

		const wtPath = join(wtParent, "sa-1");
		const wt = createSubagentWorktree({
			repoCwd: repo,
			subagentId: parseSubagentId("sa-1"),
			targetPath: wtPath,
		});
		expect(existsSync(join(wt.path, "hello.txt"))).toBe(true);
		expect(wt.branch).toMatch(/^subagent\/sa-1-/);
		expect(isWorktreeDirty(wt)).toBe(false);
		expect(summarizeWorktree(wt)).toContain("no changes");

		writeFileSync(join(wt.path, "hello.txt"), "changed in worktree\n");
		expect(isWorktreeDirty(wt)).toBe(true);
		expect(summarizeWorktree(wt)).toContain("1 uncommitted file");

		execFileSync("git", ["add", "hello.txt"], { cwd: wt.path });
		execFileSync("git", ["commit", "-m", "worktree change"], { cwd: wt.path, stdio: "ignore" });
		expect(isWorktreeDirty(wt)).toBe(true);
		expect(summarizeWorktree(wt)).toContain("1 commit");

		removeSubagentWorktree({ repoCwd: repo, worktree: wt });
		expect(existsSync(wt.path)).toBe(false);
	});

	it("reports a clear error for an unborn repository with no commits", () => {
		const repo = makeTempDir("pi-wt-unborn-");
		const wtParent = makeTempDir("pi-wt-unborn-out-");
		execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
		expect(() =>
			createSubagentWorktree({
				repoCwd: repo,
				subagentId: parseSubagentId("sa-1"),
				targetPath: join(wtParent, "sa-1"),
			}),
		).toThrow(/no commits yet/i);
	});
});
