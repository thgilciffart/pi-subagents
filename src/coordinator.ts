import { statSync } from "node:fs";
import { dirname } from "node:path";
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	buildSessionContext,
	createAgentSession,
	createCodemodeExtension,
	createMcpExtension,
	createToolSearchExtension,
	DefaultResourceLoader,
	type ExtensionContext,
	getAgentDir,
	type InlineExtension,
	type ModelRuntime,
	type ResourceLoader,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { findAgentDefinition, formatAgentsPromptSection, loadAgentDefinitions } from "./agents.ts";
import { type ChildSpawnContext, runWithChildContext, type SubagentOwnerContext } from "./child-context.ts";
import { formatModelId, getModelRuntime, resolveSubagentModel } from "./models.ts";
import {
	inspectMessages,
	inspectSessionFile,
	repairOrphanedToolCalls,
	SubagentStore,
	truncateInline,
	writeForkedSessionFromContext,
} from "./storage.ts";
import {
	type AgentDefinition,
	isTerminalStatus,
	type MessageAction,
	type OwnerContext,
	parseSubagentId,
	type ReadSubagentOptions,
	type StartSubagentInput,
	type SubagentId,
	type SubagentMetrics,
	type SubagentReadResult,
	type SubagentRecord,
	type SubagentRecordBase,
	type SubagentsConfig,
	type WaitResolution,
} from "./types.ts";
import { createSubagentWorktree, removeSubagentWorktree, summarizeWorktree, summarizeWorktreeAsync } from "./worktrees.ts";

interface QueuedTurn {
	subagentId: SubagentId;
	generation: number;
	prompt: string;
	isContinuation: boolean;
}

type ActiveWaiter =
	| {
			kind: "blocking";
			waiterId: number;
			owner: Extract<OwnerContext, { kind: "root" }>;
			ids: [SubagentId, ...SubagentId[]];
			resolveBlocking: (resolution: WaitResolution) => void;
			rejectBlocking: (error: Error) => void;
	  }
	| {
			kind: "async";
			waiterId: number;
			owner: OwnerContext;
			ids: [SubagentId, ...SubagentId[]];
	  };

interface LiveSubagent {
	session: AgentSession;
	unsubscribe: () => void;
	owner: SubagentOwnerContext;
	closing: boolean;
	disposalPromise?: Promise<void>;
}

export type WaitOutcome =
	| { kind: "immediate"; resolution: WaitResolution }
	| { kind: "waiting"; ids: [SubagentId, ...SubagentId[]] };

export interface StopResult {
	cancelled: SubagentRecord[];
	alreadyTerminal: SubagentRecord[];
}

export interface ChildResourceContext {
	cwd: string;
	agentDir: string;
	projectTrusted: boolean;
	nestedExtension: InlineExtension;
	appendInstructions: string[];
}

export interface ChildResources {
	resourceLoader: ResourceLoader;
	settingsManager: SettingsManager;
	alreadyReloaded?: boolean;
}

export type ChildResourceFactory = (context: ChildResourceContext) => Promise<ChildResources>;

export interface CoordinatorOptions {
	store: SubagentStore;
	config: SubagentsConfig;
	agentDir?: string;
	getRootContext: () => ExtensionContext | undefined;
	registerNestedTools: ChildSpawnContext["registerNestedTools"];
	createChildResources?: ChildResourceFactory;
}

export type CoordinatorListener = (records: SubagentRecord[]) => void;

const EXTENSION_PROMPT_OPTIONS = { expandPromptTemplates: false, source: "extension" as const };
const RESOURCE_CACHE_TTL_MS = 30_000;
const CLOSED_STAT_DEBOUNCE_MS = 500;
const STANDBY_POOL_MAX = 2;

interface CachedBaseResources {
	loadedAt: number;
	skills: ReturnType<ResourceLoader["getSkills"]>;
	prompts: ReturnType<ResourceLoader["getPrompts"]>;
	agentsFiles: ReturnType<ResourceLoader["getAgentsFiles"]>;
	systemPrompt: string | undefined;
	appendSystemPrompt: string[];
}

interface StandbyLoaderEntry {
	loadedAt: number;
	loader: DefaultResourceLoader;
	settingsManager: SettingsManager;
	ownerSlot: { current?: SubagentOwnerContext };
}

interface PoolKeyInput {
	cwd: string;
	agentDir: string;
	projectTrusted: boolean;
	allowNested: boolean;
	coordinator: SubagentCoordinator;
	registerNestedTools: ChildSpawnContext["registerNestedTools"];
}

function mergeByFilePath<T extends { filePath: string }, D>(
	baseItems: readonly T[],
	baseDiagnostics: readonly D[],
	extraItems: readonly T[],
	extraDiagnostics: readonly D[],
): { items: T[]; diagnostics: D[] } {
	if (extraItems.length === 0 && extraDiagnostics.length === 0) {
		return { items: [...baseItems], diagnostics: [...baseDiagnostics] };
	}
	const seen = new Set(baseItems.map((item) => item.filePath));
	const items = [...baseItems];
	for (const item of extraItems) {
		if (!seen.has(item.filePath)) {
			seen.add(item.filePath);
			items.push(item);
		}
	}
	return { items, diagnostics: [...baseDiagnostics, ...extraDiagnostics] };
}

function withAppendInstructions(loader: ResourceLoader, extra: readonly string[]): ResourceLoader {
	if (extra.length === 0) return loader;
	return {
		getExtensions: () => loader.getExtensions(),
		getSkills: () => loader.getSkills(),
		getPrompts: () => loader.getPrompts(),
		getThemes: () => loader.getThemes(),
		getAgentsFiles: () => loader.getAgentsFiles(),
		getSystemPrompt: () => loader.getSystemPrompt(),
		getSystemPromptSource: () => loader.getSystemPromptSource(),
		getAppendSystemPrompt: () => [...loader.getAppendSystemPrompt(), ...extra],
		getAppendSystemPromptSources: () => loader.getAppendSystemPromptSources(),
		extendResources: (paths) => loader.extendResources(paths),
		reload: (opts) => loader.reload(opts),
	};
}

class ChildResourcePool {
	private readonly baseEntries = new Map<string, CachedBaseResources>();
	private readonly baseInFlight = new Map<string, Promise<CachedBaseResources>>();
	private readonly standby = new Map<string, StandbyLoaderEntry[]>();
	private readonly warming = new Set<string>();
	private readonly timers = new Set<ReturnType<typeof setTimeout>>();
	private disposed = false;

	private baseKey(options: { cwd: string; agentDir: string; trusted: boolean }): string {
		return `${options.cwd}\0${options.agentDir}\0${options.trusted ? 1 : 0}`;
	}

	private standbyKey(options: { cwd: string; agentDir: string; trusted: boolean; allowNested: boolean }): string {
		return `${this.baseKey(options)}\0${options.allowNested ? 1 : 0}`;
	}

