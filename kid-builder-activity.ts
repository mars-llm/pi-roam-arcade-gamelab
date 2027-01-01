// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Reactive background-builder activity tracker for KidView (`arcade.gamelab`).
// Watches `AgentKind.conversations` in the lab's session so background subagent game builds
// (spawned while the main robot stays responsive) keep the progress bar, working avatar, and
// real-time milestone stage alive from spawn until completion.

import {
	type SessionId,
	ThingsList,
	type Watchable,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AgentConversation, AgentKind, type AgentThingId } from "@earendil-works/pi-roam/v1/sessions";
import { type Action, type ConversationView, useAction, useHeld } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useMemo, useRef, useState } from "react";

/** 4-stage milestone index matching `BuildProgressCard` (`0=plan`, `1=art`, `2=code`, `3=test`). */
export type BuilderStage = 0 | 1 | 2 | 3;

export type BuilderActivity = {
	readonly busy: boolean;
	readonly startedAt: number | null;
	readonly stage: BuilderStage;
	readonly toolCount: number;
	readonly activeTool: string | null;
	readonly activeCount: number;
};

export type ConversationSummaryRow = {
	readonly conversation: ConversationKey;
	readonly run?: { readonly kind?: string } | null;
	readonly lastActivityAt?: number;
};

export const IDLE_BUILDER_ACTIVITY: BuilderActivity = {
	busy: false,
	startedAt: null,
	stage: 0,
	toolCount: 0,
	activeTool: null,
	activeCount: 0,
};

const THINGS_LIST_READ = ["list"] as const;
const AGENT_CONVS_READ = ["conversations"] as const;
const CONV_NO_READ = [] as const;

/** Maps an Arcade GameLab / Pi Roam tool name to its child-facing build milestone stage (`0..3`). */
export function classifyBuilderTool(toolName: string): BuilderStage | null {
	const name = toolName.trim().toLowerCase();
	if (!name) return null;
	if (/(?:assets|asset[-_]packs|forge[-_]sprite|search[-_]assets)/i.test(name)) return 1;
	if (/(?:__make$|__rewrite$|__edit$|save[-_]?game|edit[-_]?game|write|patch)/i.test(name)) return 2;
	if (/(?:__audit$|__errors$|__open$|propose[-_]upgrade|test|verify)/i.test(name)) return 3;
	if (/(?:__read$|__list$|__settings$|subagent|spawn)/i.test(name)) return 0;
	return null;
}

/** Finds all actively running background subagent conversations (excluding the main robot chat). */
export function findActiveBuilders(
	rows: readonly ConversationSummaryRow[],
	mainConversation: ConversationKey | undefined,
): readonly ConversationSummaryRow[] {
	return rows.filter((row) => row.conversation !== mainConversation && row.run?.kind === "busy");
}

/** Extracts monotonic milestone stage, tool count, and active tool name from a builder `ConversationView`. */
export function extractBuilderLiveInfo(view: ConversationView | null): {
	readonly stage: BuilderStage;
	readonly toolCount: number;
	readonly activeTool: string | null;
} {
	if (!view) return { stage: 0, toolCount: 0, activeTool: null };
	let stage: BuilderStage = 0;
	let toolCount = 0;
	let activeTool: string | null = null;

	const bump = (toolName: string | undefined, isRunning: boolean) => {
		if (!toolName) return;
		toolCount += 1;
		const mapped = classifyBuilderTool(toolName);
		if (mapped !== null && mapped > stage) stage = mapped;
		if (isRunning) activeTool = toolName;
	};

	for (const entry of view.entries) {
		const first = entry.model?.[0] as { readonly role?: string; readonly content?: readonly unknown[] } | undefined;
		if (first?.role !== "assistant" || !Array.isArray(first.content)) continue;
		for (const part of first.content) {
			if (part !== null && typeof part === "object") {
				const rec = part as { readonly type?: string; readonly name?: string };
				if (rec.type === "toolCall" && typeof rec.name === "string") {
					bump(rec.name, false);
				}
			}
		}
	}

	const live = view.docs["pi.live"] as
		| {
				readonly generation?: {
					readonly message?: { readonly role?: string; readonly content?: readonly unknown[] };
				};
				readonly tools?: readonly {
					readonly name?: string;
					readonly toolName?: string;
					readonly result?: unknown;
				}[];
		  }
		| undefined;
	const streamingContent = live?.generation?.message?.content;
	if (live?.generation?.message?.role === "assistant" && Array.isArray(streamingContent)) {
		for (const part of streamingContent) {
			if (part !== null && typeof part === "object") {
				const rec = part as { readonly type?: string; readonly name?: string };
				if (rec.type === "toolCall" && typeof rec.name === "string") {
					bump(rec.name, true);
				}
			}
		}
	}
	for (const tool of live?.tools ?? []) {
		const name = typeof tool.name === "string" ? tool.name : typeof tool.toolName === "string" ? tool.toolName : "";
		if (!name) continue;
		bump(name, tool.result === undefined);
	}

	return { stage, toolCount, activeTool };
}

