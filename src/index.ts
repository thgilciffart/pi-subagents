import type {
	BeforeAgentStartEventResult,
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { formatAgentsPromptSection } from "./agents.ts";
import { getChildSpawnContext, type SubagentOwnerContext } from "./child-context.ts";
import { loadConfig } from "./config.ts";
import { type ChildResourceFactory, SubagentCoordinator } from "./coordinator.ts";
import { createModelAutocompleteProvider, extractModelMentions } from "./models.ts";
import { canMountLeftSidebar, SubagentsSidebarController } from "./sidebar.ts";
import { formatRecoveryNote, SubagentStore } from "./storage.ts";
import { registerSubagentTools } from "./tools.ts";
import type { OwnerContext, SubagentRecord, SubagentsConfig } from "./types.ts";
import {
	clearSubagentWidget,
	formatStatusBarText,
	registerSubagentUI,
	syncSubagentWidget,
} from "./ui.ts";

export interface SubagentsExtensionOptions {
	configOverride?: Partial<SubagentsConfig>;
	createChildResources?: ChildResourceFactory;
}

interface ActiveSessionState {
	ctx: ExtensionContext;
	coordinator: SubagentCoordinator;
	rootOwner: Extract<OwnerContext, { kind: "root" }>;
	sidebarController?: SubagentsSidebarController;
	pendingRecoveryNote?: string;
	unsubscribeStatus?: () => void;
	widgetMounted: boolean;
}

function trackBatchToolCount(pi: ExtensionAPI): () => number {
	let lastBatchToolCalls = 1;
	pi.on("message_end", (event) => {
		if (event.message.role === "assistant" && Array.isArray(event.message.content)) {
			const count = event.message.content.filter((b) => b.type === "toolCall").length;
			if (count > 0) lastBatchToolCalls = count;
		}
	});
	return () => lastBatchToolCalls;
}

export function createSubagentsExtension(options: SubagentsExtensionOptions = {}) {
	return function subagentsExtension(pi: ExtensionAPI): void {
		const getCurrentBatchToolCount = trackBatchToolCount(pi);

		const childCtx = getChildSpawnContext();
		if (childCtx) {
			if (!childCtx.claimed && childCtx.allowNested) {
				childCtx.claimed = true;
				childCtx.registerNestedTools(pi, childCtx.coordinator, childCtx.getOwner);
			}
			return;
		}

		let state: ActiveSessionState | undefined;
		let autocompleteRegistered = false;

		const registerNestedTools = (
			childPi: ExtensionAPI,
			sharedCoordinator: SubagentCoordinator,
			getChildOwner: () => SubagentOwnerContext | undefined,
		) => {
			const getChildBatchCount = trackBatchToolCount(childPi);
			registerSubagentTools({
				pi: childPi,
				getCoordinator: () => sharedCoordinator,
				getOwner: getChildOwner,
				getCurrentBatchToolCount: getChildBatchCount,
			});
		};

		const syncChrome = (active: ActiveSessionState) => {
			if (!active.ctx.hasUI) return;
			active.ctx.ui.setStatus(
				"subagents",
				formatStatusBarText(active.coordinator, active.ctx.ui.theme),
			);
			const counts = active.coordinator.getActiveCounts();
			const hasActive = counts.running + counts.waiting + counts.queued > 0;
			const showWidget = hasActive && !(active.sidebarController?.isOpen ?? false);
			if (showWidget && !active.widgetMounted) {
				active.widgetMounted = true;
				syncSubagentWidget(active.ctx, active.coordinator);
			} else if (!showWidget && active.widgetMounted) {
				active.widgetMounted = false;
				clearSubagentWidget(active.ctx);
			} else if (showWidget && active.ctx.mode === "rpc") {
				syncSubagentWidget(active.ctx, active.coordinator);
			}
		};

		const attachSidebar = (active: ActiveSessionState, ctx: ExtensionContext) => {
			if (!ctx.hasUI || ctx.mode !== "tui" || active.sidebarController) return;
			ctx.ui.setWidget("pi-subagents-attach", (tui, theme) => {
				if (state === active && !active.sidebarController && canMountLeftSidebar(tui)) {
					active.sidebarController = new SubagentsSidebarController({
						tui,
						theme,
						coordinator: active.coordinator,
						rootOwner: active.rootOwner,
						getContext: () => state?.ctx,
						getSessionName: () => pi.getSessionName(),
						onOpenStateChange: () => {
							if (state === active) syncChrome(active);
						},
					});
				}
				queueMicrotask(() => {
					if (state === active) ctx.ui.setWidget("pi-subagents-attach", undefined);
				});
				return { render: () => [], invalidate() {} };
			});
		};

		const teardownSession = async () => {
			const previous = state;
			state = undefined;
			if (!previous) return;
			previous.unsubscribeStatus?.();
			previous.sidebarController?.dispose();
			if (previous.ctx.hasUI) {
				previous.ctx.ui.setStatus("subagents", undefined);
				previous.ctx.ui.setWidget("pi-subagents-attach", undefined);
				clearSubagentWidget(previous.ctx);
			}
			await previous.coordinator.shutdown();
		};

		const initializeForSession = async (ctx: ExtensionContext) => {
			await teardownSession();

			const config = loadConfig({
				cwd: ctx.cwd,
				projectTrusted: ctx.isProjectTrusted(),
				override: options.configOverride,
			});

			const sessionFile = ctx.sessionManager.getSessionFile();
			const sessionId = ctx.sessionManager.getSessionId();
			const store = new SubagentStore({
				parentSessionFile: sessionFile,
				parentSessionId: sessionId,
			});

			const recovered: SubagentRecord[] = store.recoverInterrupted();
			const pendingRecoveryNote = recovered.length > 0 ? formatRecoveryNote(recovered) : undefined;

			const rootOwner: Extract<OwnerContext, { kind: "root" }> = {
				kind: "root",
				depth: 0,
				cwd: ctx.cwd,
				sessionFile,
				blockingWait: ctx.mode === "print" || ctx.mode === "json",
				deliverWake: (content, details) => {
					const activeCtx = state?.ctx;
					const idle = activeCtx ? activeCtx.isIdle() : true;
					pi.sendMessage(
						{
							customType: "subagent-update",
							content,
							display: true,
							details,
						},
						{
							triggerTurn: true,
							deliverAs: idle ? undefined : "followUp",
						},
					);
				},
			};

			const coordinator = new SubagentCoordinator({
				store,
				config,
				getRootContext: () => state?.ctx,
				registerNestedTools,
				createChildResources: options.createChildResources,
			});
			coordinator.setRootOwner(rootOwner);

			const nextState: ActiveSessionState = {
				ctx,
				coordinator,
				rootOwner,
				pendingRecoveryNote,
				widgetMounted: false,
			};
			state = nextState;

			if (ctx.hasUI) {
				if (!autocompleteRegistered) {
					autocompleteRegistered = true;
					ctx.ui.addAutocompleteProvider((current) =>
						createModelAutocompleteProvider({
							getContext: () => state?.ctx,
							current,
						}),
					);
				}
				nextState.unsubscribeStatus = coordinator.subscribe(() => {
					if (state === nextState) syncChrome(nextState);
				});
				attachSidebar(nextState, ctx);
				if (ctx.mode === "tui") {
					coordinator.warmBaseResources(ctx.cwd, ctx.isProjectTrusted());
				}
				syncChrome(nextState);

				if (recovered.length > 0) {
					ctx.ui.notify(
						`${recovered.length} subagent${recovered.length === 1 ? "" : "s"} interrupted from prior session. Send a message to inspect or continue.`,
						"warning",
					);
				}
			}
		};

		registerSubagentTools({
			pi,
			getCoordinator: () => state?.coordinator,
			getOwner: () => state?.rootOwner,
			getCurrentBatchToolCount,
		});
		registerSubagentUI({
			pi,
			getCoordinator: () => state?.coordinator,
			getRootOwner: () => state?.rootOwner,
			getSidebarController: () => state?.sidebarController,
			ensureSidebarAttached: (ctx) => {
				if (state) attachSidebar(state, ctx);
			},
			configOverride: options.configOverride,
		});

		pi.on("session_start", async (_event, ctx) => {
			await initializeForSession(ctx);
		});

		pi.on("before_agent_start", async (event, ctx): Promise<BeforeAgentStartEventResult | undefined> => {
			if (!state) return undefined;
			state.ctx = ctx;
			state.rootOwner.cwd = ctx.cwd;
			state.rootOwner.sessionFile = ctx.sessionManager.getSessionFile();

			const promptAdditions: string[] = [];
			const agentsSection = formatAgentsPromptSection(state.coordinator.getAgents(ctx.cwd));
			if (agentsSection) promptAdditions.push(agentsSection);

			let recoveryMessage: string | undefined;
			if (event.messageType === "user") {
				const mentions = extractModelMentions(event.prompt);
				if (mentions.length > 0) {
					const noun = mentions.length === 1 ? "model" : "models";
					promptAdditions.push(
						`User tagged subagent ${noun}: ${mentions.join(", ")}. Pass each model id to subagent_start.model for the corresponding subagent.`,
					);
				}
				if (state.pendingRecoveryNote) {
					recoveryMessage = state.pendingRecoveryNote;
					state.pendingRecoveryNote = undefined;
					state.coordinator.store.acknowledgeRecovery();
				}
			}

			const result: BeforeAgentStartEventResult = {};
			if (promptAdditions.length > 0) {
				result.systemPrompt = `${event.systemPrompt}\n\n${promptAdditions.join("\n\n")}`;
			}
			if (recoveryMessage) {
				result.message = {
					customType: "subagent-recovery",
					content: recoveryMessage,
					display: true,
					details: { kind: "recovery" },
				};
			}

			return Object.keys(result).length > 0 ? result : undefined;
		});

		pi.on("session_shutdown", async () => {
			await teardownSession();
		});
	};
}

export default createSubagentsExtension();
