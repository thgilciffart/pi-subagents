import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import type { SubagentId, WorktreeInfo } from "./types.ts";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 15_000;

function runGit(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		timeout: GIT_TIMEOUT_MS,
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

async function runGitAsync(cwd: string, args: string[]): Promise<string> {
	const { stdout } = await execFileAsync("git", args, {
		cwd,
		encoding: "utf8",
		timeout: GIT_TIMEOUT_MS,
	});
	return stdout.trim();
}

function parseBranchFromStatusHeader(headerLine: string | undefined, fallbackBranch: string): string {
	if (!headerLine || !headerLine.startsWith("## ")) return fallbackBranch;
	const raw = headerLine.slice(3).trim();
	if (raw.startsWith("HEAD (no branch)")) return `${fallbackBranch} (detached)`;
	const trackingIdx = raw.indexOf("...");
	return trackingIdx >= 0 ? raw.slice(0, trackingIdx) : raw;
}

function formatWorktreeSummaryParts(worktree: WorktreeInfo, statusOutput: string, commitsOutput: string): string {
	const lines = statusOutput ? statusOutput.split("\n").filter(Boolean) : [];
	const branchLabel = parseBranchFromStatusHeader(lines[0], worktree.branch);
	const changedCount = lines.length > 0 && lines[0].startsWith("## ") ? lines.length - 1 : lines.length;
	const commitCount = Number.parseInt(commitsOutput, 10) || 0;
	const parts = [`branch ${branchLabel}`, `path ${worktree.path}`];
	if (commitCount > 0) parts.push(`${commitCount} commit${commitCount === 1 ? "" : "s"}`);
	if (changedCount > 0) {
		parts.push(`${changedCount} uncommitted file${changedCount === 1 ? "" : "s"}`);
	}
	if (commitCount === 0 && changedCount === 0) {
		parts.push("no changes");
	}
	return parts.join(", ");
}

export function createSubagentWorktree(options: {
	repoCwd: string;
	subagentId: SubagentId;
	targetPath: string;
}): WorktreeInfo {
	let topLevel: string;
	let baseCommit: string;
	try {
		const combined = runGit(options.repoCwd, ["rev-parse", "--show-toplevel", "--verify", "HEAD"]);
		const lines = combined.split("\n").map((l) => l.trim()).filter(Boolean);
		if (lines.length < 2) {
			throw new Error("incomplete rev-parse output");
		}
		topLevel = lines[0];
		baseCommit = lines[1];
	} catch {
		try {
			topLevel = runGit(options.repoCwd, ["rev-parse", "--show-toplevel"]);
		} catch {
			throw new Error(`Worktree requested, but "${options.repoCwd}" is not inside a Git repository.`);
		}
		throw new Error(`Worktree requested, but "${topLevel}" has no commits yet.`);
	}

	const branch = `subagent/${options.subagentId}-${Date.now().toString(36)}`;
	try {
		runGit(topLevel, ["worktree", "add", "-b", branch, options.targetPath, baseCommit]);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new Error(`Failed to create worktree at "${options.targetPath}": ${message}`);
	}

	return {
		path: options.targetPath,
		branch,
		baseCommit,
	};
}

export function summarizeWorktree(worktree: WorktreeInfo): string | undefined {
	if (!existsSync(worktree.path)) return undefined;
	try {
		const status = runGit(worktree.path, ["status", "--porcelain=v1", "--branch", "--untracked-files=all"]);
		const commits = runGit(worktree.path, ["rev-list", "--count", `${worktree.baseCommit}..HEAD`]);
		return formatWorktreeSummaryParts(worktree, status, commits);
	} catch {
		return `branch ${worktree.branch}, path ${worktree.path}`;
	}
}

export async function summarizeWorktreeAsync(worktree: WorktreeInfo): Promise<string | undefined> {
	if (!existsSync(worktree.path)) return undefined;
	try {
		const [status, commits] = await Promise.all([
			runGitAsync(worktree.path, ["status", "--porcelain=v1", "--branch", "--untracked-files=all"]),
			runGitAsync(worktree.path, ["rev-list", "--count", `${worktree.baseCommit}..HEAD`]),
		]);
		return formatWorktreeSummaryParts(worktree, status, commits);
	} catch {
		return `branch ${worktree.branch}, path ${worktree.path}`;
	}
}

export function isWorktreeDirty(worktree: WorktreeInfo): boolean {
	if (!existsSync(worktree.path)) return false;
	try {
		const status = runGit(worktree.path, ["status", "--porcelain=v1", "--untracked-files=all"]);
		if (status.length > 0) return true;
		const commits = runGit(worktree.path, ["rev-list", "--count", `${worktree.baseCommit}..HEAD`]);
		return (Number.parseInt(commits, 10) || 0) > 0;
	} catch {
		return true;
	}
}

export function removeSubagentWorktree(options: {
	repoCwd: string;
	worktree: WorktreeInfo;
	force?: boolean;
}): void {
	if (!existsSync(options.worktree.path)) return;
	const args = options.force
		? ["worktree", "remove", "--force", options.worktree.path]
		: ["worktree", "remove", options.worktree.path];
	runGit(options.repoCwd, args);
}