	async getBase(cwd: string, agentDir: string, projectTrusted: boolean): Promise<CachedBaseResources> {
		const key = this.baseKey({ cwd, agentDir, trusted: projectTrusted });
		const existing = this.baseEntries.get(key);
		if (existing && Date.now() - existing.loadedAt < RESOURCE_CACHE_TTL_MS) return existing;
		const pending = this.baseInFlight.get(key);
		if (pending) return pending;

		const loadPromise = (async (): Promise<CachedBaseResources> => {
			const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });
			const baseLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noThemes: true });
			await baseLoader.reload();
			const snapshot: CachedBaseResources = {
				loadedAt: Date.now(),
				skills: baseLoader.getSkills(),
				prompts: baseLoader.getPrompts(),
				agentsFiles: baseLoader.getAgentsFiles(),
				systemPrompt: baseLoader.getSystemPrompt(),
				appendSystemPrompt: baseLoader.getAppendSystemPrompt(),
			};
			if (!this.disposed) this.baseEntries.set(key, snapshot);
			return snapshot;
		})();

		this.baseInFlight.set(key, loadPromise);
		try {
			return await loadPromise;
		} finally {
			if (this.baseInFlight.get(key) === loadPromise) this.baseInFlight.delete(key);
		}
	}

	private async buildReloadedLoader(
		options: PoolKeyInput & { ownerSlot: { current?: SubagentOwnerContext } },
	): Promise<{ loader: DefaultResourceLoader; settingsManager: SettingsManager }> {
		const base = await this.getBase(options.cwd, options.agentDir, options.projectTrusted);
		const settingsManager = SettingsManager.create(options.cwd, options.agentDir, {
			projectTrusted: options.projectTrusted,
		});
		const spawnCtx: ChildSpawnContext = {
			coordinator: options.coordinator,
			getOwner: () => options.ownerSlot.current,
			allowNested: options.allowNested,
			registerNestedTools: options.registerNestedTools,
			claimed: false,
		};
		const loader = new DefaultResourceLoader({
			cwd: options.cwd,
			agentDir: options.agentDir,
			settingsManager,
			noThemes: true,
			noSkills: true,
			noPromptTemplates: true,
			noContextFiles: true,
			extensionFactories: [
				{ name: "codemode", factory: createCodemodeExtension(), replaceable: true, hidden: true },
				{ name: "tool-search", factory: createToolSearchExtension(), replaceable: true, hidden: true },
				{ name: "mcp", factory: createMcpExtension(), replaceable: true, hidden: true },
				{
					name: "pi-subagents-nested",
					hidden: true,
					factory: (pi) => {
						if (!spawnCtx.claimed && spawnCtx.allowNested) {
							spawnCtx.claimed = true;
							spawnCtx.registerNestedTools(pi, options.coordinator, spawnCtx.getOwner);
						}
					},
				},
			],
			skillsOverride: (extra) => {
				const m = mergeByFilePath(base.skills.skills, base.skills.diagnostics, extra.skills, extra.diagnostics);
				return { skills: m.items, diagnostics: m.diagnostics };
			},
			promptsOverride: (extra) => {
				const m = mergeByFilePath(base.prompts.prompts, base.prompts.diagnostics, extra.prompts, extra.diagnostics);
				return { prompts: m.items, diagnostics: m.diagnostics };
			},
			agentsFilesOverride: () => base.agentsFiles,
			systemPromptOverride: () => base.systemPrompt,
			appendSystemPromptOverride: () => [...base.appendSystemPrompt],
		});
		await runWithChildContext({ ctx: spawnCtx, fn: () => loader.reload() });
		return { loader, settingsManager };
	}

	async acquire(
		options: PoolKeyInput & { owner: SubagentOwnerContext; appendInstructions: string[] },
	): Promise<ChildResources> {
		const key = this.standbyKey({
			cwd: options.cwd,
			agentDir: options.agentDir,
			trusted: options.projectTrusted,
			allowNested: options.allowNested,
		});
		const bucket = this.standby.get(key);
		const now = Date.now();
		while (bucket && bucket.length > 0) {
			const entry = bucket.shift();
			if (entry && now - entry.loadedAt < RESOURCE_CACHE_TTL_MS) {
				entry.ownerSlot.current = options.owner;
				this.scheduleWarm({ ...options, delayMs: 25 });
				return {
					resourceLoader: withAppendInstructions(entry.loader, options.appendInstructions),
					settingsManager: entry.settingsManager,
					alreadyReloaded: true,
				};
			}
		}

		const ownerSlot: { current?: SubagentOwnerContext } = { current: options.owner };
		const { loader, settingsManager } = await this.buildReloadedLoader({ ...options, ownerSlot });
		this.scheduleWarm({ ...options, delayMs: 25 });
		return {
			resourceLoader: withAppendInstructions(loader, options.appendInstructions),
			settingsManager,
			alreadyReloaded: true,
		};
	}

	scheduleWarm(options: PoolKeyInput & { delayMs?: number }): void {
		if (this.disposed) return;
		const key = this.standbyKey({
			cwd: options.cwd,
			agentDir: options.agentDir,
			trusted: options.projectTrusted,
			allowNested: options.allowNested,
		});
		if ((this.standby.get(key)?.length ?? 0) >= STANDBY_POOL_MAX || this.warming.has(key)) return;
		this.warming.add(key);

		const timer = setTimeout(() => {
			this.timers.delete(timer);
			void (async () => {
				try {
					while (!this.disposed) {
						const bucket = this.standby.get(key) ?? [];
						if (bucket.length >= STANDBY_POOL_MAX) break;
						const ownerSlot: { current?: SubagentOwnerContext } = {};
						const { loader, settingsManager } = await this.buildReloadedLoader({ ...options, ownerSlot });
						if (this.disposed) break;
						bucket.push({ loadedAt: Date.now(), loader, settingsManager, ownerSlot });
						this.standby.set(key, bucket);
					}
				} catch {
				} finally {
					this.warming.delete(key);
				}
			})();
		}, options.delayMs ?? 40);
		timer.unref?.();
		this.timers.add(timer);
	}

	dispose(): void {
		this.disposed = true;
		for (const timer of this.timers) clearTimeout(timer);
		this.timers.clear();
		this.baseEntries.clear();
		this.baseInFlight.clear();
		this.standby.clear();
		this.warming.clear();
	}
}

function ownerKey(owner: OwnerContext): string {
	return owner.kind === "root" ? "__root__" : owner.ownerId;
}

function toBase(record: SubagentRecord): SubagentRecordBase {
	return {
		id: record.id,
		parentId: record.parentId,
		replyOwnerId: record.replyOwnerId,
		parentSessionId: record.parentSessionId,
		depth: record.depth,
		agent: record.agent,
		task: record.task,
		model: record.model,
		thinkingLevel: record.thinkingLevel,
		cwd: record.cwd,
		worktree: record.worktree,
		forkedFrom: record.forkedFrom,
		sessionFile: record.sessionFile,
		createdAt: record.createdAt,
		updatedAt: record.updatedAt,
		startedAt: record.startedAt,
		lastActivity: record.lastActivity,
		notified: record.notified,
	};
}

export class SubagentCoordinator {
	readonly store: SubagentStore;
	readonly config: SubagentsConfig;
	readonly agentDir: string;
	private readonly getRootContext: () => ExtensionContext | undefined;
	private readonly registerNestedTools: ChildSpawnContext["registerNestedTools"];
	private readonly customChildResources?: ChildResourceFactory;
	private readonly resourcePool = new ChildResourcePool();