function watchBuilderView(
	watchable: Watchable<ConversationView | null>,
	overlap: Action["overlap"],
	onValue: (view: ConversationView | null) => void,
): () => void {
	const abort = new AbortController();
	let watcher: { stop?: () => unknown } | undefined;
	void overlap((ctx) => watchable.watch(withAbortSignal(abort.signal, ctx))).then((res) => {
		if (res.kind === "failed") return;
		watcher = res.value as unknown as { stop?: () => unknown };
		if (abort.signal.aborted) {
			void watcher?.stop?.();
			return;
		}
		onValue(res.value.value);
		res.value.start(async (msg) => {
			if (abort.signal.aborted) return;
			if (msg.kind === "value") onValue(msg.value);
		});
	});
	return () => {
		abort.abort();
		void watcher?.stop?.();
	};
}

/**
 * Reactively tracks running background builder subagents in the lab's Pi Roam session.
 * Fails gracefully to `IDLE_BUILDER_ACTIVITY` if the session has no agent or caller lacks access.
 */
export function useActiveBuilder(
	session: SessionId | null,
	mainConversation: ConversationKey | undefined,
): BuilderActivity {
	const ws = session as unknown as WorkspaceId | null;
	const thingsParams = useMemo(
		() => (ws === null ? undefined : { workspace: ws, kind: AgentKind.name, from: "" as const }),
		[ws],
	);
	const thingsHold = useHeld(ThingsList, thingsParams, THINGS_LIST_READ);
	const agentThing =
		thingsHold.kind === "ready" ? (thingsHold.held.data.list.rows[0]?.thing as AgentThingId | undefined) : undefined;

	const agentParams = useMemo(
		() => (ws === null || agentThing === undefined ? undefined : { workspace: ws, thing: agentThing }),
		[ws, agentThing],
	);
	const agentHold = useHeld(AgentKind.contract, agentParams, AGENT_CONVS_READ);
	const convRows = agentHold.kind === "ready" ? agentHold.held.data.conversations.rows : undefined;

	const activeBuilders = useMemo(
		() => (convRows ? findActiveBuilders(convRows, mainConversation) : []),
		[convRows, mainConversation],
	);
	const busy = activeBuilders.length > 0;
	const primaryBuilderConv = activeBuilders[0]?.conversation;

	const builderConvParams = useMemo(
		() =>
			session === null || primaryBuilderConv === undefined
				? undefined
				: { session, conversation: primaryBuilderConv },
		[session, primaryBuilderConv],
	);
	const builderConvHold = useHeld(AgentConversation, builderConvParams, CONV_NO_READ);
	const builderConv = builderConvHold.kind === "ready" ? builderConvHold.held : undefined;
	const { overlap } = useAction(builderConv);

	const startedAtRef = useRef<number | null>(null);
	if (!busy) {
		startedAtRef.current = null;
	} else if (startedAtRef.current === null) {
		startedAtRef.current = Date.now();
	}
	const startedAt = startedAtRef.current;

	const [liveInfo, setLiveInfo] = useState<{
		readonly stage: BuilderStage;
		readonly toolCount: number;
		readonly activeTool: string | null;
	}>({ stage: 0, toolCount: 0, activeTool: null });
	const prevConvRef = useRef<ConversationKey | undefined>(undefined);

	useEffect(() => {
		if (!busy) {
			prevConvRef.current = undefined;
			setLiveInfo({ stage: 0, toolCount: 0, activeTool: null });
			return;
		}
		if (prevConvRef.current !== primaryBuilderConv) {
			prevConvRef.current = primaryBuilderConv;
			setLiveInfo({ stage: 0, toolCount: 0, activeTool: null });
		}
	}, [busy, primaryBuilderConv]);

	const builderView = builderConv?.can.read?.view as Watchable<ConversationView | null> | undefined;
	useEffect(() => {
		if (!busy || builderView === undefined) return;
		return watchBuilderView(builderView, overlap, (view) => {
			const next = extractBuilderLiveInfo(view);
			setLiveInfo((prev) =>
				prev.stage === next.stage && prev.toolCount === next.toolCount && prev.activeTool === next.activeTool
					? prev
					: {
							stage: next.stage > prev.stage ? next.stage : prev.stage,
							toolCount: Math.max(prev.toolCount, next.toolCount),
							activeTool: next.activeTool,
						},
			);
		});
	}, [busy, builderView, overlap]);

	return useMemo(
		() =>
			busy
				? {
						busy: true,
						startedAt,
						stage: liveInfo.stage,
						toolCount: liveInfo.toolCount,
						activeTool: liveInfo.activeTool,
						activeCount: activeBuilders.length,
					}
				: IDLE_BUILDER_ACTIVITY,
		[busy, startedAt, liveInfo, activeBuilders.length],
	);
}
