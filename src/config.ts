import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import type { SubagentsConfig } from "./types.ts";

export const MAX_CONCURRENCY_LIMIT = 64;
export const MAX_DEPTH_LIMIT = 8;

export const DEFAULT_CONFIG: SubagentsConfig = {
	maxConcurrency: 8,
	maxDepth: 2,
};

export type ConfigScope = "global" | "project";

const ConfigFileSchema = Type.Object(
	{
		maxConcurrency: Type.Optional(Type.Unknown()),
		maxDepth: Type.Optional(Type.Unknown()),
	},
	{ additionalProperties: true },
);

export function parseBoundedInt(value: unknown, max: number): number | undefined {
	if (typeof value === "number") {
		return Number.isSafeInteger(value) && value >= 1 && value <= max ? value : undefined;
	}
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (!/^\d{1,4}$/.test(trimmed)) return undefined;
		const parsed = Number.parseInt(trimmed, 10);
		return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= max ? parsed : undefined;
	}
	return undefined;
}

type ConfigFileData = Static<typeof ConfigFileSchema>;

function readConfigFile(path: string): ConfigFileData | undefined {
	if (!existsSync(path)) return undefined;
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		return Value.Check(ConfigFileSchema, parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function atomicWriteConfig(options: { targetPath: string; content: string }): void {
	const dir = dirname(options.targetPath);
	if (!existsSync(dir)) {
		mkdirSync(dir, { recursive: true });
	}
	const tempPath = `${options.targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	let fd: number | undefined;
	try {
		fd = openSync(tempPath, "wx", 0o600);
		writeSync(fd, options.content, undefined, "utf8");
		fsyncSync(fd);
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

export function getConfigPath(options: {
	scope: ConfigScope;
	cwd: string;
	agentDir?: string;
}): string {
	const agentDir = options.agentDir ?? getAgentDir();
	return options.scope === "project"
		? join(options.cwd, ".pi", "subagents.json")
		: join(agentDir, "subagents.json");
}

export interface LoadConfigOptions {
	cwd: string;
	agentDir?: string;
	projectTrusted?: boolean;
	override?: Partial<SubagentsConfig>;
}

export function loadConfig(options: LoadConfigOptions): SubagentsConfig {
	const agentDir = options.agentDir ?? getAgentDir();
	const globalCfg = readConfigFile(getConfigPath({ scope: "global", cwd: options.cwd, agentDir }));
	const projectCfg =
		options.projectTrusted === false
			? undefined
			: readConfigFile(getConfigPath({ scope: "project", cwd: options.cwd, agentDir }));

	const maxConcurrency =
		parseBoundedInt(options.override?.maxConcurrency, MAX_CONCURRENCY_LIMIT) ??
		parseBoundedInt(process.env.PI_SUBAGENTS_MAX_CONCURRENCY, MAX_CONCURRENCY_LIMIT) ??
		parseBoundedInt(projectCfg?.maxConcurrency, MAX_CONCURRENCY_LIMIT) ??
		parseBoundedInt(globalCfg?.maxConcurrency, MAX_CONCURRENCY_LIMIT) ??
		DEFAULT_CONFIG.maxConcurrency;

	const maxDepth =
		parseBoundedInt(options.override?.maxDepth, MAX_DEPTH_LIMIT) ??
		parseBoundedInt(process.env.PI_SUBAGENTS_MAX_DEPTH, MAX_DEPTH_LIMIT) ??
		parseBoundedInt(projectCfg?.maxDepth, MAX_DEPTH_LIMIT) ??
		parseBoundedInt(globalCfg?.maxDepth, MAX_DEPTH_LIMIT) ??
		DEFAULT_CONFIG.maxDepth;

	return { maxConcurrency, maxDepth };
}

export interface SaveConfigOptions {
	scope: ConfigScope;
	cwd: string;
	agentDir?: string;
	patch: Partial<SubagentsConfig>;
}

export function saveConfig(options: SaveConfigOptions): { path: string; saved: Partial<SubagentsConfig> } {
	const path = getConfigPath({
		scope: options.scope,
		cwd: options.cwd,
		agentDir: options.agentDir,
	});
	const existing = readConfigFile(path) ?? {};
	const next: ConfigFileData = { ...existing };

	if (options.patch.maxConcurrency !== undefined) {
		const valid = parseBoundedInt(options.patch.maxConcurrency, MAX_CONCURRENCY_LIMIT);
		if (valid === undefined) {
			throw new Error(`maxConcurrency must be an integer between 1 and ${MAX_CONCURRENCY_LIMIT}.`);
		}
		next.maxConcurrency = valid;
	}
	if (options.patch.maxDepth !== undefined) {
		const valid = parseBoundedInt(options.patch.maxDepth, MAX_DEPTH_LIMIT);
		if (valid === undefined) {
			throw new Error(`maxDepth must be an integer between 1 and ${MAX_DEPTH_LIMIT}.`);
		}
		next.maxDepth = valid;
	}

	atomicWriteConfig({ targetPath: path, content: `${JSON.stringify(next, null, 2)}\n` });
	return {
		path,
		saved: {
			maxConcurrency: parseBoundedInt(next.maxConcurrency, MAX_CONCURRENCY_LIMIT),
			maxDepth: parseBoundedInt(next.maxDepth, MAX_DEPTH_LIMIT),
		},
	};
}