	private readonly live = new Map<SubagentId, LiveSubagent>();
	private readonly metrics = new Map<SubagentId, SubagentMetrics>();
	private readonly messageVersions = new Map<SubagentId, number>();
	private readonly closedMessagesCache = new Map<
		SubagentId,
		{ mtimeMs: number; size: number; checkedAt: number; messages: readonly AgentMessage[] }
	>();
	private readonly activeTurns = new Set<SubagentId>();
	private readonly inFlightPromises = new Set<Promise<void>>();
	private readonly generations = new Map<SubagentId, number>();
	private readonly capturedProfiles = new Map<SubagentId, AgentDefinition>();
	private readonly pendingSteers = new Map<SubagentId, string[]>();
	private readonly queue: QueuedTurn[] = [];
	private readonly waitersById = new Map<number, ActiveWaiter>();
	private readonly listeners = new Set<CoordinatorListener>();
	private rootOwner: Extract<OwnerContext, { kind: "root" }> | undefined;
	private listVersion = 0;
	private nextWaiterId = 1;
	private nextGeneration = 1;
	private runningCount = 0;
	private disposed = false;

	constructor(options: CoordinatorOptions) {
		this.store = options.store;
		this.config = options.config;
		this.agentDir = options.agentDir ?? getAgentDir();
		this.getRootContext = options.getRootContext;
		this.registerNestedTools = options.registerNestedTools;
		this.customChildResources = options.createChildResources;
	}

	warmBaseResources(cwd: string, projectTrusted: boolean): void {
		if (this.disposed || this.customChildResources) return;
		this.resourcePool.scheduleWarm({
			cwd,
			agentDir: this.agentDir,
			projectTrusted,
			allowNested: this.config.maxDepth > 1,
			coordinator: this,
			registerNestedTools: this.registerNestedTools,
		});
	}

	setRootOwner(owner: Extract<OwnerContext, { kind: "root" }>): void {
		this.rootOwner = owner;
	}

	updateConfig(next: SubagentsConfig): void {
		this.config.maxConcurrency = next.maxConcurrency;
		this.config.maxDepth = next.maxDepth;
		this.drainQueue();
	}

	subscribe(listener: CoordinatorListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private notifyListeners(): void {
		this.listVersion += 1;
		if (this.listeners.size === 0) return;
		const snapshot = this.store.list();
		for (const listener of this.listeners) {
			try {
				listener(snapshot);
			} catch {}
		}
	}

	private bumpMessageVersion(id: SubagentId): void {
		this.messageVersions.set(id, (this.messageVersions.get(id) ?? 0) + 1);
		this.closedMessagesCache.delete(id);
	}

	getListVersion(): number {
		return this.listVersion + this.store.version;
	}

	getMessageVersion(id: SubagentId): number {
		return this.messageVersions.get(id) ?? 0;
	}

	private bumpGeneration(id: SubagentId): number {
		const gen = this.nextGeneration;
		this.nextGeneration += 1;
		this.generations.set(id, gen);
		return gen;
	}

	private isGenerationCurrent(id: SubagentId, generation: number): boolean {
		return !this.disposed && this.generations.get(id) === generation;
	}

	getAgents(cwd?: string): Map<string, AgentDefinition> {
		const rootCtx = this.getRootContext();
		return loadAgentDefinitions({
			cwd: cwd ?? rootCtx?.cwd ?? process.cwd(),
			agentDir: this.agentDir,
			projectTrusted: rootCtx?.isProjectTrusted() ?? false,
		});
	}

	list(parentId?: SubagentId): SubagentRecord[] {
		return parentId !== undefined ? this.store.listByParent(parentId) : this.store.list();
	}

	listForOwner(owner: OwnerContext): SubagentRecord[] {
		return owner.kind === "root" ? this.store.list() : this.walkSubtree(owner.ownerId, "pre", false);
	}

	getActiveCounts(): { running: number; queued: number; waiting: number } {
		let running = 0;
		let queued = 0;
		let waiting = 0;
		for (const rec of this.store.list()) {
			if (rec.status === "running") running += 1;
			else if (rec.status === "queued") queued += 1;
			else if (rec.status === "waiting") waiting += 1;
		}
		return { running, queued, waiting };
	}

	getMetrics(id: SubagentId): SubagentMetrics {
		return this.metrics.get(id) ?? { toolUses: 0, totalTokens: 0 };
	}

	getSessionMessages(id: SubagentId): readonly AgentMessage[] {
		const live = this.live.get(id);
		if (live) return live.session.messages;
		const record = this.store.get(id);
		if (!record) return [];
		const cached = this.closedMessagesCache.get(id);
		const now = Date.now();
		if (cached && now - cached.checkedAt < CLOSED_STAT_DEBOUNCE_MS) return cached.messages;
		try {
			const st = statSync(record.sessionFile);
			if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
				cached.checkedAt = now;
				return cached.messages;
			}
			const messages = SessionManager.open(record.sessionFile, dirname(record.sessionFile)).buildSessionContext().messages;
			this.closedMessagesCache.set(id, { mtimeMs: st.mtimeMs, size: st.size, checkedAt: now, messages });
			return messages;
		} catch {
			this.closedMessagesCache.delete(id);
			return [];
		}
	}

	private isDescendantOf(options: { candidateId: SubagentId; ancestorId: SubagentId }): boolean {
		const visited = new Set<SubagentId>();
		let current = this.store.get(options.candidateId);
		while (current?.parentId) {
			if (current.parentId === options.ancestorId) return true;
			if (visited.has(current.parentId)) return false;
			visited.add(current.parentId);
			current = this.store.get(current.parentId);
		}
		return false;
	}

	private walkSubtree(rootId: SubagentId, order: "pre" | "post", includeRoot: boolean): SubagentRecord[] {
		const ordered: SubagentRecord[] = [];
		const visited = new Set<SubagentId>();
		const visit = (id: SubagentId, isRoot: boolean) => {
			if (visited.has(id)) return;
			visited.add(id);
			const node = this.store.get(id);
			if (order === "pre" && node && (includeRoot || !isRoot)) ordered.push(node);
			for (const child of this.store.listByParent(id)) visit(child.id, false);
			if (order === "post" && node && (includeRoot || !isRoot)) ordered.push(node);
		};
		visit(rootId, true);
		return ordered;
	}

	private assertAuthorizedTarget(owner: OwnerContext, targetId: SubagentId, action: string): SubagentRecord {
		const record = this.store.get(targetId);
		if (!record) throw new Error(`Unknown subagent "${targetId}".`);
		if (owner.kind === "root") return record;
		if (targetId === owner.ownerId) throw new Error(`Subagent "${owner.ownerId}" cannot ${action} itself.`);
		if (!this.isDescendantOf({ candidateId: targetId, ancestorId: owner.ownerId })) {
			throw new Error(`Subagent "${owner.ownerId}" cannot ${action} "${targetId}" outside its own helpers.`);
		}
		return record;
	}

