import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, extname, join, relative, resolve } from "node:path";
import { getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { type AgentDefinition, parseThinkingLevel } from "./types.ts";

const MAX_AGENT_FILE_BYTES = 256 * 1024;

interface CachedDirAgents {
	dirMtimeMs: number;
	fileSignature: string;
	agents: AgentDefinition[];
}

const dirAgentsCache = new Map<string, CachedDirAgents>();

const AgentFrontmatterSchema = Type.Object(
	{
		name: Type.Optional(Type.String()),
		description: Type.Optional(Type.String()),
		model: Type.Optional(Type.String()),
		thinking: Type.Optional(Type.String()),
		thinkingLevel: Type.Optional(Type.String()),
	},
	{ additionalProperties: true },
);

function isContainedRegularFile(options: { realDir: string; fullPath: string }): { size: number; mtimeMs: number } | undefined {
	try {
		const stat = lstatSync(options.fullPath);
		if (!stat.isFile() || stat.size > MAX_AGENT_FILE_BYTES) return undefined;
		const realFile = realpathSync(options.fullPath);
		const rel = relative(resolve(options.realDir), resolve(realFile));
		if (rel.length === 0 || rel.startsWith("..") || rel.includes("..")) return undefined;
		return { size: stat.size, mtimeMs: stat.mtimeMs };
	} catch {
		return undefined;
	}
}

function loadAgentsFromDir(dir: string): AgentDefinition[] {
	if (!existsSync(dir)) {
		dirAgentsCache.delete(dir);
		return [];
	}
	let dirMtimeMs: number;
	let entries: string[];
	try {
		dirMtimeMs = statSync(dir).mtimeMs;
		entries = readdirSync(dir);
	} catch {
		dirAgentsCache.delete(dir);
		return [];
	}

	const mdEntries = entries.filter((entry) => extname(entry).toLowerCase() === ".md").sort();
	if (mdEntries.length === 0) {
		dirAgentsCache.set(dir, { dirMtimeMs, fileSignature: "", agents: [] });
		return [];
	}

	const sigParts: string[] = [];
	for (const entry of mdEntries) {
		try {
			const st = lstatSync(join(dir, entry));
			sigParts.push(`${entry}:${st.mtimeMs}:${st.size}`);
		} catch {
			sigParts.push(`${entry}:err`);
		}
	}
	const fileSignature = sigParts.join("|");
	const cached = dirAgentsCache.get(dir);
	if (cached && cached.dirMtimeMs === dirMtimeMs && cached.fileSignature === fileSignature) {
		return cached.agents;
	}

	let realDir: string;
	try {
		realDir = realpathSync(dir);
	} catch {
		return [];
	}

	const agents: AgentDefinition[] = [];
	for (const entry of mdEntries) {
		const fullPath = join(dir, entry);
		if (!isContainedRegularFile({ realDir, fullPath })) continue;
		try {
			const raw = readFileSync(fullPath, "utf8");
			const parsed = parseFrontmatter(raw);
			const fm = Value.Check(AgentFrontmatterSchema, parsed.frontmatter) ? parsed.frontmatter : {};
			const name =
				typeof fm.name === "string" && fm.name.trim().length > 0
					? fm.name.trim()
					: basename(entry, extname(entry));
			const description = typeof fm.description === "string" ? fm.description.trim() : "";
			const model =
				typeof fm.model === "string" && fm.model.trim().length > 0 ? fm.model.trim() : undefined;
			const thinkingLevel = parseThinkingLevel(fm.thinking ?? fm.thinkingLevel);
			agents.push({
				name,
				description,
				instructions: parsed.body.trim(),
				model,
				thinkingLevel,
				sourcePath: fullPath,
			});
		} catch {
			continue;
		}
	}
	dirAgentsCache.set(dir, { dirMtimeMs, fileSignature, agents });
	return agents;
}

export interface LoadAgentsOptions {
	cwd: string;
	agentDir?: string;
	projectTrusted?: boolean;
}

export function loadAgentDefinitions(options: LoadAgentsOptions): Map<string, AgentDefinition> {
	const agentDir = options.agentDir ?? getAgentDir();
	const result = new Map<string, AgentDefinition>();
	const dirsLowestPrecedenceFirst = [join(agentDir, "agents")];
	if (options.projectTrusted !== false) {
		dirsLowestPrecedenceFirst.push(join(options.cwd, ".pi", "agents"));
	}
	for (const dir of dirsLowestPrecedenceFirst) {
		for (const agent of loadAgentsFromDir(dir)) {
			result.set(agent.name.toLowerCase(), agent);
		}
	}
	return result;
}

export function findAgentDefinition(
	agents: ReadonlyMap<string, AgentDefinition>,
	name: string,
): AgentDefinition | undefined {
	return agents.get(name.trim().toLowerCase());
}

export function formatAgentsPromptSection(
	agents: ReadonlyMap<string, AgentDefinition>,
): string | undefined {
	if (agents.size === 0) return undefined;
	const lines = ["Available subagent profiles:"];
	for (const agent of agents.values()) {
		const modelSuffix = agent.model ? ` [model: ${agent.model}]` : "";
		const desc = agent.description ? `: ${agent.description}` : "";
		lines.push(`- ${agent.name}${desc}${modelSuffix}`);
	}
	return lines.join("\n");
}
