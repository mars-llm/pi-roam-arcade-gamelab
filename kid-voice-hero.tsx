// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Center VoiceHero stage, build progress card, and VoiceEngine lifecycle hook for KidView.

import type { Context, WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { AgentConversation } from "@earendil-works/pi-roam/v1/sessions";
import { type Action, type Held, useAction } from "@earendil-works/pi-roam/v1/web";
import { type FormEvent, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import {
	ageBandOf,
	type GameId,
	type LabSettings,
	type RobotId,
	type TtsPronunciationRule,
	type VoiceProfile,
} from "./contract.ts";
import { type AvatarState, KidAvatar } from "./kid-avatar.tsx";
import { type BuilderActivity, type BuilderStage, IDLE_BUILDER_ACTIVITY } from "./kid-builder-activity.ts";
import type { VoiceActionsHandle } from "./kid-prefs.ts";
import styles from "./lab.module.css";
import type { Play } from "./robot-held.ts";
import { friendlyKidError, KidStatusBanners, KidSurpriseAction, type StudioKidState } from "./studio-bridge.tsx";
import { useLabMessages } from "./use-lab-messages.ts";
import { type VoiceChat, VoiceEngine, type VoicePhase } from "./voice/engine.ts";
import { InstantVoiceCache } from "./voice/instant-cache.ts";

export function VoiceHero({
	builderActivity = IDLE_BUILDER_ACTIVITY,
	play,
	lab,
	robot,
	magic,
	conv,
	settings,
	showing,
	showTyping,
	speechOutput,
	speechReady,
	latestGameAt,
	surpriseSeq,
	surpriseDismissSeq,
	ttsDictionary,
	voiceActionsRef,
	voiceProfile,
	onShowGame,
}: {
	readonly builderActivity?: BuilderActivity;
	readonly play: Play;
	readonly lab: WorkspaceId;
	readonly robot: RobotId;
	readonly magic: StudioKidState;
	readonly conv: Held<typeof AgentConversation> | undefined;
	readonly settings: LabSettings;
	readonly showing: GameId | null;
	readonly showTyping: boolean;
	readonly speechOutput: boolean;
	readonly speechReady: boolean;
	readonly latestGameAt: number;
	readonly surpriseSeq: number;
	readonly surpriseDismissSeq: number;
	readonly ttsDictionary: readonly TtsPronunciationRule[];
	readonly voiceActionsRef: { current: VoiceActionsHandle };
	readonly voiceProfile: VoiceProfile;
	readonly onShowGame: (game: GameId) => void;
}) {
	const { t } = useLabMessages(settings.language);
	const voice = useVoice(
		play,
		lab,
		robot,
		conv,
		settings,
		voiceProfile,
		showing !== null,
		speechOutput,
		speechReady,
		ttsDictionary,
		voiceActionsRef,
	);
	const { engine, listening } = voice;
	const [typedText, setTypedText] = useState("");
	const effectivePhase: VoicePhase =
		!listening && (voice.phase === "listening" || voice.phase === "connecting") ? "off" : voice.phase;

	const [buildStartedAt, setBuildStartedAt] = useState<number | null>(null);
	const prevLatestRef = useRef(latestGameAt);
	const prevSurpriseRef = useRef(surpriseSeq);
	const prevDismissRef = useRef(surpriseDismissSeq);
	const clearBuild = useCallback(() => setBuildStartedAt(null), []);

	useEffect(() => {
		if (surpriseSeq > prevSurpriseRef.current) {
			prevSurpriseRef.current = surpriseSeq;
			setBuildStartedAt(Date.now());
		}
	}, [surpriseSeq]);

	useEffect(() => {
		if (surpriseDismissSeq > prevDismissRef.current) {
			prevDismissRef.current = surpriseDismissSeq;
			setBuildStartedAt(null);
		}
	}, [surpriseDismissSeq]);

	useEffect(() => {
		if (latestGameAt > prevLatestRef.current) {
			prevLatestRef.current = latestGameAt;
			setBuildStartedAt(null);
		} else {
			prevLatestRef.current = latestGameAt;
		}
	}, [latestGameAt]);

	useEffect(() => {
		if (showing !== null || magic.liveAlert !== null || effectivePhase === "error") {
			setBuildStartedAt(null);
		}
	}, [showing, magic.liveAlert, effectivePhase]);

	const builderBusy = builderActivity.busy;

	useEffect(() => {
		if (builderBusy) setBuildStartedAt((prev) => prev ?? builderActivity.startedAt ?? Date.now());
	}, [builderBusy, builderActivity.startedAt]);

	useEffect(() => {
		if (voice.phase === "working") setBuildStartedAt((prev) => prev ?? Date.now());
	}, [voice.phase]);

	useEffect(() => {
		if (buildStartedAt === null) return;
		// Keep build progress alive for the entire duration of a background builder subagent or Surprise Me! run,
		// even while the main robot speaks, listens, or sits idle between messages.
		if (builderBusy || magic.isBuildingSurprise) return;
		if (effectivePhase === "speaking" || effectivePhase === "listening" || effectivePhase === "hearing") {
			setBuildStartedAt(null);
			return;
		}
		if (effectivePhase === "off") {
			const id = window.setTimeout(() => setBuildStartedAt(null), 4000);
			return () => window.clearTimeout(id);
		}
	}, [buildStartedAt, builderBusy, effectivePhase, magic.isBuildingSurprise]);

	const activeStartedAt = buildStartedAt ?? (builderBusy ? builderActivity.startedAt : null);
	const buildActive = activeStartedAt !== null;
	const state: AvatarState =
		effectivePhase === "speaking" || effectivePhase === "hearing" || effectivePhase === "error"
			? faceState(effectivePhase)
			: buildActive
				? "tool"
				: faceState(effectivePhase);
	const limitReached = magic.available && magic.limitReached;
	const greeting = limitReached
		? magic.younger
			? t("kidGreetingLimitYoung", magic.quota.effective)
			: t("kidGreetingLimitOlder", magic.quota.effective)
		: t("kidGreeting", settings.child.trim());
	const shownText = engine.saying ?? engine.heard ?? engine.lastReplyText ?? greeting;
	const showBubble = !buildActive || Boolean(engine.saying || engine.heard);
	const shownPhase: VoicePhase = buildActive && effectivePhase === "off" ? "working" : effectivePhase;
	const friendlyVoiceError = speechReady ? friendlyKidError(engine.error, t) : undefined;
	const sendingTypedRef = useRef(false);

	const submitTyped = async (e: FormEvent) => {
		e.preventDefault();
		const text = typedText.trim();
		if (!text || !magic.canSend || magic.actionPending || sendingTypedRef.current) return;
		sendingTypedRef.current = true;
		try {
			// Mute any active open-mic utterance so stale voice interim cannot race with the typed message.
			if (engine.running && !engine.muted) engine.setMuted(true);
			if (speechOutput) engine.playTypedReaction(text);
			else engine.clearReplyText(text);
			const ok = await magic.sendToRobot(text);
			if (ok) setTypedText("");
		} finally {
			sendingTypedRef.current = false;
		}
	};

	const phaseLabel = (): string => {
		switch (shownPhase) {
			case "listening":
			case "talking":
				return t("kidListening");
			case "hearing":
				return t("kidHearing");
			case "thinking":
			case "preparing":
			case "connecting":
				return t("kidThinking");
			case "working":
				return t("kidWorking");
			case "speaking":
				return t("kidSpeaking");
			case "error":
				return t("kidVoiceError");
			case "off":
				return "";
		}
	};

	const avatarLabel = !speechReady
		? settings.robot
		: listening
			? t("kidStopListening")
			: engine.reading || voice.phase === "speaking"
				? t("kidStopSpeaking")
				: t("kidTalkTo", settings.robot);
	const typingLabel = limitReached
		? t("kidTypeLimitPlaceholder", settings.robot)
		: t("kidTypePlaceholder", settings.robot);

	return (
		<>
			<KidAvatar
				className={styles.face}
				data={{ "data-face": state }}
				label={avatarLabel}
				onTap={speechReady ? voice.tap : undefined}
				robotName={settings.robot}
				state={state}
				theme={settings.theme}
			/>
			{showBubble ? (
				<div
					aria-live="polite"
					className={`${styles.said} ${limitReached && !engine.saying && !engine.heard ? styles.saidLimitReached : ""}`}
					data-limit-reached={limitReached ? "true" : "false"}
					data-said=""
				>
					{shownText}
				</div>
			) : null}
			{shownPhase !== "off" ? (
				<div aria-live="polite" className={styles.state} data-phase={shownPhase}>
					{phaseLabel()}
					{shownPhase === "thinking" || shownPhase === "working" ? (
						<span aria-hidden="true" className={styles.buildCursor} />
					) : null}
				</div>
			) : null}
			{activeStartedAt !== null ? (
				<BuildProgressCard
					language={settings.language}
					liveStage={builderBusy ? builderActivity.stage : undefined}
					onExpire={clearBuild}
					robotName={settings.robot}
					startedAt={activeStartedAt}
				/>
			) : null}
			<div className={styles.kidActionRow} data-kid-actions="">
				{speechReady ? (
					<button
						className={`${styles.micButton} ${!speechOutput ? styles.micButtonQuiet : ""}`}
						data-listening={listening ? "true" : "false"}
						data-quiet={!speechOutput ? "true" : "false"}
						onClick={voice.tap}
						type="button"
					>
						{listening
							? `⏹️ ${t("kidStopListening")}`
							: engine.reading || voice.phase === "speaking"
								? `🤫 ${t("kidStopSpeaking")}`
								: limitReached
									? `🎤 ${magic.younger ? t("kidUpgradeYoung", settings.robot) : t("kidUpgradeOlder")}`
									: `🎤 ${t("kidTalkTo", settings.robot)}`}
					</button>
				) : null}
				<KidSurpriseAction magic={magic} settings={settings} />
			</div>
			{showTyping ? (
				<form className={styles.kidTypingForm} data-kid-typing-form="" onSubmit={submitTyped}>
					<input
						aria-label={typingLabel}
						className={styles.kidTypingInput}
						data-kid-typing-input=""
						disabled={!magic.canSend}
						maxLength={400}
						onChange={(e) => setTypedText(e.currentTarget.value)}
						placeholder={typingLabel}
						type="text"
						value={typedText}
					/>
					<button
						aria-label={t("kidSend")}
						className={styles.kidTypingSend}
						disabled={!magic.canSend || typedText.trim() === "" || magic.actionPending}
						type="submit"
					>
						➤
					</button>
				</form>
			) : null}
			<KidStatusBanners
				buildActive={buildActive}
				magic={magic}
				onShowGame={onShowGame}
				settings={settings}
				voiceActive={effectivePhase !== "off" && effectivePhase !== "error"}
			/>
			{friendlyVoiceError === undefined ? null : (
				<div className={styles.error} role="alert">
					⚠️ {friendlyVoiceError}
				</div>
			)}
		</>
	);
}

function BuildProgressCard({
	startedAt,
	robotName,
	language,
	liveStage,
	onExpire,
}: {
	readonly startedAt: number;
	readonly robotName: string;
	readonly language: string;
	readonly liveStage?: BuilderStage;
	readonly onExpire: () => void;
}) {
	const { t } = useLabMessages(language);
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const id = window.setInterval(() => {
			const cur = Date.now();
			setNow(cur);
			if (liveStage === undefined && cur - startedAt > 240_000) onExpire();
		}, 1000);
		return () => window.clearInterval(id);
	}, [startedAt, liveStage, onExpire]);

	const milestones = [
		{ id: "plan", icon: "💡", title: t("kidBuildStepIdea"), label: `💡 ${t("kidBuildStepIdeaLabel")}` },
		{ id: "art", icon: "🎨", title: t("kidBuildStepArt"), label: `🎨 ${t("kidBuildStepArtLabel")}` },
		{ id: "code", icon: "⚙️", title: t("kidBuildStepCode"), label: `⚙️ ${t("kidBuildStepCodeLabel")}` },
		{ id: "test", icon: "🧪", title: t("kidBuildStepTest"), label: `🧪 ${t("kidBuildStepTestLabel")}` },
	] as const;

	const elapsedSec = Math.max(0, Math.floor((now - startedAt) / 1000));
	const timeStepIndex: BuilderStage = elapsedSec < 12 ? 0 : elapsedSec < 38 ? 1 : elapsedSec < 82 ? 2 : 3;
	const stepIndex: BuilderStage = liveStage !== undefined && liveStage > timeStepIndex ? liveStage : timeStepIndex;
	const stageFloorPct = stepIndex === 0 ? 14 : stepIndex === 1 ? 36 : stepIndex === 2 ? 64 : 86;
	const timePct = Math.round(12 + 84 * (1 - Math.exp(-elapsedSec / 65)));
	const percent = Math.min(96, Math.max(stageFloorPct, timePct));
	const m = Math.floor(elapsedSec / 60);
	const s = elapsedSec % 60;

	return (
		<section
			aria-label={t("kidBuildHeading", robotName)}
			className={styles.buildCard}
			data-build-progress=""
			data-build-stage={String(stepIndex)}
		>
			<div className={styles.buildCardHead}>
				<span className={styles.buildHeadTitle}>
					<span aria-hidden="true" className={styles.buildPulseDot} />
					{t("kidBuildHeading", robotName)}
				</span>
				<span className={styles.buildTimer}>
					⏱️ {`${m}:${s < 10 ? "0" : ""}${s}`} · {t("kidBuildEta")}
				</span>
			</div>
			<div className={styles.buildStepsRow}>
				{milestones.map((item, idx) => (
					<div
						className={styles.buildMilestone}
						data-status={idx < stepIndex ? "done" : idx === stepIndex ? "active" : "pending"}
						key={item.id}
					>
						<span className={styles.buildMilestoneIcon}>{idx < stepIndex ? "✓" : item.icon}</span>
						<span>{item.title}</span>
					</div>
				))}
			</div>
			<div
				aria-label={milestones[stepIndex]!.label}
				aria-valuemax={100}
				aria-valuemin={0}
				aria-valuenow={percent}
				className={styles.buildTrack}
				role="progressbar"
			>
				<div className={styles.buildFill} style={{ width: `${percent}%` }} />
			</div>
			<div className={styles.buildCardFoot}>
				<span aria-live="polite" className={styles.buildStep}>
					{milestones[stepIndex]!.label}
					<span aria-hidden="true" className={styles.buildCursor} />
				</span>
				<span className={styles.buildHint}>💡 {t("kidBuildHint")}</span>
			</div>
		</section>
	);
}