	start(options: { owner: OwnerContext; input: StartSubagentInput }): SubagentRecord {
		const { owner, input } = options;
		if (this.disposed) throw new Error("Subagent coordinator is shut down.");
		const task = input.task.trim();
		if (!task) throw new Error("task must not be empty.");
		const nextDepth = owner.depth + 1;
		if (nextDepth > this.config.maxDepth) {
			throw new Error(`Maximum subagent nesting depth (${this.config.maxDepth}) reached.`);
		}
		const rootCtx = this.getRootContext();
		if (!rootCtx) throw new Error("Parent session context is not ready.");

		const agents = this.getAgents(owner.cwd);
		let agentDef: AgentDefinition | undefined;
		if (input.agent) {
			agentDef = findAgentDefinition(agents, input.agent);
			if (!agentDef) {
				const available = [...agents.values()].map((a) => a.name).join(", ");
				throw new Error(
					available
						? `Unknown agent "${input.agent}". Available agents: ${available}.`
						: `Unknown agent "${input.agent}". No agent files found in .pi/agents/ or ~/.pi/agent/agents/.`,
				);
			}
		}

		let resolvedModel: Model<Api> | undefined = rootCtx.model;
		let resolvedThinking: ThinkingLevel | undefined = input.thinking ?? agentDef?.thinkingLevel ?? rootCtx.thinkingLevel;
		const requestedModelSpec = input.model?.trim() || agentDef?.model?.trim();
		if (requestedModelSpec) {
			const resolution = resolveSubagentModel({ spec: requestedModelSpec, ctx: rootCtx });
			if (resolution.kind === "error") throw new Error(resolution.error);
			resolvedModel = resolution.model;
			if (!input.thinking && resolution.thinkingLevel) resolvedThinking = resolution.thinkingLevel;
		}

		const id = this.store.nextId(agentDef?.name ?? "sa");
		let targetCwd = owner.cwd;
		let createdWorktree: SubagentRecord["worktree"];
		if (input.worktree) {
			createdWorktree = createSubagentWorktree({
				repoCwd: owner.cwd,
				subagentId: id,
				targetPath: this.store.worktreeDirFor(id),
			});
			targetCwd = createdWorktree.path;
		}

		const sessionFile = this.store.sessionFileFor(id);
		let forkedFrom: string | undefined;
		try {
			if (input.fork) {
				const liveParent = owner.kind === "subagent" ? this.live.get(owner.ownerId) : undefined;
				const parentSm = liveParent ? liveParent.session.sessionManager : rootCtx.sessionManager;
				const context = buildSessionContext(parentSm.getEntries(), parentSm.getLeafId());
				writeForkedSessionFromContext({ messages: context.messages, sessionFile, cwd: targetCwd });
				forkedFrom = owner.sessionFile ?? "in-memory";
			}

			const now = Date.now();
			const parentId = owner.kind === "subagent" ? owner.ownerId : undefined;
			this.store.put({
				id,
				parentId,
				replyOwnerId: parentId,
				parentSessionId: this.store.parentSessionId,
				depth: nextDepth,
				agent: agentDef?.name,
				task,
				model: resolvedModel ? formatModelId(resolvedModel, resolvedThinking) : requestedModelSpec,
				thinkingLevel: resolvedThinking,
				cwd: targetCwd,
				worktree: createdWorktree,
				forkedFrom,
				sessionFile,
				status: "queued",
				createdAt: now,
				updatedAt: now,
				lastActivity: "queued",
				notified: false,
			});
			if (agentDef) this.capturedProfiles.set(id, agentDef);
		} catch (err) {
			if (createdWorktree) {
				try {
					removeSubagentWorktree({ repoCwd: owner.cwd, worktree: createdWorktree, force: true });
				} catch {}
			}
			throw err;
		}

		const generation = this.bumpGeneration(id);
		this.notifyListeners();
		this.queue.push({ subagentId: id, generation, prompt: task, isContinuation: false });
		this.drainQueue();
		const created = this.store.get(id);
		if (!created) throw new Error(`Subagent "${id}" disappeared after creation.`);
		return created;
	}

	private enqueueContinuation(options: {
		record: SubagentRecord;
		prompt: string;
		lastActivity: string;
		replyOwnerId?: SubagentId;
		resetNotified?: boolean;
		reuseGeneration?: boolean;
	}): SubagentRecord {
		const generation = options.reuseGeneration
			? (this.generations.get(options.record.id) ?? this.bumpGeneration(options.record.id))
			: this.bumpGeneration(options.record.id);
		const updated =
			this.store.replace(options.record.id, (cur) => ({
				...toBase(cur),
				status: "queued",
				summary: cur.summary,
				replyOwnerId: options.replyOwnerId !== undefined || options.resetNotified ? options.replyOwnerId : cur.replyOwnerId,
				notified: options.resetNotified ? false : cur.notified,
				updatedAt: Date.now(),
				lastActivity: options.lastActivity,
			})) ?? options.record;
		this.notifyListeners();
		this.queue.push({ subagentId: options.record.id, generation, prompt: options.prompt, isContinuation: true });
		this.drainQueue();
		return updated;
	}

	async message(options: {
		owner: OwnerContext;
		id: string;
		text: string;
	}): Promise<{ record: SubagentRecord; action: MessageAction }> {
		if (this.disposed) throw new Error("Subagent coordinator is shut down.");
		const trimmed = options.text.trim();
		if (!trimmed) throw new Error("message must not be empty.");
		const record = this.assertAuthorizedTarget(options.owner, parseSubagentId(options.id), "message");

		switch (record.status) {
			case "running": {
				const live = this.live.get(record.id);
				if (live && !live.closing && live.session.isStreaming) {
					await live.session.prompt(trimmed, { ...EXTENSION_PROMPT_OPTIONS, streamingBehavior: "steer" });
				} else {
					const buf = this.pendingSteers.get(record.id) ?? [];
					buf.push(trimmed);
					this.pendingSteers.set(record.id, buf);
				}
				const updated =
					this.store.replace(record.id, (cur) => ({
						...cur,
						updatedAt: Date.now(),
						lastActivity: `steered: ${truncateInline(trimmed, 70)}`,
					})) ?? record;
				this.notifyListeners();
				return { record: updated, action: "steered" };
			}
			case "queued": {
				const queuedItem = this.queue.find((q) => q.subagentId === record.id);
				if (!queuedItem) {
					return {
						record: this.enqueueContinuation({
							record,
							prompt: trimmed,
							lastActivity: `continuing: ${truncateInline(trimmed, 70)}`,
							replyOwnerId: options.owner.kind === "subagent" ? options.owner.ownerId : undefined,
							resetNotified: true,
						}),
						action: "continued",
					};
				}
				queuedItem.prompt = `${queuedItem.prompt}\n\n[Follow-up message]\n${trimmed}`;
				const updated =
					this.store.replace(record.id, (cur) => ({
						...cur,
						updatedAt: Date.now(),
						lastActivity: `queued message: ${truncateInline(trimmed, 70)}`,
					})) ?? record;
				this.notifyListeners();
				return { record: updated, action: "queued" };
			}
			case "waiting": {
				const live = this.live.get(record.id);
				if (!live || live.closing) {
					return {
						record: this.enqueueContinuation({
							record,
							prompt: trimmed,
							lastActivity: `continuing: ${truncateInline(trimmed, 70)}`,
							replyOwnerId: options.owner.kind === "subagent" ? options.owner.ownerId : undefined,
							resetNotified: true,
						}),
						action: "continued",
					};
				}
				this.detachWaitersOwnedBy(record.id);
				return {
					record: this.enqueueContinuation({
						record,
						prompt: trimmed,
						lastActivity: `waking with message: ${truncateInline(trimmed, 70)}`,
					}),
					action: "waking",
				};
			}
			case "completed":
			case "failed":
			case "cancelled":
			case "interrupted":
				return {
					record: this.enqueueContinuation({
						record,
						prompt: trimmed,
						lastActivity: `continuing: ${truncateInline(trimmed, 70)}`,
						replyOwnerId: options.owner.kind === "subagent" ? options.owner.ownerId : undefined,
						resetNotified: true,
					}),
					action: "continued",
				};
			default: {
				const _exhaustive: never = record;
				return _exhaustive;
			}
		}
	}

