// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Reactive hooks & helpers bridging a lab's `RobotKind` with the auto-seeded `StudioKind`.

import { idOf, type SessionId, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { type AgentConversation, AgentKind } from "@earendil-works/pi-roam/v1/sessions";
import { type Held, useAction, useThing, useThings } from "@earendil-works/pi-roam/v1/web";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type ClassifiedModelError, classifyModelError, studioClock } from "./audit.ts";
import { ageBandOf, type IdeaRow, type LabSettings, type RobotId, type StudioId, StudioKind } from "./contract.ts";
import { normalizeLocale } from "./messages.ts";
import {
	STUDIO_HEALTH_READ,
	STUDIO_KID_READ,
	STUDIO_PARENT_READ,
	type StudioKidHeld,
	type StudioParentHeld,
} from "./robot-held.ts";
import { useLabMessages } from "./use-lab-messages.ts";

const AGENT_HEALTH_READ = ["conversations", "main"] as const;
const ACTIVE_SURPRISE_WINDOW_MS = 4 * 60_000;

export function useStudioId(workspace: WorkspaceId): StudioId | undefined {
	const things = useThings(workspace, { kind: StudioKind });
	return things.kind === "ready"
		? things.rows.map((row) => idOf(StudioKind, row)).find((id) => id !== undefined)
		: undefined;
}

export function useStudioForKid(workspace: WorkspaceId): StudioKidHeld | undefined {
	const studioId = useStudioId(workspace);
	const hold = useThing(StudioKind, workspace, studioId, STUDIO_KID_READ);
	return hold.kind === "ready" ? hold.held : undefined;
}

export function useStudioForParent(workspace: WorkspaceId): {
	readonly studio: StudioParentHeld | undefined;
	readonly studioId: StudioId | undefined;
} {
	const studioId = useStudioId(workspace);
	const hold = useThing(StudioKind, workspace, studioId, STUDIO_PARENT_READ);
	return { studio: hold.kind === "ready" ? hold.held : undefined, studioId };
}

function useLiveSessionAlert(
	session: SessionId | null,
	fallbackWorkspace: WorkspaceId,
): { readonly classified: ClassifiedModelError; readonly rawDetail: string; readonly lastActivityAt: number } | null {
	const queryWs = (session ?? fallbackWorkspace) as unknown as WorkspaceId;
	const agentThings = useThings(queryWs, { kind: AgentKind });
	const agentId =
		session !== null && agentThings.kind === "ready"
			? agentThings.rows.map((row) => idOf(AgentKind, row)).find((id) => id !== undefined)
			: undefined;
	const agentHold = useThing(AgentKind, queryWs, agentId, AGENT_HEALTH_READ);
	if (session === null || agentHold.kind !== "ready") return null;
	const { main, conversations } = agentHold.held.data;
	const mainConv = conversations.rows.find((c) => c.conversation === main) ?? conversations.rows[0];
	if (mainConv?.run.kind !== "failed") return null;
	const rawDetail = mainConv.run.detail ?? mainConv.run.reason;
	return { classified: classifyModelError(rawDetail), rawDetail, lastActivityAt: mainConv.lastActivityAt };
}

export function useActiveSessionAlert(
	session: SessionId | null,
	workspace: WorkspaceId,
	studioId: StudioId | undefined,
): { readonly classified: ClassifiedModelError; readonly rawDetail: string; readonly lastActivityAt: number } | null {
	const raw = useLiveSessionAlert(session, workspace);
	const healthHold = useThing(StudioKind, workspace, raw !== null ? studioId : undefined, STUDIO_HEALTH_READ);
	if (raw === null) return null;
	if (healthHold.kind === "ready") {
		const h = healthHold.held.data.health;
		if (h.code === "none" && h.occurredAt >= raw.lastActivityAt && h.occurredAt > 0) return null;
	}
	return raw;
}

export function dailyQuotaFor(
	studio: StudioKidHeld | StudioParentHeld | undefined,
	robot: RobotId,
	settings: LabSettings,
): {
	readonly used: number;
	readonly limit: number;
	readonly bonus: number;
	readonly effective: number;
	readonly remaining: number;
	readonly unlimited: boolean;
} {
	const limit = settings.dailyNewGamesLimit ?? studio?.data.settings.defaultDailyNewGamesLimit ?? 3;
	const { dateKey } = studioClock(studio?.data.settings.schedule.timezone);
	const row = studio?.data.dailyQuotas.rows.find((q) => q.robot === robot && q.dateKey === dateKey);
	const used = row?.used ?? 0;
	const bonus = row?.bonus ?? 0;
	if (limit === 0) return { used, limit: 0, bonus, effective: 0, remaining: 999, unlimited: true };
	const effective = Math.max(0, limit + bonus);
	const remaining = Math.max(0, effective - used);
	return { used, limit, bonus, effective, remaining, unlimited: false };
}

type KidErrorKey = "kidErrDailyLimit" | "kidErrMic" | "kidErrOffline" | "kidErrGeneric";
type TranslateFn = (key: KidErrorKey) => string;

