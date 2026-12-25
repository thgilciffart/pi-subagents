import { AsyncLocalStorage } from "node:async_hooks";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SubagentCoordinator } from "./coordinator.ts";
import type { OwnerContext } from "./types.ts";

export type SubagentOwnerContext = Extract<OwnerContext, { kind: "subagent" }>;

export interface ChildSpawnContext {
	coordinator: SubagentCoordinator;
	getOwner: () => SubagentOwnerContext | undefined;
	allowNested: boolean;
	registerNestedTools: (
		pi: ExtensionAPI,
		coordinator: SubagentCoordinator,
		getOwner: () => SubagentOwnerContext | undefined,
	) => void;
	claimed: boolean;
}

const ALS_SYMBOL = Symbol.for("pi-subagents:child-context-als");

function getStorage(): AsyncLocalStorage<ChildSpawnContext> {
	const existing: unknown = Reflect.get(globalThis, ALS_SYMBOL);
	if (existing instanceof AsyncLocalStorage) {
		return existing;
	}
	const created = new AsyncLocalStorage<ChildSpawnContext>();
	Reflect.set(globalThis, ALS_SYMBOL, created);
	return created;
}

export function runWithChildContext<T>(options: {
	ctx: ChildSpawnContext;
	fn: () => Promise<T>;
}): Promise<T> {
	return getStorage().run(options.ctx, options.fn);
}

export function getChildSpawnContext(): ChildSpawnContext | undefined {
	return getStorage().getStore();
}