function faceState(phase: VoicePhase): AvatarState {
	switch (phase) {
		case "listening":
		case "talking":
			return "listening";
		case "hearing":
			return "hearing";
		case "thinking":
		case "preparing":
			return "thinking";
		case "working":
			return "tool";
		case "speaking":
			return "speaking";
		case "error":
			return "error";
		case "off":
		case "connecting":
			return "inactive";
	}
}

function useVoice(
	play: Play,
	lab: WorkspaceId,
	robot: RobotId,
	feed: Held<typeof AgentConversation> | undefined,
	settings: LabSettings,
	voiceProfile: VoiceProfile,
	playing: boolean,
	speechOutput: boolean,
	speechReady: boolean,
	ttsDictionary: readonly TtsPronunciationRule[],
	voiceActionsRef: { current: VoiceActionsHandle },
) {
	const [, changed] = useReducer((count: number) => count + 1, 0);
	const { overlap: run } = useAction(feed);
	const { overlap: room } = useAction(play);
	const now = useRef({ feed, settings, voiceProfile, run, room, ttsDictionary, speechOutput });
	useLayoutEffect(() => {
		now.current = { feed, settings, voiceProfile, run, room, ttsDictionary, speechOutput };
	});
	const instantCache = useMemo(() => new InstantVoiceCache(), []);
	useEffect(() => () => instantCache.dispose(), [instantCache]);

	const voiceEngine = settings.voice?.engine ?? "";
	const voiceName = settings.voice?.voice ?? "";
	const voiceSpeed = settings.voice?.speed ?? 1;

	useEffect(() => {
		if (!speechReady || !voiceProfile.instantReactions) return;
		instantCache.warm({
			workspace: lab,
			robot,
			ageBand: ageBandOf(settings.age),
			voice: voiceEngine || voiceName ? { engine: voiceEngine, voice: voiceName, speed: voiceSpeed } : null,
			language: settings.language,
		});
	}, [
		instantCache,
		speechReady,
		voiceProfile.instantReactions,
		lab,
		robot,
		settings.age,
		voiceEngine,
		voiceName,
		voiceSpeed,
		settings.language,
	]);

	const engine = useMemo(
		() =>
			new VoiceEngine(
				{ address: async () => (await unwrapAction(now.current.room, (ctx) => play.voiceUrl({}, ctx))).url },
				() => chatOf(now.current.feed, now.current.settings, now.current.run),
				() => {
					const s = now.current.settings;
					const vp = now.current.voiceProfile;
					const v = s.voice;
					return {
						engine: v?.engine ?? "",
						voice: v?.voice ?? "",
						speed: v?.speed ?? 1,
						language: s.language,
						spokenRobotName: s.spokenRobotName,
						ttsDictionary: now.current.ttsDictionary,
						responseSpeed: vp.responseSpeed,
						sttEngine: vp.sttEngine,
						ttsQuality: vp.ttsQuality,
						instantReactions: vp.instantReactions,
					};
				},
				changed,
				() => Boolean(now.current.feed?.can.send?.submit),
				instantCache,
			),
		[play, instantCache],
	);

	useLayoutEffect(() => {
		voiceActionsRef.current = {
			surprise: () => engine.playSurpriseReaction(),
			unlock: () => engine.unlockAudio(),
		};
	}, [engine, voiceActionsRef]);

	useEffect(() => {
		engine.setSpeechOutputEnabled(speechOutput);
		if (speechReady && speechOutput && engine.running) {
			engine.startSpeakerOnly();
		}
	}, [engine, speechOutput, speechReady]);

	useEffect(() => {
		engine.setPlaying(playing);
	}, [engine, playing]);

	useEffect(() => {
		engine.setPause(settings.listenPauseSec);
	}, [engine, settings.listenPauseSec]);

	useEffect(() => {
		engine.setAutoMuteAfterUtterance(true);
		if (speechReady) {
			if (now.current.speechOutput) engine.startSpeakerOnly();
			else engine.startTextOnly();
			const touched = () => {
				if (engine.audioBlocked) engine.unblock();
				else if (engine.speechOutputEnabled) engine.unlockAudio();
			};
			addEventListener("pointerdown", touched);
			return () => {
				removeEventListener("pointerdown", touched);
				engine.stop();
			};
		}
		engine.startTextOnly();
		return () => engine.stop();
	}, [engine, speechReady]);

	useEffect(() => {
		void feed;
		engine.rebind();
	}, [engine, feed]);
	const sttEngine = voiceProfile.sttEngine;
	const ttsQuality = voiceProfile.ttsQuality;
	const isProducer = Boolean(feed?.can.send?.submit);
	useEffect(() => {
		void voiceEngine;
		void voiceName;
		void voiceSpeed;
		void settings.language;
		void sttEngine;
		void ttsQuality;
		void isProducer;
		engine.voiceChanged();
	}, [engine, voiceEngine, voiceName, voiceSpeed, settings.language, sttEngine, ttsQuality, isProducer]);

	const listening = speechReady && engine.running && engine.micReady && !engine.muted && !engine.reading;

	return {
		engine,
		phase: engine.phase,
		listening,
		tap: () => {
			if (!speechReady || engine.starting) return;
			if (engine.reading) {
				engine.interrupt();
				engine.setMuted(true);
			} else if (!engine.running || !engine.micReady) {
				engine.unlockAudio();
				void engine.start().then(() => {
					if (engine.running && engine.micReady && !engine.muted) engine.unmuteWithChime();
				});
			} else if (engine.audioBlocked) {
				engine.unblock();
				engine.unmuteWithChime();
			} else if (engine.muted) {
				engine.unmuteWithChime();
			} else {
				engine.setMuted(true);
			}
		},
	};
}

function chatOf(
	feed: Held<typeof AgentConversation> | undefined,
	settings: LabSettings,
	run: Action["overlap"],
): VoiceChat | undefined {
	const view = feed?.can.read?.view;
	const send = feed?.can.send?.submit;
	const stop = feed?.can.stop?.abort;
	if (view === undefined || send === undefined) return undefined;
	return {
		view: view as VoiceChat["view"],
		chatMode: false,
		agentName: settings.robot,
		run,
		send: (text, requestId) => unwrapAction(run, (ctx) => send({ parts: [text], whenBusy: "steer", requestId }, ctx)),
		stop: async () => {
			if (stop !== undefined) await unwrapAction(run, (ctx) => stop(ctx));
			return { restored: [] };
		},
	};
}

async function unwrapAction<T>(run: Action["overlap"], call: (ctx: Context) => Promise<T>): Promise<T> {
	const result = await run(call);
	if (result.kind === "failed") {
		const transient = /unavailable|timeout|network|offline|gone|aborted|not_ready|superseded|released/i.test(
			result.error,
		);
		throw Object.assign(new Error(result.error), { nonTransient: !transient });
	}
	return result.value;
}
