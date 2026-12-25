import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRegistry, ScopedModel } from "@earendil-works/pi-coding-agent";
import type { AutocompleteProvider } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, mock } from "bun:test";
import { findAgentDefinition, loadAgentDefinitions } from "../src/agents.ts";
import { loadConfig, saveConfig } from "../src/config.ts";
import {
	createModelAutocompleteProvider,
	extractModelMentions,
	type ModelLookupContext,
	resolveSubagentModel,
} from "../src/models.ts";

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

function fakeModel(options: { provider: string; id: string; name?: string }): Model<Api> {
	return {
		provider: options.provider,
		id: options.id,
		name: options.name ?? options.id,
		api: "openai-completions",
		baseUrl: "http://localhost",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	};
}

function fakeCtx(models: Model<Api>[], scopedModels: ScopedModel[] = []): ModelLookupContext {
	const registry: Pick<ModelRegistry, "find" | "getAvailable" | "getAll"> = {
		find(provider: string, modelId: string) {
			return models.find((m) => m.provider === provider && m.id === modelId);
		},
		getAvailable() {
			return models;
		},
		getAll() {
			return models;
		},
	};
	return { modelRegistry: registry as ModelRegistry, scopedModels };
}

describe("Agent profiles and config trust boundaries", () => {
	it("loads global and project agents when trusted, and skips project files when untrusted", () => {
		const cwd = makeTempDir("pi-agents-proj-");
		const agentDir = makeTempDir("pi-agents-global-");

		mkdirSync(join(agentDir, "agents"), { recursive: true });
		mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });

		writeFileSync(
			join(agentDir, "agents", "reviewer.md"),
			`---\nname: reviewer\ndescription: Global reviewer\nmodel: deepseek/deepseek-flash\nthinking: max\n---\nReview code carefully.\n`,
		);
		writeFileSync(
			join(cwd, ".pi", "agents", "reviewer.md"),
			`---\nname: reviewer\ndescription: Project reviewer\nmodel: fireworks/accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast\n---\nReview project conventions.\n`,
		);
		writeFileSync(
			join(cwd, ".pi", "agents", "explorer.md"),
			`---\ndescription: Codebase explorer\n---\nSearch files thoroughly.\n`,
		);
		writeFileSync(join(cwd, ".pi", "subagents.json"), JSON.stringify({ maxConcurrency: 9, maxDepth: 4 }));

		const trusted = loadAgentDefinitions({ cwd, agentDir, projectTrusted: true });
		expect(trusted.size).toBe(2);
		expect(findAgentDefinition(trusted, "Reviewer")?.description).toBe("Project reviewer");
		expect(loadConfig({ cwd, agentDir, projectTrusted: true })).toEqual({
			maxConcurrency: 9,
			maxDepth: 4,
		});

		const untrusted = loadAgentDefinitions({ cwd, agentDir, projectTrusted: false });
		expect(untrusted.size).toBe(1);
		const globalReviewer = findAgentDefinition(untrusted, "reviewer");
		expect(globalReviewer?.description).toBe("Global reviewer");
		expect(globalReviewer?.thinkingLevel).toBe("max");
		expect(loadConfig({ cwd, agentDir, projectTrusted: false })).toEqual({
			maxConcurrency: 8,
			maxDepth: 2,
		});
	});

	it("persists global and project settings with saveConfig and validates bounds", () => {
		const cwd = makeTempDir("pi-cfg-proj-");
		const agentDir = makeTempDir("pi-cfg-global-");

		saveConfig({ scope: "global", cwd, agentDir, patch: { maxConcurrency: 12, maxDepth: 3 } });
		expect(loadConfig({ cwd, agentDir, projectTrusted: true })).toEqual({
			maxConcurrency: 12,
			maxDepth: 3,
		});

		saveConfig({ scope: "project", cwd, agentDir, patch: { maxConcurrency: 16 } });
		expect(loadConfig({ cwd, agentDir, projectTrusted: true })).toEqual({
			maxConcurrency: 16,
			maxDepth: 3,
		});
		expect(loadConfig({ cwd, agentDir, projectTrusted: false })).toEqual({
			maxConcurrency: 12,
			maxDepth: 3,
		});

		expect(() =>
			saveConfig({ scope: "global", cwd, agentDir, patch: { maxConcurrency: 999 } }),
		).toThrow(/between 1 and 64/);
	});
});