	async wait(options: { owner: OwnerContext; requestedIds?: string[]; signal?: AbortSignal }): Promise<WaitOutcome> {
		const targetIds = this.resolveWaitTargets(options.owner, options.requestedIds);
		if (targetIds.length === 0) return { kind: "immediate", resolution: { kind: "all_done", records: [] } };

		const nonEmptyIds: [SubagentId, ...SubagentId[]] = [targetIds[0], ...targetIds.slice(1)];
		const immediateCheck = this.evaluateWaitTargets(nonEmptyIds);
		if (immediateCheck) {
			this.markRecordsNotified(immediateCheck.records);
			return { kind: "immediate", resolution: immediateCheck };
		}

		// Top-level print/json modes must block inside execute() so Pi doesn't exit prematurely.
		if (options.owner.kind === "root" && options.owner.blockingWait) {
			const rootOwner = options.owner;
			const waiterId = this.nextWaiterId++;
			const resolution = await new Promise<WaitResolution>((resolve, reject) => {
				const onAbort = () => {
					this.waitersById.delete(waiterId);
					reject(new Error("Wait aborted."));
				};
				if (options.signal?.aborted) {
					onAbort();
					return;
				}
				options.signal?.addEventListener("abort", onAbort, { once: true });
				this.waitersById.set(waiterId, {
					kind: "blocking",
					waiterId,
					owner: rootOwner,
					ids: nonEmptyIds,
					resolveBlocking: (res) => {
						options.signal?.removeEventListener("abort", onAbort);
						resolve(res);
					},
					rejectBlocking: (err) => {
						options.signal?.removeEventListener("abort", onAbort);
						reject(err);
					},
				});
			});
			this.markRecordsNotified(resolution.records);
			return { kind: "immediate", resolution };
		}

		const key = ownerKey(options.owner);
		for (const [existingId, existing] of this.waitersById.entries()) {
			if (existing.kind === "async" && ownerKey(existing.owner) === key) this.waitersById.delete(existingId);
		}
		const waiterId = this.nextWaiterId++;
		this.waitersById.set(waiterId, { kind: "async", waiterId, owner: options.owner, ids: nonEmptyIds });
		return { kind: "waiting", ids: nonEmptyIds };
	}

	read(options: { owner: OwnerContext; id: string; readOptions?: ReadSubagentOptions }): SubagentReadResult {
		const targetId = parseSubagentId(options.id);
		const record = this.assertAuthorizedTarget(options.owner, targetId, "read");
		const live = this.live.get(targetId);
		const inspection = live ? inspectMessages(live.session.messages) : inspectSessionFile(record.sessionFile);
		const tail = options.readOptions?.tail ?? 20;
		const maxChars = options.readOptions?.maxChars ?? 6000;
		const sliced = tail > 0 ? inspection.messages.slice(-tail) : inspection.messages;

		let remaining = maxChars;
		const bounded: typeof sliced = [];
		for (let i = sliced.length - 1; i >= 0; i -= 1) {
			const entry = sliced[i];
			const text = entry.text.length > remaining ? `${entry.text.slice(0, Math.max(0, remaining - 1))}…` : entry.text;
			remaining -= text.length;
			bounded.unshift({ ...entry, text });
			if (remaining <= 0) break;
		}

		return {
			record,
			messages: bounded,
			totalMessages: inspection.totalMessages,
			worktreeSummary: record.worktree ? summarizeWorktree(record.worktree) : undefined,
		};
	}

	async stop(options: { owner: OwnerContext; id: string }): Promise<StopResult> {
		const root = this.assertAuthorizedTarget(options.owner, parseSubagentId(options.id), "stop");
		const subtree = this.walkSubtree(root.id, "post", true);
		const subtreeIds = new Set(subtree.map((rec) => rec.id));
		const alreadyTerminal: SubagentRecord[] = [];
		const toAbort: SubagentId[] = [];
		const batchUpdates: Array<{ id: SubagentId; transform: (cur: SubagentRecord) => SubagentRecord }> = [];
		const now = Date.now();

		for (const node of subtree) {
			if (isTerminalStatus(node.status)) {
				alreadyTerminal.push(node);
				continue;
			}
			this.bumpGeneration(node.id);
			this.pendingSteers.delete(node.id);
			this.removeQueuedTurnsFor(node.id);
			this.detachWaitersOwnedBy(node.id);
			this.bumpMessageVersion(node.id);
			batchUpdates.push({
				id: node.id,
				transform: (cur) => ({
					...toBase(cur),
					status: "cancelled",
					finishedAt: now,
					updatedAt: now,
					summary: cur.summary,
					lastActivity: "cancelled",
					notified: true,
				}),
			});
			toAbort.push(node.id);
		}

		const cancelled = this.store.batchReplace(batchUpdates);
		await Promise.all(toAbort.map((id) => this.abortAndDisposeLive(id)));
		for (const rec of cancelled) this.resolveWaitersForSubagent(rec, subtreeIds);
		this.notifyListeners();
		return { cancelled, alreadyTerminal };
	}

	async shutdown(): Promise<void> {
		this.disposed = true;
		this.resourcePool.dispose();
		this.closedMessagesCache.clear();
		this.queue.length = 0;
		this.pendingSteers.clear();
		for (const rec of this.store.list()) this.bumpGeneration(rec.id);
		for (const waiter of this.waitersById.values()) {
			if (waiter.kind === "blocking") waiter.rejectBlocking(new Error("Session shutting down."));
		}
		this.waitersById.clear();

		await Promise.all([...this.live.keys()].map((id) => this.abortAndDisposeLive(id)));
		if (this.inFlightPromises.size > 0) await Promise.allSettled([...this.inFlightPromises]);
		if (this.live.size > 0) await Promise.all([...this.live.keys()].map((id) => this.abortAndDisposeLive(id)));
		this.runningCount = 0;
		this.store.cleanupIfEphemeral();
	}

	private removeQueuedTurnsFor(id: SubagentId): void {
		for (let i = this.queue.length - 1; i >= 0; i -= 1) {
			if (this.queue[i].subagentId === id) this.queue.splice(i, 1);
		}
	}

	private detachWaitersOwnedBy(id: SubagentId): void {
		for (const [waiterId, waiter] of [...this.waitersById.entries()]) {
			if (waiter.owner.kind === "subagent" && waiter.owner.ownerId === id) this.waitersById.delete(waiterId);
		}
	}

	private async abortAndDisposeLive(id: SubagentId): Promise<void> {
		const live = this.live.get(id);
		if (!live) return;
		live.closing = true;
		try {
			await live.session.abort();
		} catch {}
		await this.disposeLiveSession(id, live);
	}