export function friendlyKidError(raw: string | undefined, t: TranslateFn): string | undefined {
	if (!raw) return undefined;
	if (/daily.*limit/i.test(raw)) return t("kidErrDailyLimit");
	if (/audio is blocked/i.test(raw)) return t("kidErrGeneric");
	if (/notallowederror|microphone|audioinput|getusermedia/i.test(raw)) return t("kidErrMic");
	if (/offline|network|disconnect|unavailable|fetch|timeout/i.test(raw)) return t("kidErrOffline");
	return t("kidErrGeneric");
}

function surprisePromptFor(language: string, brief: string): string {
	switch (normalizeLocale(language)) {
		case "de":
			return `Überrasch mich! Baue mir bitte sofort ohne Rückfrage ein komplett NEUES, originelles Spiel (kein bestehendes ändern!). ${brief}`;
		case "es":
			return `¡Sorpréndeme! Crea ahora mismo sin preguntar un juego completamente NUEVO y original (no edites ninguno existente). ${brief}`;
		case "ja":
			return `サプライズでおまかせ！質問なしで今すぐ完全新作のオリジナルゲームを作って（既存のゲームは上書きしないで）。 ${brief}`;
		default:
			return `Surprise me! Build a brand-new original game right away without asking a follow-up question (do not edit an existing game!). ${brief}`;
	}
}

