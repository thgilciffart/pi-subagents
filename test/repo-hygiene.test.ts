import { execFileSync } from "node:child_process";
import { describe, expect, it } from "bun:test";

describe("Repository hygiene", () => {
	it("tracks no runtime transcripts, credentials, or .subagents artifacts and allows project agent profiles", () => {
		const tracked = execFileSync("git", ["ls-files"], { encoding: "utf8" })
			.split("\n")
			.filter(Boolean);

		expect(tracked.filter((p) => p.endsWith(".jsonl"))).toEqual([]);
		expect(tracked.filter((p) => p.includes(".subagents/"))).toEqual([]);
		expect(
			tracked.filter((p) => /(^|\/)(\.env(\..+)?|auth\.json|.*\.pem|.*\.key)$/i.test(p)),
		).toEqual([]);

		let ignored = false;
		try {
			execFileSync("git", ["check-ignore", "-q", ".pi/agents/example.md"]);
			ignored = true;
		} catch {
			ignored = false;
		}
		expect(ignored).toBe(false);
	});
});