	private resolveWaitTargets(owner: OwnerContext, requestedIds?: string[]): SubagentId[] {
		if (requestedIds && requestedIds.length > 0) {
			const unique: SubagentId[] = [];
			for (const rawId of requestedIds) {
				const trimmed = rawId.trim();
				if (!trimmed) continue;
				const parsed = parseSubagentId(trimmed);
				this.assertAuthorizedTarget(owner, parsed, "wait on");
				if (!unique.includes(parsed)) unique.push(parsed);
			}
			return unique;
		}
		const ownerId = owner.kind === "subagent" ? owner.ownerId : undefined;
		return this.store
			.list()
			.filter((r) => (r.replyOwnerId ?? r.parentId) === ownerId && !isTerminalStatus(r.status))
			.map((r) => r.id);
	}

	private evaluateWaitTargets(ids: readonly SubagentId[]): WaitResolution | undefined {
		const records: SubagentRecord[] = [];
		let failedId: SubagentId | undefined;
		let cancelledId: SubagentId | undefined;
		let allTerminal = true;

		for (const id of ids) {
			const rec = this.store.get(id);
			if (!rec) throw new Error(`Waited subagent "${id}" no longer exists.`);
			records.push(rec);
			if (rec.status === "failed" && failedId === undefined) failedId = rec.id;
			else if (rec.status === "cancelled" && cancelledId === undefined) cancelledId = rec.id;
			else if (!isTerminalStatus(rec.status)) allTerminal = false;
		}
		if (failedId !== undefined) return { kind: "failed", triggerId: failedId, records };
		if (cancelledId !== undefined) return { kind: "cancelled", triggerId: cancelledId, records };
		return allTerminal ? { kind: "all_done", records } : undefined;
	}

	private markRecordsNotified(records: readonly SubagentRecord[]): void {
		const now = Date.now();
		const updates = records
			.filter((rec) => isTerminalStatus(rec.status) && !rec.notified)
			.map((rec) => ({
				id: rec.id,
				transform: (cur: SubagentRecord) => ({ ...cur, notified: true, updatedAt: now }),
			}));
		if (updates.length > 0) this.store.batchReplace(updates);
	}

	private drainQueue(): void {
		if (this.disposed) return;
		let index = 0;
		while (this.runningCount < this.config.maxConcurrency && index < this.queue.length) {
			const next = this.queue[index];
			if (!next) break;
			if (this.activeTurns.has(next.subagentId)) {
				index += 1;
				continue;
			}
			this.queue.splice(index, 1);
			if (!this.isGenerationCurrent(next.subagentId, next.generation)) continue;
			const rec = this.store.get(next.subagentId);
			if (!rec || rec.status === "cancelled") continue;

			this.runningCount += 1;
			this.activeTurns.add(next.subagentId);
			const taskPromise = this.executeTurn(next)
				.catch(() => {})
				.finally(() => {
					this.inFlightPromises.delete(taskPromise);
					this.activeTurns.delete(next.subagentId);
					this.runningCount = Math.max(0, this.runningCount - 1);
					this.drainQueue();
				});
			this.inFlightPromises.add(taskPromise);
		}
	}

	private findOrRegisterImplicitWaiter(liveEntry: LiveSubagent): ActiveWaiter | undefined {
		const id = liveEntry.owner.ownerId;
		for (const waiter of this.waitersById.values()) {
			if (waiter.kind === "async" && waiter.owner.kind === "subagent" && waiter.owner.ownerId === id) {
				return waiter;
			}
		}
		const activeChildren = this.store
			.listByParent(id)
			.filter((c) => !isTerminalStatus(c.status))
			.map((c) => c.id);
		if (activeChildren.length === 0) return undefined;
		const waiterId = this.nextWaiterId++;
		const waiter: ActiveWaiter = {
			kind: "async",
			waiterId,
			owner: liveEntry.owner,
			ids: [activeChildren[0], ...activeChildren.slice(1)],
		};
		this.waitersById.set(waiterId, waiter);
		return waiter;
	}

	private async executeTurn(turn: QueuedTurn): Promise<void> {
		const { subagentId: id, generation } = turn;
		const initialRec = this.store.get(id);
		if (!initialRec || !this.isGenerationCurrent(id, generation)) return;

		let liveEntry = this.live.get(id);
		try {
			this.store.replace(id, (cur) => ({
				...toBase(cur),
				status: "running",
				startedAt: cur.startedAt ?? Date.now(),
				summary: cur.summary,
				updatedAt: Date.now(),
				lastActivity: turn.isContinuation ? "resuming" : "starting",
			}));
			this.notifyListeners();

			if (!liveEntry) {
				liveEntry = await this.openChildSession(initialRec);
				if (!this.isGenerationCurrent(id, generation)) {
					await this.disposeLiveSession(id, liveEntry);
					return;
				}
				this.live.set(id, liveEntry);
			}

			let effectivePrompt = turn.prompt;
			const buffered = this.pendingSteers.get(id);
			if (buffered && buffered.length > 0) {
				this.pendingSteers.delete(id);
				effectivePrompt = `${effectivePrompt}\n\n[Follow-up message]\n${buffered.join("\n\n")}`;
			}

			const messageCountBefore = liveEntry.session.messages.length;
			await liveEntry.session.prompt(effectivePrompt, EXTENSION_PROMPT_OPTIONS);
			while (true) {
				const lateSteers = this.pendingSteers.get(id);
				if (!lateSteers || lateSteers.length === 0) break;
				this.pendingSteers.delete(id);
				if (!this.isGenerationCurrent(id, generation)) break;
				await liveEntry.session.prompt(lateSteers.join("\n\n"), EXTENSION_PROMPT_OPTIONS);
			}

			if (!this.isGenerationCurrent(id, generation)) {
				await this.disposeLiveSession(id, liveEntry);
				return;
			}

			const newMessages = liveEntry.session.messages.slice(messageCountBefore);
			const inspection = inspectMessages(newMessages);
			const lastAssistant = [...newMessages].reverse().find((m): m is AssistantMessage => m.role === "assistant");
			const failureReason = classifyTurnFailure(lastAssistant);
			if (failureReason) {
				liveEntry.closing = true;
				await this.disposeLiveSession(id, liveEntry);
				if (!this.isGenerationCurrent(id, generation)) return;
				const failedRec = this.store.replace(id, (cur) => ({
					...toBase(cur),
					status: "failed",
					finishedAt: Date.now(),
					updatedAt: Date.now(),
					error: failureReason,
					summary: inspection.lastAssistantText ?? cur.summary,
					lastActivity: `error: ${truncateInline(failureReason, 70)}`,
				}));
				this.notifyListeners();
				if (failedRec) this.onSubagentSettled(failedRec);
				return;
			}

			if (this.queue.some((q) => q.subagentId === id)) {
				this.store.replace(id, (cur) => ({
					...toBase(cur),
					status: "queued",
					summary: inspection.lastAssistantText ?? cur.summary,
					updatedAt: Date.now(),
				}));
				this.notifyListeners();
				return;
			}

			const activeWaiter = this.findOrRegisterImplicitWaiter(liveEntry);
			if (activeWaiter) {
				this.store.replace(id, (cur) => ({
					...toBase(cur),
					status: "waiting",
					startedAt: cur.startedAt ?? Date.now(),
					summary: inspection.lastAssistantText ?? cur.summary,
					updatedAt: Date.now(),
					lastActivity: `waiting on ${activeWaiter.ids.join(", ")}`,
				}));
				this.notifyListeners();
				const resolved = this.evaluateWaitTargets(activeWaiter.ids);
				if (resolved) this.fireWaiter(activeWaiter, resolved);
				return;
			}

			const currentBeforeDispose = this.store.get(id);
			const worktreeNote = currentBeforeDispose?.worktree
				? await summarizeWorktreeAsync(currentBeforeDispose.worktree)
				: undefined;
			const summary = inspection.lastAssistantText || "(no final text response)";

			liveEntry.closing = true;
			await this.disposeLiveSession(id, liveEntry);
			if (!this.isGenerationCurrent(id, generation)) return;

			this.bumpMessageVersion(id);
			const completedRec = this.store.replace(id, (cur) => ({
				...toBase(cur),
				status: "completed",
				finishedAt: Date.now(),
				updatedAt: Date.now(),
				summary: worktreeNote ? `${summary}\n\n[Worktree: ${worktreeNote}]` : summary,
				lastActivity: "completed",
			}));

			const straySteers = this.pendingSteers.get(id);
			if (straySteers && straySteers.length > 0 && !this.disposed && completedRec) {
				this.pendingSteers.delete(id);
				this.enqueueContinuation({
					record: completedRec,
					prompt: straySteers.join("\n\n"),
					lastActivity: "continuing with buffered message",
					resetNotified: true,
				});
				return;
			}
			this.notifyListeners();
			if (completedRec) this.onSubagentSettled(completedRec);
		} catch (err) {
			if (liveEntry) {
				liveEntry.closing = true;
				await this.disposeLiveSession(id, liveEntry);
			}
			if (!this.isGenerationCurrent(id, generation)) return;
			const message = err instanceof Error ? err.message : String(err);
			try {
				const failedRec = this.store.replace(id, (cur) => ({
					...toBase(cur),
					status: "failed",
					finishedAt: Date.now(),
					updatedAt: Date.now(),
					error: message,
					summary: cur.summary,
					lastActivity: `error: ${truncateInline(message, 70)}`,
				}));
				this.notifyListeners();
				if (failedRec) this.onSubagentSettled(failedRec);
			} catch {}
		}
	}