describe("Model resolution and @model: autocomplete", () => {
	const m1 = fakeModel({
		provider: "fireworks",
		id: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
		name: "DeepSeek V4.1 Flash Ultrafast",
	});
	const m2 = fakeModel({
		provider: "deepseek",
		id: "deepseek-flash",
		name: "DeepSeek Flash",
	});
	const m3 = fakeModel({
		provider: "anthropic",
		id: "claude-sonnet-5-6",
		name: "Claude Sonnet",
	});
	const m4 = fakeModel({
		provider: "openai",
		id: "gpt-4.1",
		name: "GPT 4.1",
	});

	it("resolves provider/id with slashes, max thinking suffix, bare id, and rejects ambiguous matches", () => {
		const ctx = fakeCtx([m1, m2, m3, m4], [{ model: m2, thinkingLevel: "max" }]);

		const exact = resolveSubagentModel({
			spec: "fireworks/accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast:max",
			ctx,
		});
		expect(exact.kind).toBe("resolved");
		if (exact.kind === "resolved") {
			expect(exact.model.id).toBe(m1.id);
			expect(exact.thinkingLevel).toBe("max");
		}

		const bare = resolveSubagentModel({ spec: "deepseek-flash", ctx });
		expect(bare.kind).toBe("resolved");
		if (bare.kind === "resolved") {
			expect(bare.model.id).toBe("deepseek-flash");
			expect(bare.thinkingLevel).toBe("max");
		}

		const dupCtx = fakeCtx([
			fakeModel({ provider: "a", id: "shared-id" }),
			fakeModel({ provider: "b", id: "shared-id" }),
		]);
		const ambiguous = resolveSubagentModel({ spec: "shared-id", ctx: dupCtx });
		expect(ambiguous.kind).toBe("error");
		if (ambiguous.kind === "error") {
			expect(ambiguous.error).toContain("Ambiguous");
		}
	});

	it("extracts dotted model IDs, thinking suffixes, and backtick-wrapped @model: mentions cleanly", () => {
		const mentions = extractModelMentions(
			"use `@model:openai/gpt-4.1:high` and @model:fireworks/accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast.",
		);
		expect(mentions).toEqual([
			"openai/gpt-4.1:high",
			"fireworks/accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
		]);
	});

	it("shows scoped models for @model: and falls back to available models when unscoped", async () => {
		const baseSuggestions = mock(async () => ({
			items: [{ value: "@README.md", label: "README.md" }],
			prefix: "@README",
		}));
		const baseApply: AutocompleteProvider["applyCompletion"] = (lines, line, col) => ({
			lines,
			cursorLine: line,
			cursorCol: col,
		});
		const baseProvider: AutocompleteProvider = {
			triggerCharacters: ["@"],
			getSuggestions: baseSuggestions,
			applyCompletion: baseApply,
		};

		const scopedCtx = fakeCtx([m1, m2, m3], [{ model: m1, thinkingLevel: "medium" }]);
		const scopedProvider = createModelAutocompleteProvider({
			getContext: () => scopedCtx,
			current: baseProvider,
		});

		const res = await scopedProvider.getSuggestions(
			["use @model:"],
			0,
			"use @model:".length,
			{ signal: new AbortController().signal },
		);
		expect(res?.prefix).toBe("@model:");
		expect(res?.items).toHaveLength(1);
		const firstItem = res?.items[0];
		expect(firstItem?.value).toBe(
			"@model:fireworks/accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast:medium",
		);
		if (!res || !firstItem) throw new Error("Expected autocomplete suggestion");

		const applied = scopedProvider.applyCompletion(
			["use @model:"],
			0,
			"use @model:".length,
			firstItem,
			res.prefix,
		);
		expect(applied.lines[0]).toBe(
			"use @model:fireworks/accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast:medium ",
		);
		expect(applied.cursorCol).toBe(applied.lines[0].length);

		const fileRes = await scopedProvider.getSuggestions(
			["read @README"],
			0,
			"read @README".length,
			{ signal: new AbortController().signal },
		);
		expect(baseSuggestions).toHaveBeenCalledTimes(1);
		expect(fileRes?.items[0].value).toBe("@README.md");

		const unscopedCtx = fakeCtx([m1, m2, m3], []);
		const unscopedProvider = createModelAutocompleteProvider({
			getContext: () => unscopedCtx,
			current: baseProvider,
		});
		const filtered = await unscopedProvider.getSuggestions(
			["@model:sonnet"],
			0,
			"@model:sonnet".length,
			{ signal: new AbortController().signal },
		);
		expect(filtered?.items.map((i) => i.value)).toEqual(["@model:anthropic/claude-sonnet-5-6"]);
	});
});
