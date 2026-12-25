import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	type ExtensionContext,
	type ModelRegistry,
	ModelRuntime,
	type ScopedModel,
} from "@earendil-works/pi-coding-agent";
import {
	type AutocompleteItem,
	type AutocompleteProvider,
	type AutocompleteSuggestions,
	fuzzyFilter,
} from "@earendil-works/pi-tui";
import { parseThinkingLevel } from "./types.ts";

const MODEL_TAG_AT_CURSOR_RE = /(?:^|[\s([<{`])(@model:[^\s]*)$/u;
const MODEL_MENTION_RE = /(?:^|[\s([<{`])@model:([^\s)\]}<>`"'\\]+)/gu;
const TRAILING_PUNCTUATION_RE = /[.,;!?]+$/;

export type ResolvedModelResult =
	| { kind: "resolved"; model: Model<Api>; thinkingLevel?: ThinkingLevel }
	| { kind: "error"; error: string };

export type ModelLookupContext = Pick<ExtensionContext, "modelRegistry" | "scopedModels">;

export function getModelRuntime(modelRegistry: ModelRegistry): ModelRuntime | undefined {
	if (!("runtime" in modelRegistry)) return undefined;
	const candidate: unknown = Reflect.get(modelRegistry, "runtime");
	return candidate instanceof ModelRuntime ? candidate : undefined;
}

export function formatModelId(model: Model<Api>, thinkingLevel?: ThinkingLevel): string {
	const base = `${model.provider}/${model.id}`;
	return thinkingLevel ? `${base}:${thinkingLevel}` : base;
}

function splitThinkingSuffix(rawSpec: string): { modelSpec: string; thinkingLevel?: ThinkingLevel } {
	const trimmed = rawSpec.trim().replace(/^@model:/i, "").replace(/^model:pi\//i, "");
	const lastColon = trimmed.lastIndexOf(":");
	if (lastColon > 0) {
		const thinkingLevel = parseThinkingLevel(trimmed.slice(lastColon + 1));
		if (thinkingLevel) {
			return {
				modelSpec: trimmed.slice(0, lastColon),
				thinkingLevel,
			};
		}
	}
	return { modelSpec: trimmed };
}

function findByProviderAndId(
	registry: ModelRegistry,
	modelSpec: string,
	thinkingLevel?: ThinkingLevel,
): ResolvedModelResult | undefined {
	const slashIndex = modelSpec.indexOf("/");
	if (slashIndex <= 0) return undefined;
	const provider = modelSpec.slice(0, slashIndex);
	const modelId = modelSpec.slice(slashIndex + 1);
	const exact = registry.find(provider, modelId);
	return exact ? { kind: "resolved", model: exact, thinkingLevel } : undefined;
}

function findInScopedModels(
	scopedModels: readonly ScopedModel[],
	lowerSpec: string,
	thinkingLevel?: ThinkingLevel,
): ResolvedModelResult | undefined {
	const matches = scopedModels.filter((entry) => {
		const full = `${entry.model.provider}/${entry.model.id}`.toLowerCase();
		return full === lowerSpec || entry.model.id.toLowerCase() === lowerSpec;
	});
	if (matches.length === 1) {
		const hit = matches[0];
		return {
			kind: "resolved",
			model: hit.model,
			thinkingLevel: thinkingLevel ?? hit.thinkingLevel,
		};
	}
	if (matches.length > 1) {
		return {
			kind: "error",
			error: `Ambiguous model "${lowerSpec}". Specify provider/id: ${matches.map((m) => `${m.model.provider}/${m.model.id}`).join(", ")}.`,
		};
	}
	return undefined;
}

function findUniqueInList(
	models: readonly Model<Api>[],
	lowerSpec: string,
	thinkingLevel?: ThinkingLevel,
): ResolvedModelResult | undefined {
	const exactMatches = models.filter(
		(m) => m.id.toLowerCase() === lowerSpec || `${m.provider}/${m.id}`.toLowerCase() === lowerSpec,
	);
	if (exactMatches.length === 1) {
		return { kind: "resolved", model: exactMatches[0], thinkingLevel };
	}
	if (exactMatches.length > 1) {
		return {
			kind: "error",
			error: `Ambiguous model "${lowerSpec}". Specify provider/id: ${exactMatches.map((m) => `${m.provider}/${m.id}`).join(", ")}.`,
		};
	}

	const suffixMatches = models.filter((m) => m.id.toLowerCase().endsWith(`/${lowerSpec}`));
	if (suffixMatches.length === 1) {
		return { kind: "resolved", model: suffixMatches[0], thinkingLevel };
	}
	if (suffixMatches.length > 1) {
		return {
			kind: "error",
			error: `Ambiguous model "${lowerSpec}". Specify provider/id: ${suffixMatches.map((m) => `${m.provider}/${m.id}`).join(", ")}.`,
		};
	}
	return undefined;
}

export function resolveSubagentModel(options: {
	spec: string;
	ctx: ModelLookupContext;
}): ResolvedModelResult {
	const { modelSpec, thinkingLevel } = splitThinkingSuffix(options.spec);
	if (!modelSpec) {
		return { kind: "error", error: "Empty model specification." };
	}

	const lowerSpec = modelSpec.toLowerCase();
	return (
		findByProviderAndId(options.ctx.modelRegistry, modelSpec, thinkingLevel) ??
		findInScopedModels(options.ctx.scopedModels, lowerSpec, thinkingLevel) ??
		findUniqueInList(options.ctx.modelRegistry.getAvailable(), lowerSpec, thinkingLevel) ??
		findUniqueInList(options.ctx.modelRegistry.getAll(), lowerSpec, thinkingLevel) ?? {
			kind: "error",
			error: `Unknown model "${options.spec}".`,
		}
	);
}

export function extractModelMentions(text: string): string[] {
	const matches: string[] = [];
	const seen = new Set<string>();
	for (const match of text.matchAll(MODEL_MENTION_RE)) {
		const cleaned = match[1]?.replace(TRAILING_PUNCTUATION_RE, "").trim();
		if (cleaned && !seen.has(cleaned)) {
			seen.add(cleaned);
			matches.push(cleaned);
		}
	}
	return matches;
}

interface CandidateEntry {
	id: string;
	label: string;
	description: string;
	searchText: string;
}

function getAutocompleteCandidates(ctx: ModelLookupContext): CandidateEntry[] {
	if (ctx.scopedModels.length > 0) {
		return ctx.scopedModels.map((entry) => {
			const id = formatModelId(entry.model, entry.thinkingLevel);
			return {
				id,
				label: id,
				description:
					entry.model.name && entry.model.name !== entry.model.id
						? entry.model.name
						: entry.model.provider,
				searchText: `${id} ${entry.model.name ?? ""}`,
			};
		});
	}

	return ctx.modelRegistry.getAvailable().map((model) => {
		const id = formatModelId(model);
		return {
			id,
			label: id,
			description: model.name && model.name !== model.id ? model.name : model.provider,
			searchText: `${id} ${model.name ?? ""}`,
		};
	});
}

export function createModelAutocompleteProvider(options: {
	getContext: () => ModelLookupContext | undefined;
	current: AutocompleteProvider;
}): AutocompleteProvider {
	const { getContext, current } = options;
	const triggerChars = new Set(current.triggerCharacters ?? ["@"]);
	triggerChars.add("@");

	return {
		triggerCharacters: [...triggerChars],
		shouldTriggerFileCompletion: current.shouldTriggerFileCompletion?.bind(current),

		async getSuggestions(
			lines: string[],
			cursorLine: number,
			cursorCol: number,
			suggestOptions: { signal: AbortSignal; force?: boolean },
		): Promise<AutocompleteSuggestions | null> {
			const line = lines[cursorLine] ?? "";
			const beforeCursor = line.slice(0, cursorCol);
			const match = MODEL_TAG_AT_CURSOR_RE.exec(beforeCursor);
			if (!match) {
				return current.getSuggestions(lines, cursorLine, cursorCol, suggestOptions);
			}

			const prefix = match[1];
			const query = prefix.slice("@model:".length);
			const ctx = getContext();
			if (!ctx) return null;

			const candidates = getAutocompleteCandidates(ctx);
			const filtered = query ? fuzzyFilter(candidates, query, (c) => c.searchText) : candidates;
			if (filtered.length === 0) return null;

			const items: AutocompleteItem[] = filtered.map((c) => ({
				value: `@model:${c.id}`,
				label: c.label,
				description: c.description,
			}));

			return { items, prefix };
		},

		applyCompletion(
			lines: string[],
			cursorLine: number,
			cursorCol: number,
			item: AutocompleteItem,
			prefix: string,
		) {
			if (!prefix.startsWith("@model:")) {
				return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
			}

			const line = lines[cursorLine] ?? "";
			const startCol = Math.max(0, cursorCol - prefix.length);
			const before = line.slice(0, startCol);
			const after = line.slice(cursorCol);
			const needsTrailingSpace = after.length === 0 || !/^\s/.test(after);
			const inserted = needsTrailingSpace ? `${item.value} ` : item.value;

			const nextLines = [...lines];
			nextLines[cursorLine] = `${before}${inserted}${after}`;

			return {
				lines: nextLines,
				cursorLine,
				cursorCol: startCol + inserted.length,
			};
		},
	};
}