	private async openChildSession(record: SubagentRecord): Promise<LiveSubagent> {
		const rootCtx = this.getRootContext();
		if (!rootCtx) throw new Error("Parent session context is unavailable.");

		const modelRuntime: ModelRuntime | undefined = getModelRuntime(rootCtx.modelRegistry);
		const capturedProfile = this.capturedProfiles.get(record.id);
		const allowNested = record.depth < this.config.maxDepth;
		const agents = allowNested || (record.agent !== undefined && !capturedProfile) ? this.getAgents(record.cwd) : undefined;
		const agentDef = capturedProfile ?? (record.agent && agents ? findAgentDefinition(agents, record.agent) : undefined);

		let model: Model<Api> | undefined = rootCtx.model;
		let thinkingLevel: ThinkingLevel | undefined = record.thinkingLevel ?? rootCtx.thinkingLevel;
		if (record.model) {
			const resolved = resolveSubagentModel({ spec: record.model, ctx: rootCtx });
			if (resolved.kind === "error") throw new Error(resolved.error);
			model = resolved.model;
			thinkingLevel = record.thinkingLevel ?? resolved.thinkingLevel ?? thinkingLevel;
		}

		const sessionManager = SessionManager.open(record.sessionFile, dirname(record.sessionFile), record.cwd);
		repairOrphanedToolCalls(sessionManager);

		const owner: SubagentOwnerContext = {
			kind: "subagent",
			ownerId: record.id,
			depth: record.depth,
			cwd: record.cwd,
			sessionFile: record.sessionFile,
			blockingWait: false,
			deliverWake: (content) => {
				const current = this.store.get(record.id);
				if (!current || current.status === "cancelled" || this.disposed) return;
				this.enqueueContinuation({
					record: current,
					prompt: content,
					lastActivity: "waking from helpers",
					reuseGeneration: true,
				});
			},
		};

		const appendInstructions = [
			`You are subagent "${record.id}" (depth ${record.depth}/${this.config.maxDepth}). Complete the assigned task and report the final result to your parent.`,
		];
		if (agentDef?.instructions) appendInstructions.push(agentDef.instructions);
		if (record.worktree) {
			appendInstructions.push(
				`You are working in an isolated Git worktree at ${record.worktree.path} on branch ${record.worktree.branch}.`,
			);
		}
		if (allowNested && agents) {
			const agentList = formatAgentsPromptSection(agents);
			if (agentList) appendInstructions.push(agentList);
		}

		let resourceLoader: ResourceLoader;
		let settingsManager: SettingsManager;
		if (this.customChildResources) {
			const childSpawnCtx: ChildSpawnContext = {
				coordinator: this,
				getOwner: () => owner,
				allowNested,
				registerNestedTools: this.registerNestedTools,
				claimed: false,
			};
			const res = await this.customChildResources({
				cwd: record.cwd,
				agentDir: this.agentDir,
				projectTrusted: rootCtx.isProjectTrusted(),
				nestedExtension: {
					name: "pi-subagents-nested",
					hidden: true,
					factory: (pi) => {
						if (!childSpawnCtx.claimed && childSpawnCtx.allowNested) {
							childSpawnCtx.claimed = true;
							childSpawnCtx.registerNestedTools(pi, this, childSpawnCtx.getOwner);
						}
					},
				},
				appendInstructions,
			});
			resourceLoader = res.resourceLoader;
			settingsManager = res.settingsManager;
			if (!res.alreadyReloaded) {
				await runWithChildContext({ ctx: childSpawnCtx, fn: () => resourceLoader.reload() });
			}
		} else {
			const res = await this.resourcePool.acquire({
				cwd: record.cwd,
				agentDir: this.agentDir,
				projectTrusted: rootCtx.isProjectTrusted(),
				allowNested,
				owner,
				appendInstructions,
				coordinator: this,
				registerNestedTools: this.registerNestedTools,
			});
			resourceLoader = res.resourceLoader;
			settingsManager = res.settingsManager;
		}

		const { session } = await createAgentSession({
			cwd: record.cwd,
			agentDir: this.agentDir,
			modelRuntime,
			model,
			thinkingLevel,
			scopedModels: [...rootCtx.scopedModels],
			resourceLoader,
			sessionManager,
			settingsManager,
		});

		try {
			await session.bindExtensions({ mode: "print" });
		} catch (err) {
			try {
				session.dispose();
			} catch {}
			throw err;
		}

		let lastStreamNotifyAt = 0;
		const unsubscribe = session.subscribe((event) => {
			if (event.type === "tool_execution_start") {
				const detail = formatToolSummary(event.toolName, event.args);
				const prev = this.metrics.get(record.id) ?? { toolUses: 0, totalTokens: 0 };
				this.metrics.set(record.id, { toolUses: prev.toolUses + 1, totalTokens: prev.totalTokens, currentTool: detail });
				this.store.updateTransient(record.id, (cur) => ({ ...cur, updatedAt: Date.now(), lastActivity: detail }));
				this.bumpMessageVersion(record.id);
				this.notifyListeners();
			} else if (event.type === "tool_execution_end") {
				const prev = this.metrics.get(record.id);
				if (prev) this.metrics.set(record.id, { ...prev, currentTool: undefined });
				this.store.updateTransient(record.id, (cur) => ({
					...cur,
					updatedAt: Date.now(),
					lastActivity: `${event.isError ? "tool error" : "tool done"}: ${event.toolName}`,
				}));
				this.bumpMessageVersion(record.id);
				this.notifyListeners();
			} else if (event.type === "message_start") {
				this.bumpMessageVersion(record.id);
				if (this.listeners.size > 0) this.notifyListeners();
			} else if (event.type === "message_update") {
				const now = Date.now();
				if (this.listeners.size > 0 && now - lastStreamNotifyAt >= 120) {
					lastStreamNotifyAt = now;
					this.bumpMessageVersion(record.id);
					this.notifyListeners();
				}
			} else if (event.type === "message_end" && event.message.role === "assistant") {
				const added = event.message.usage?.totalTokens ?? 0;
				if (added > 0) {
					const prev = this.metrics.get(record.id) ?? { toolUses: 0, totalTokens: 0 };
					this.metrics.set(record.id, { ...prev, totalTokens: prev.totalTokens + added });
				}
				this.bumpMessageVersion(record.id);
				if (this.listeners.size > 0) this.notifyListeners();
			}
		});

		return { session, unsubscribe, owner, closing: false };
	}