export function useStudioKidState({
	studio,
	lab,
	robot,
	settings,
	latestGameAt,
	session,
	conv,
	onSurpriseClick,
	onSurpriseStarted,
	onSurpriseDismissed,
	onNotice,
}: {
	readonly studio: StudioKidHeld | undefined;
	readonly lab: WorkspaceId;
	readonly robot: RobotId;
	readonly settings: LabSettings;
	readonly latestGameAt: number;
	readonly session: SessionId | null;
	readonly conv: Held<typeof AgentConversation> | undefined;
	readonly onSurpriseClick?: () => void;
	readonly onSurpriseStarted?: () => void;
	readonly onSurpriseDismissed?: () => void;
	readonly onNotice?: (msg: string) => void;
}) {
	const { t } = useLabMessages(settings.language);
	const studioId = useStudioId(lab);
	const liveAlert = useActiveSessionAlert(session, lab, studioId);
	const studioAction = useAction(studio);
	const convAction = useAction(conv);
	const [justTriggered, setJustTriggered] = useState(false);
	const [twist, setTwist] = useState("");
	const [twistOpen, setTwistOpen] = useState(false);
	const [clockTick, setClockTick] = useState(0);
	const studioTz = studio?.data.settings.schedule.timezone;
	const currentDateKeyRef = useRef(studioClock(studioTz).dateKey);
	const prevLatestGameAt = useRef(latestGameAt);
	const reportedDetailRef = useRef("");
	const surpriseLockRef = useRef(false);
	const mountedRef = useRef(true);
	const studioOverlap = studioAction.overlap;
	const convOverlap = convAction.overlap;

	useEffect(() => {
		mountedRef.current = true;
		currentDateKeyRef.current = studioClock(studioTz).dateKey;
		const checkRollover = () => {
			const nextKey = studioClock(studioTz).dateKey;
			if (nextKey !== currentDateKeyRef.current) {
				currentDateKeyRef.current = nextKey;
				setClockTick((n) => n + 1);
			}
		};
		const onVis = () => {
			if (document.visibilityState === "visible") setClockTick((n) => n + 1);
		};
		document.addEventListener("visibilitychange", onVis);
		// Re-arming 60 s studio-timezone date check so tablets left open for days always roll over daily quotas cleanly.
		const rolloverTimer = window.setInterval(checkRollover, 60_000);
		return () => {
			mountedRef.current = false;
			document.removeEventListener("visibilitychange", onVis);
			window.clearInterval(rolloverTimer);
		};
	}, [studioTz]);

	void clockTick;
	const activeSurprise = studio?.data.surprises.rows.find(
		(s) =>
			s.robot === robot &&
			(s.status === "pending" || s.status === "building") &&
			Date.now() - s.createdAt < ACTIVE_SURPRISE_WINDOW_MS,
	);

	useEffect(() => {
		if (activeSurprise !== undefined) {
			setJustTriggered(false);
			const remainingMs = Math.max(1000, ACTIVE_SURPRISE_WINDOW_MS - (Date.now() - activeSurprise.createdAt) + 250);
			const id = window.setTimeout(() => setClockTick((n) => n + 1), remainingMs);
			return () => window.clearTimeout(id);
		}
		if (justTriggered) {
			const id = window.setTimeout(() => setJustTriggered(false), ACTIVE_SURPRISE_WINDOW_MS);
			return () => window.clearTimeout(id);
		}
	}, [activeSurprise, justTriggered]);

	useEffect(() => {
		const increased = latestGameAt > prevLatestGameAt.current;
		prevLatestGameAt.current = latestGameAt;
		if (!increased) return;
		setJustTriggered(false);
		const participate = studio?.can.participate;
		if (activeSurprise !== undefined && participate !== undefined) {
			void studioOverlap((ctx) =>
				participate.setSurpriseStatus({ robot, surprise: activeSurprise.surprise, status: "done" }, ctx),
			);
		}
	}, [latestGameAt, activeSurprise, studio, robot, studioOverlap]);

	useEffect(() => {
		if (liveAlert === null) {
			reportedDetailRef.current = "";
			return;
		}
		setJustTriggered(false);
		if (reportedDetailRef.current === liveAlert.rawDetail) return;
		reportedDetailRef.current = liveAlert.rawDetail;
		const participate = studio?.can.participate;
		if (participate !== undefined) {
			void studioOverlap((ctx) =>
				participate.reportProviderError({ robot, detail: liveAlert.rawDetail.slice(0, 750) }, ctx),
			);
		}
	}, [liveAlert, robot, studio, studioOverlap]);

	const participate = studio?.can.participate;
	const ageBand = ageBandOf(settings.age);
	const younger = ageBand === "young";
	const language = settings.language;
	const pendingUpgrades = useMemo(
		() => (studio ? studio.data.upgrades.rows.filter((u) => u.status === "pending" && u.robot === robot) : []),
		[studio, robot],
	);
	const savedIdeas: readonly IdeaRow[] = useMemo(
		() => (studio ? studio.data.ideas.rows.filter((i) => i.robot === robot && i.status === "idea") : []),
		[studio, robot],
	);
	const quota = dailyQuotaFor(studio, robot, settings);
	const limitReached = !quota.unlimited && quota.remaining <= 0;
	const creditsDepleted = liveAlert?.classified.code === "credits_depleted";
	const isBuildingSurprise = liveAlert === null && (justTriggered || activeSurprise !== undefined);
	const canSend = conv?.can.send?.submit !== undefined;

	const sendToRobot = useCallback(
		async (text: string, whenBusy: "steer" | "followUp" = "steer"): Promise<boolean> => {
			const submit = conv?.can.send?.submit;
			if (submit === undefined) return false;
			const sent = await convOverlap((ctx) =>
				submit({ parts: [text], whenBusy, requestId: crypto.randomUUID() }, ctx),
			);
			return sent.kind === "done";
		},
		[conv, convOverlap],
	);

	const onSurprise = async () => {
		if (
			surpriseLockRef.current ||
			participate === undefined ||
			!canSend ||
			limitReached ||
			creditsDepleted ||
			isBuildingSurprise ||
			studioAction.pending
		) {
			return;
		}
		surpriseLockRef.current = true;
		onSurpriseClick?.();
		setJustTriggered(true);
		try {
			const cleanTwist = twist.trim();
			const res = await studioAction.run((ctx) =>
				participate.triggerSurprise({ robot, ...(cleanTwist === "" ? {} : { twist: cleanTwist }) }, ctx),
			);
			if (!mountedRef.current) return;
			if (res.kind !== "done") {
				setJustTriggered(false);
				return;
			}
			const s = res.value;
			const ok = await sendToRobot(surprisePromptFor(language, s.brief));
			if (!mountedRef.current) return;
			if (ok) {
				setTwist("");
				setTwistOpen(false);
				onSurpriseStarted?.();
			} else {
				setJustTriggered(false);
				await studioAction.overlap((ctx) =>
					participate.setSurpriseStatus({ robot, surprise: s.surprise, status: "dismissed" }, ctx),
				);
			}
		} finally {
			surpriseLockRef.current = false;
		}
	};

	const onDismissSurprise = async () => {
		setJustTriggered(false);
		onSurpriseDismissed?.();
		if (participate === undefined || activeSurprise === undefined) return;
		await studioAction.run((ctx) =>
			participate.setSurpriseStatus({ robot, surprise: activeSurprise.surprise, status: "dismissed" }, ctx),
		);
	};

	const onDecideUpgrade = async (upgrade: (typeof pendingUpgrades)[number], keep: boolean) => {
		if (participate === undefined) return;
		// Server `decideUpgrade(..., keep: false)` atomically restores the pre-upgrade game snapshot (works offline/0 credits).
		const res = await studioAction.run((ctx) =>
			participate.decideUpgrade({ robot, upgrade: upgrade.upgrade, keep }, ctx),
		);
		if (res.kind === "done") {
			if (!keep) onNotice?.(`↩️ ${t("kidRevertingNotice", settings.robot, upgrade.gameTitle)}`);
			else onNotice?.(`👍 ${t("kidKeptNotice", upgrade.gameTitle)}`);
		}
	};

	return {
		available: studio !== undefined && participate !== undefined,
		ageBand,
		younger,
		language,
		quota,
		liveAlert,
		pendingUpgrades,
		savedIdeas,
		canSend,
		limitReached,
		creditsDepleted,
		isBuildingSurprise,
		activeSurprise,
		twist,
		setTwist,
		twistOpen,
		setTwistOpen,
		onSurprise,
		onDismissSurprise,
		onDecideUpgrade,
		sendToRobot,
		actionPending: studioAction.pending || convAction.pending,
		actionError: friendlyKidError(studioAction.error ?? convAction.error, t),
	};
}

export type StudioKidState = ReturnType<typeof useStudioKidState>;