	private disposeLiveSession(id: SubagentId, live: LiveSubagent): Promise<void> {
		if (live.disposalPromise) return live.disposalPromise;
		live.closing = true;
		live.disposalPromise = (async () => {
			if (this.live.get(id) === live) this.live.delete(id);
			try {
				live.unsubscribe();
			} catch {}
			try {
				if (live.session.extensionRunner.hasHandlers("session_shutdown")) {
					await live.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				}
			} catch {}
			try {
				live.session.dispose();
			} catch {}
		})();
		return live.disposalPromise;
	}

	private onSubagentSettled(record: SubagentRecord): void {
		if (this.resolveWaitersForSubagent(record) || record.notified || record.status === "cancelled") return;
		const recipientId = record.replyOwnerId ?? record.parentId;
		const owner =
			recipientId === undefined
				? this.rootOwner
				: (() => {
						const liveParent = this.live.get(recipientId);
						return liveParent && !liveParent.closing ? liveParent.owner : undefined;
					})();
		if (!owner) return;

		this.store.replace(record.id, (cur) => ({ ...cur, notified: true, updatedAt: Date.now() }));
		owner.deliverWake(formatSingleCompletion(record), {
			kind: "background_completion",
			ids: [record.id],
			status: record.status,
		});
	}

	private resolveWaitersForSubagent(record: SubagentRecord, excludedOwners?: ReadonlySet<SubagentId>): boolean {
		const recipientKey = record.replyOwnerId ?? record.parentId ?? "__root__";
		let handledForOwner = false;
		for (const waiter of [...this.waitersById.values()]) {
			if (excludedOwners && waiter.owner.kind === "subagent" && excludedOwners.has(waiter.owner.ownerId)) continue;
			if (!waiter.ids.includes(record.id)) continue;
			if (ownerKey(waiter.owner) === recipientKey) handledForOwner = true;
			const resolution = this.evaluateWaitTargets(waiter.ids);
			if (resolution) this.fireWaiter(waiter, resolution);
		}
		return handledForOwner;
	}

	private fireWaiter(waiter: ActiveWaiter, resolution: WaitResolution): void {
		this.waitersById.delete(waiter.waiterId);
		this.markRecordsNotified(resolution.records);
		if (waiter.kind === "blocking") {
			waiter.resolveBlocking(resolution);
			return;
		}
		waiter.owner.deliverWake(formatWaitResolution(resolution), {
			kind: "wait_resolved",
			reason: resolution.kind,
			ids: resolution.records.map((r) => r.id),
		});
	}
}

function formatToolSummary(toolName: string, args: unknown): string {
	if (!args || typeof args !== "object") return toolName;
	for (const key of ["path", "command", "pattern", "task", "id"]) {
		const value: unknown = Reflect.get(args, key);
		if (typeof value === "string" && value.length > 0) {
			return `${toolName} ${truncateInline(value, 52)}`;
		}
	}
	return toolName;
}

function classifyTurnFailure(lastAssistant: AssistantMessage | undefined): string | undefined {
	if (!lastAssistant) return undefined;
	switch (lastAssistant.stopReason) {
		case "error":
			return lastAssistant.errorMessage || "Model returned an error.";
		case "aborted":
			return lastAssistant.errorMessage || "Model request was aborted.";
		case "length":
			return "Model response hit the output token limit.";
		case "pending":
		case "deferred":
			return `Model response did not complete (${lastAssistant.stopReason}).`;
		case "stop":
		case "toolUse":
			return undefined;
		default: {
			const _exhaustive: never = lastAssistant.stopReason;
			return _exhaustive;
		}
	}
}

export function formatSingleCompletion(record: SubagentRecord): string {
	const header = `[Subagent ${record.id}${record.agent ? ` (${record.agent})` : ""} ${record.status}]`;
	let body: string;
	switch (record.status) {
		case "failed":
			body = `Error: ${record.error}${record.summary ? `\n\nLast output:\n${record.summary}` : ""}`;
			break;
		case "completed":
		case "queued":
		case "running":
		case "waiting":
		case "cancelled":
		case "interrupted":
			body = record.summary ?? "(no output)";
			break;
		default: {
			const _exhaustive: never = record;
			return _exhaustive;
		}
	}
	return `${header}\nTask: ${truncateInline(record.task, 120)}\n\n${body}`;
}

function formatWaitHeading(resolution: WaitResolution): string {
	switch (resolution.kind) {
		case "failed":
			return `Wait ended early because ${resolution.triggerId} failed:`;
		case "cancelled":
			return `Wait ended because ${resolution.triggerId} was cancelled:`;
		case "all_done":
			return `All ${resolution.records.length} subagent${resolution.records.length === 1 ? "" : "s"} finished:`;
		default: {
			const _exhaustive: never = resolution;
			return _exhaustive;
		}
	}
}

export function formatWaitResolution(resolution: WaitResolution): string {
	if (resolution.records.length === 0) return "No subagents to wait on.";
	const sections = [formatWaitHeading(resolution)];
	for (const rec of resolution.records) {
		const statusLine = `## ${rec.id}${rec.agent ? ` (${rec.agent})` : ""} [${rec.status}]`;
		switch (rec.status) {
			case "failed":
				sections.push(`${statusLine}\nError: ${rec.error}`);
				break;
			case "completed":
				sections.push(`${statusLine}\n${rec.summary}`);
				break;
			case "queued":
			case "running":
			case "waiting":
			case "cancelled":
			case "interrupted":
				sections.push(`${statusLine}\nLast activity: ${rec.lastActivity ?? rec.status}`);
				break;
			default: {
				const _exhaustive: never = rec;
				void _exhaustive;
			}
		}
	}
	return sections.join("\n\n");
}
