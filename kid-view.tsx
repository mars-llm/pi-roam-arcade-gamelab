// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Adaptive 3-zone KidView for Arcade GameLab (`arcade.gamelab`):
// TopBar (branding, quota, audio, settings popover) + VoiceHero (`kid-voice-hero.tsx`) +
// GamesShelf & Drawer (`kid-games-shelf.tsx`) + full-screen sandboxed GameFrame overlay.

import { Button } from "@earendil-works/elanor-react";
import { reportError, type SessionId, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AgentConversation } from "@earendil-works/pi-roam/v1/sessions";
import { NotAvailable, useAction, useHeld } from "@earendil-works/pi-roam/v1/web";
import { useMainConversation } from "@earendil-works/pi-roam/v1/web/sessions";
import {
	type KeyboardEvent as ReactKeyboardEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type { GameId, GameRow, RobotId, TtsPronunciationRule } from "./contract.ts";
import { GameFrame } from "./game-frame.tsx";
import { themeBadgeIcon } from "./kid-avatar.tsx";
import { useActiveBuilder } from "./kid-builder-activity.ts";
import { KidGamesDrawer, KidGamesShelf } from "./kid-games-shelf.tsx";
import {
	type KidPrefs,
	type KidToast,
	kidAppTitle,
	loadHidden,
	loadPrefs,
	useKidBranding,
	useUpdated,
	type VoiceActionsHandle,
} from "./kid-prefs.ts";
import { VoiceHero } from "./kid-voice-hero.tsx";
import styles from "./lab.module.css";
import type { Play, RobotHeld } from "./robot-held.ts";
import { friendlyKidError, KidQuotaBadge, useStudioForKid, useStudioKidState } from "./studio-bridge.tsx";
import { useLabMessages } from "./use-lab-messages.ts";

type KidProps = {
	readonly held: RobotHeld;
	readonly lab: WorkspaceId;
	readonly robot: RobotId;
	readonly play: Play;
	readonly onParent?: () => void;
};

const EMPTY_RULES: readonly TtsPronunciationRule[] = [];
const NO_READ = [] as const;

export function KidView(props: KidProps) {
	const session = props.held.data.session ?? null;
	return session === null ? (
		<KidScreen {...props} conversation={undefined} session={null} />
	) : (
		<KidOfSession {...props} session={session} />
	);
}

function KidOfSession(props: KidProps & { readonly session: SessionId }) {
	const main = useMainConversation(props.session);
	const { t } = useLabMessages(props.held.data.settings.language);
	const said =
		main.kind === "unavailable" ? (
			<NotAvailable />
		) : main.kind === "failed" ? (
			<div className={styles.error} role="alert">
				⚠️ {friendlyKidError(main.error, t) ?? t("kidErrGeneric")}
			</div>
		) : null;
	return <KidScreen {...props} conversation={main.kind === "ready" ? main.main : undefined} said={said} />;
}

function KidScreen({
	held,
	lab,
	robot,
	play,
	onParent,
	session,
	conversation,
	said,
}: KidProps & {
	readonly session: SessionId | null;
	readonly conversation: ConversationKey | undefined;
	readonly said?: ReactNode;
}) {
	const { settings, voiceProfile, games, showing: serverShowing, speechReady } = held.data;
	const { t } = useLabMessages(settings.language);
	const participate = held.can.participate;
	const [localShowing, setLocalShowing] = useState<GameId | null>(null);
	const rawShowing = participate ? (serverShowing ?? null) : localShowing;
	const shownRow = rawShowing === null ? undefined : games.rows.find((row) => row.game === rawShowing);
	const seenGameIdsRef = useRef<Set<GameId>>(new Set());
	for (const row of games.rows) seenGameIdsRef.current.add(row.game);
	const vanishedShowing =
		rawShowing !== null &&
		(shownRow?.hidden === true ||
			(shownRow === undefined && (!games.moreAfter || seenGameIdsRef.current.has(rawShowing))));
	const showing = vanishedShowing ? null : rawShowing;
	const shown = showing === null ? undefined : shownRow;
	const updated = useUpdated(showing, shown?.updatedAt);
	const { overlap } = useAction(play);
	const { overlap: participateOverlap } = useAction(participate);

	const [drawerOpen, setDrawerOpen] = useState(false);
	const [settingsOpen, setSettingsOpen] = useState(false);
	const [showHidden, setShowHidden] = useState(false);
	const [restartSeq, setRestartSeq] = useState(0);
	const [restartCooling, setRestartCooling] = useState(false);
	const [surpriseSeq, setSurpriseSeq] = useState(0);
	const [surpriseDismissSeq, setSurpriseDismissSeq] = useState(0);
	const [offline, setOffline] = useState(() => (typeof navigator !== "undefined" ? !navigator.onLine : false));
	const [toast, setToast] = useState<KidToast | null>(null);
	const toastTimerRef = useRef<number | undefined>(undefined);
	const restartTimerRef = useRef<number | undefined>(undefined);

	const showToast = useCallback((next: KidToast | string) => {
		window.clearTimeout(toastTimerRef.current);
		const item: KidToast = typeof next === "string" ? { text: next } : next;
		setToast(item);
		toastTimerRef.current = window.setTimeout(() => setToast(null), item.onUndo ? 5500 : 4000);
	}, []);

	useEffect(() => {
		return () => {
			window.clearTimeout(toastTimerRef.current);
			window.clearTimeout(restartTimerRef.current);
		};
	}, []);

	const prefsKey = `arcade-kid-prefs-${robot}`;
	const [kidPrefs, setKidPrefs] = useState<KidPrefs>(() => loadPrefs(prefsKey));
	const kidPrefsRef = useRef(kidPrefs);
	kidPrefsRef.current = kidPrefs;
	useEffect(() => {
		const loaded = loadPrefs(prefsKey);
		kidPrefsRef.current = loaded;
		setKidPrefs(loaded);
	}, [prefsKey]);
	const updateKidPrefs = useCallback(
		(patch: Partial<KidPrefs>) => {
			const next = { ...kidPrefsRef.current, ...patch };
			kidPrefsRef.current = next;
			setKidPrefs(next);
			try {
				localStorage.setItem(prefsKey, JSON.stringify(next));
			} catch {}
		},
		[prefsKey],
	);

	const hiddenKey = `arcade-kid-hidden-${robot}`;
	const [hiddenIds, setHiddenIds] = useState<readonly string[]>(() => loadHidden(hiddenKey));
	const hiddenIdsRef = useRef(hiddenIds);
	hiddenIdsRef.current = hiddenIds;
	useEffect(() => {
		const loaded = loadHidden(hiddenKey);
		hiddenIdsRef.current = loaded;
		setHiddenIds(loaded);
	}, [hiddenKey]);
	const setHiddenList = useCallback(
		(updater: (prev: readonly string[]) => readonly string[]) => {
			const next = updater(hiddenIdsRef.current);
			hiddenIdsRef.current = next;
			setHiddenIds(next);
			try {
				localStorage.setItem(hiddenKey, JSON.stringify(next));
			} catch {}
		},
		[hiddenKey],
	);

	const toggleHidden = useCallback(
		(game: GameRow) => {
			const wasHidden = hiddenIds.includes(game.game);
			setHiddenList((prev) => (wasHidden ? prev.filter((id) => id !== game.game) : [...prev, game.game]));
			if (!wasHidden) {
				showToast({
					text: t("kidHidToast", game.title),
					undoLabel: `↩️ ${t("kidUndo")}`,
					onUndo: () => {
						setHiddenList((prev) => prev.filter((id) => id !== game.game));
						setToast(null);
					},
				});
			}
		},
		[hiddenIds, setHiddenList, showToast, t],
	);

	const unhideAll = useCallback(() => {
		setHiddenList(() => []);
		showToast(`👁️ ${t("kidUnhidAllToast")}`);
	}, [setHiddenList, showToast, t]);

	const hiddenSet = useMemo(() => new Set(hiddenIds), [hiddenIds]);
	const nonParentHidden = useMemo(() => games.rows.filter((g) => !g.hidden), [games.rows]);
	const visibleGames = useMemo(
		() => nonParentHidden.filter((g) => !hiddenSet.has(g.game)),
		[nonParentHidden, hiddenSet],
	);
	const drawerGames = showHidden ? nonParentHidden : visibleGames;
	const hiddenCount = nonParentHidden.length - visibleGames.length;

	const studio = useStudioForKid(lab);
	useKidBranding(play, settings.child, settings.language);

	const settingsRef = useRef<HTMLDivElement | null>(null);
	const settingsTriggerRef = useRef<HTMLButtonElement | null>(null);
	const settingsCloseRef = useRef<HTMLButtonElement | null>(null);
	const drawerCloseRef = useRef<HTMLButtonElement | null>(null);
	const drawerOpenerRef = useRef<HTMLElement | null>(null);
	const playerDialogRef = useRef<HTMLDivElement | null>(null);
	const playerOpenerRef = useRef<HTMLElement | null>(null);
	const voiceActionsRef = useRef<VoiceActionsHandle>({ surprise: () => {}, unlock: () => {} });
	const guardSeqRef = useRef(0);
	const activeGuardRef = useRef<number | null>(null);
	const pendingSelfBackRef = useRef(0);

	const openDrawer = useCallback((explicitOpener?: HTMLElement | null) => {
		drawerOpenerRef.current =
			explicitOpener !== undefined
				? explicitOpener
				: document.activeElement instanceof HTMLElement
					? document.activeElement
					: null;
		setDrawerOpen(true);
	}, []);

	const closeDrawer = useCallback(() => {
		setDrawerOpen(false);
		const opener = drawerOpenerRef.current;
		drawerOpenerRef.current = null;
		if (opener?.isConnected) opener.focus();
	}, []);

	const show = useCallback(
		(game: GameId | null) => {
			if (game !== null) {
				playerOpenerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
			} else {
				setDrawerOpen(false);
				setSettingsOpen(false);
			}
			if (!participate) {
				setLocalShowing(game);
				return;
			}
			void participateOverlap((ctx) => participate.show({ game }, ctx)).then((res) => {
				if (res.kind === "failed") {
					reportError("arcade.gamelab: show", res.error);
					showToast(friendlyKidError(res.error, t) ?? t("kidErrGeneric"));
					if (game === null && activeGuardRef.current === null) {
						try {
							const seq = ++guardSeqRef.current;
							window.history.pushState({ arcadeGuard: seq }, "", window.location.href);
							activeGuardRef.current = seq;
						} catch {}
					}
				}
			});
		},
		[participate, participateOverlap, showToast, t],
	);

	// If a parent hides or deletes the actively played game while showing still points to it, clear cleanly.
	useEffect(() => {
		if (!vanishedShowing) return;
		if (participate) {
			void participateOverlap((ctx) => participate.show({ game: null }, ctx));
		} else {
			setLocalShowing(null);
		}
	}, [vanishedShowing, participate, participateOverlap]);

	// Restore focus to the game launcher when closing the full-screen player dialog.
	const prevShowingRef = useRef<GameId | null>(showing);
	useEffect(() => {
		const prev = prevShowingRef.current;
		prevShowingRef.current = showing;
		if (showing !== null) {
			setDrawerOpen(false);
			setSettingsOpen(false);
			playerDialogRef.current?.querySelector<HTMLElement>("button")?.focus();
		} else if (prev !== null) {
			const opener = playerOpenerRef.current;
			playerOpenerRef.current = null;
			const drawerOpener = drawerOpenerRef.current;
			drawerOpenerRef.current = null;
			const target = opener?.isConnected
				? opener
				: drawerOpener?.isConnected
					? drawerOpener
					: document.querySelector<HTMLElement>("[data-shelf-manage]");
			target?.focus?.();
		}
		setRestartSeq(0);
	}, [showing]);

	const triggerRestart = useCallback(() => {
		if (restartCooling) return;
		setRestartCooling(true);
		setRestartSeq((n) => n + 1);
		window.clearTimeout(restartTimerRef.current);
		restartTimerRef.current = window.setTimeout(() => setRestartCooling(false), 800);
	}, [restartCooling]);

	const mainRef = useMemo(
		() => (session === null || conversation === undefined ? undefined : { session, conversation }),
		[session, conversation],
	);
	const convHold = useHeld(AgentConversation, mainRef, NO_READ);
	const conv = convHold.kind === "ready" ? convHold.held : undefined;
	const builderActivity = useActiveBuilder(session, conversation);

	const latestGameAt = useMemo(
		() => games.rows.reduce((max, g) => (g.updatedAt > max ? g.updatedAt : max), 0),
		[games.rows],
	);

	const magic = useStudioKidState({
		studio,
		lab,
		robot,
		settings,
		latestGameAt,
		session,
		conv,
		onSurpriseClick: () => voiceActionsRef.current.surprise(),
		onSurpriseStarted: () => setSurpriseSeq((n) => n + 1),
		onSurpriseDismissed: () => setSurpriseDismissSeq((n) => n + 1),
		onNotice: showToast,
	});

	useEffect(() => {
		const onOff = () => setOffline(true);
		const onOn = () => setOffline(false);
		window.addEventListener("offline", onOff);
		window.addEventListener("online", onOn);
		return () => {
			window.removeEventListener("offline", onOff);
			window.removeEventListener("online", onOn);
		};
	}, []);

	// Track per-robot boot check so switching labs cleanly resets stale playing state once per session.
	const bootKey = `arcade-booted-${robot}`;
	const bootCheckedRobot = useRef<RobotId | null>(null);
	useEffect(() => {
		if (bootCheckedRobot.current === robot || onParent !== undefined) return;
		bootCheckedRobot.current = robot;
		try {
			if (!sessionStorage.getItem(bootKey)) {
				sessionStorage.setItem(bootKey, "1");
				if (showing !== null) show(null);
			}
		} catch {}
	}, [bootKey, robot, onParent, showing, show]);

	const hasOverlay = showing !== null || drawerOpen || settingsOpen;
	useEffect(() => {
		if (hasOverlay && activeGuardRef.current === null) {
			try {
				const seq = ++guardSeqRef.current;
				window.history.pushState({ arcadeGuard: seq }, "", window.location.href);
				activeGuardRef.current = seq;
			} catch {}
		} else if (!hasOverlay && activeGuardRef.current !== null) {
			const closingSeq = activeGuardRef.current;
			activeGuardRef.current = null;
			const state = window.history.state as { arcadeGuard?: number } | null;
			if (state?.arcadeGuard === closingSeq) {
				pendingSelfBackRef.current += 1;
				try {
					window.history.back();
				} catch {
					pendingSelfBackRef.current = Math.max(0, pendingSelfBackRef.current - 1);
				}
			}
		}
	}, [hasOverlay]);

	// Clean up any pushed history guard on unmount (e.g. parent switching back out of child preview).
	useEffect(() => {
		return () => {
			const active = activeGuardRef.current;
			if (active === null) return;
			activeGuardRef.current = null;
			const state = window.history.state as { arcadeGuard?: number } | null;
			if (state?.arcadeGuard === active) {
				try {
					window.history.replaceState(null, "", window.location.href);
				} catch {}
			}
		};
	}, []);

	useEffect(() => {
		const onPopState = () => {
			if (pendingSelfBackRef.current > 0) {
				pendingSelfBackRef.current -= 1;
				return;
			}
			const active = activeGuardRef.current;
			const state = window.history.state as { arcadeGuard?: number } | null;
			if (active === null || state?.arcadeGuard === active) return;
			if (typeof state?.arcadeGuard === "number" && state.arcadeGuard < active) {
				activeGuardRef.current = state.arcadeGuard;
				return;
			}
			activeGuardRef.current = null;
			if (settingsOpen) {
				setSettingsOpen(false);
				settingsTriggerRef.current?.focus();
			} else if (drawerOpen) closeDrawer();
			else if (showing !== null) show(null);
		};
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				if (settingsOpen) {
					setSettingsOpen(false);
					settingsTriggerRef.current?.focus();
				} else if (drawerOpen) closeDrawer();
				else if (showing !== null) show(null);
			}
		};
		window.addEventListener("popstate", onPopState);
		window.addEventListener("keydown", onKeyDown);
		return () => {
			window.removeEventListener("popstate", onPopState);
			window.removeEventListener("keydown", onKeyDown);
		};
	}, [drawerOpen, closeDrawer, settingsOpen, showing, show]);

	const handleParentReturn = useCallback(() => {
		if (!onParent) return;
		const active = activeGuardRef.current;
		if (active !== null) {
			activeGuardRef.current = null;
			const state = window.history.state as { arcadeGuard?: number } | null;
			if (state?.arcadeGuard === active) {
				try {
					window.history.replaceState(null, "", window.location.href);
				} catch {}
			}
		}
		onParent();
	}, [onParent]);

	const handleSettingsKeyDown = useCallback((e: ReactKeyboardEvent<HTMLDivElement>) => {
		if (e.key !== "Tab") return;
		const focusables = [
			...e.currentTarget.querySelectorAll<HTMLElement>(
				'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
			),
		];
		if (focusables.length === 0) return;
		const first = focusables[0]!;
		const last = focusables[focusables.length - 1]!;
		if (e.shiftKey && document.activeElement === first) {
			e.preventDefault();
			last.focus();
		} else if (!e.shiftKey && document.activeElement === last) {
			e.preventDefault();
			first.focus();
		}
	}, []);

	useEffect(() => {
		if (!settingsOpen) return;
		settingsCloseRef.current?.focus();
		const onPointerDown = (e: PointerEvent) => {
			if (settingsRef.current && !settingsRef.current.contains(e.target as Node)) setSettingsOpen(false);
		};
		window.addEventListener("pointerdown", onPointerDown);
		return () => window.removeEventListener("pointerdown", onPointerDown);
	}, [settingsOpen]);

	useEffect(() => {
		if (drawerOpen) drawerCloseRef.current?.focus();
	}, [drawerOpen]);

	const effectiveSpeechOutput = speechReady && kidPrefs.speechOutput;
	const showTyping = !speechReady || kidPrefs.typingMode || !kidPrefs.speechOutput;

	const toggleSpeechOutput = useCallback(() => {
		if (!speechReady) return;
		const nextEnabled = !kidPrefs.speechOutput;
		if (nextEnabled) voiceActionsRef.current.unlock();
		updateKidPrefs({ speechOutput: nextEnabled });
	}, [speechReady, kidPrefs.speechOutput, updateKidPrefs]);

	const handleReload = useCallback(() => {
		try {
			sessionStorage.removeItem(bootKey);
		} catch {}
		window.location.reload();
	}, [bootKey]);

	const handleImproveToggled = useCallback(
		(title: string, nowEnabled: boolean) => {
			const label = magic.younger ? t("kidNightExtra") : t("kidNightUpgrade");
			showToast(nowEnabled ? `🌙 ${t("kidNightToastOn", title)}` : `🌙 ${t("kidNightToastOff", label, title)}`);
		},
		[magic.younger, showToast, t],
	);

	const ttsDictionary = studio?.data.settings.ttsDictionary ?? EMPTY_RULES;

	return (
		<div
			className={styles.kid}
			data-kid=""
			data-playing={showing !== null ? "true" : "false"}
			data-theme={settings.theme}
		>
			<header className={styles.topBar}>
				<button
					className={styles.labBadge}
					onClick={() => {
						setDrawerOpen(false);
						setSettingsOpen(false);
						if (showing !== null) show(null);
					}}
					type="button"
				>
					<span aria-hidden="true" className={styles.labBadgeIcon}>
						{themeBadgeIcon(settings.theme)}
					</span>
					<div className={styles.labBadgeText}>
						<strong>{kidAppTitle(settings)}</strong>
						<span>{settings.robot}</span>
					</div>
				</button>
				<div className={styles.topActions}>
					<KidQuotaBadge magic={magic} onExplain={showToast} />
					{speechReady ? (
						<button
							aria-label={magic.younger ? t("kidSpeechYoung", settings.robot) : t("kidSpeechOlder")}
							aria-pressed={effectiveSpeechOutput}
							className={`${styles.topPillBtn} ${effectiveSpeechOutput ? styles.topPillSoundOn : styles.topPillMuted}`}
							data-enabled={effectiveSpeechOutput ? "true" : "false"}
							data-kid-audio-toggle=""
							onClick={toggleSpeechOutput}
							type="button"
						>
							{effectiveSpeechOutput ? (
								<svg aria-hidden="true" className={styles.topPillSvg} viewBox="0 0 24 24">
									<rect height="6" rx="1.5" width="3.5" x="2.5" y="9" fill="currentColor" />
									<polygon points="6,9 11.5,4.5 11.5,19.5 6,15" fill="currentColor" />
									<path
										d="M15 9.2a4.4 4.4 0 0 1 0 5.6M18 6.4a8.2 8.2 0 0 1 0 11.2"
										fill="none"
										stroke="currentColor"
										strokeLinecap="round"
										strokeWidth="2.1"
									/>
								</svg>
							) : (
								<svg aria-hidden="true" className={styles.topPillSvg} viewBox="0 0 24 24">
									<rect height="6" rx="1.5" width="3.5" x="2.5" y="9" fill="currentColor" opacity="0.7" />
									<polygon points="6,9 11.5,4.5 11.5,19.5 6,15" fill="currentColor" opacity="0.7" />
									<path
										d="M15.5 9.5l5 5M20.5 9.5l-5 5"
										fill="none"
										stroke="currentColor"
										strokeLinecap="round"
										strokeWidth="2.3"
									/>
								</svg>
							)}
						</button>
					) : null}
					<div className={styles.settingsAnchor} ref={settingsRef}>
						<button
							aria-expanded={settingsOpen}
							aria-haspopup="dialog"
							aria-label={t("kidSettingsTitle")}
							className={`${styles.topPillBtn} ${settingsOpen ? styles.topPillActive : ""}`}
							data-kid-settings-toggle=""
							onClick={() => setSettingsOpen((v) => !v)}
							ref={settingsTriggerRef}
							type="button"
						>
							<svg aria-hidden="true" className={styles.topPillSvg} viewBox="0 0 24 24">
								<circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" strokeWidth="2.2" />
								<circle
									cx="12"
									cy="12"
									r="7"
									fill="none"
									stroke="currentColor"
									strokeDasharray="3.2 2.3"
									strokeWidth="3.2"
								/>
							</svg>
						</button>
						{settingsOpen ? (
							<div
								aria-label={t("kidSettingsTitle")}
								aria-modal="true"
								className={styles.kidSettingsPanel}
								data-kid-settings-panel="open"
								onKeyDown={handleSettingsKeyDown}
								role="dialog"
							>
								<div className={styles.kidSettingsHead}>
									<span className={styles.kidSettingsTitle}>{t("kidSettingsTitle")}</span>
									<button
										aria-label={t("kidSettingsClose")}
										className={styles.kidSettingsClose}
										onClick={() => {
											setSettingsOpen(false);
											settingsTriggerRef.current?.focus();
										}}
										ref={settingsCloseRef}
										type="button"
									>
										✕
									</button>
								</div>
								<button
									aria-pressed={effectiveSpeechOutput}
									className={styles.kidSettingRow}
									data-enabled={effectiveSpeechOutput ? "true" : "false"}
									data-kid-setting-speech=""
									disabled={!speechReady}
									onClick={toggleSpeechOutput}
									type="button"
								>
									<span className={styles.kidSettingText}>
										<strong>
											{effectiveSpeechOutput ? "🔊" : "🔇"}{" "}
											{magic.younger ? t("kidSpeechYoung", settings.robot) : t("kidSpeechOlder")}
										</strong>
										<span>
											{!speechReady
												? t("kidVoiceUnconfiguredDesc")
												: effectiveSpeechOutput
													? t("kidSpeechOnDesc", settings.robot)
													: t("kidSpeechOffDesc")}
										</span>
									</span>
									<span className={`${styles.kidSwitch} ${effectiveSpeechOutput ? styles.kidSwitchOn : ""}`}>
										{effectiveSpeechOutput ? t("kidOn") : t("kidOff")}
									</span>
								</button>
								<button
									aria-pressed={showTyping}
									className={styles.kidSettingRow}
									data-enabled={showTyping ? "true" : "false"}
									data-kid-setting-typing=""
									disabled={!effectiveSpeechOutput}
									onClick={() => updateKidPrefs({ typingMode: !kidPrefs.typingMode })}
									type="button"
								>
									<span className={styles.kidSettingText}>
										<strong>⌨️ {magic.younger ? t("kidTypingYoung") : t("kidTypingOlder")}</strong>
										<span>
											{!speechReady
												? t("kidVoiceUnconfiguredDesc")
												: !effectiveSpeechOutput
													? t("kidTypingAutoDesc")
													: t("kidTypingExtraDesc")}
										</span>
									</span>
									<span className={`${styles.kidSwitch} ${showTyping ? styles.kidSwitchOn : ""}`}>
										{showTyping ? t("kidOn") : t("kidOff")}
									</span>
								</button>
								<div className={styles.kidSettingsDivider} />
								<div className={styles.kidSettingsFooter}>
									<button
										className={styles.kidSettingsAction}
										onClick={() => {
											setSettingsOpen(false);
											openDrawer(settingsTriggerRef.current);
										}}
										type="button"
									>
										🎮 {magic.younger ? t("kidAllGames") : t("kidManageGames")}
									</button>
									<button
										className={styles.kidSettingsAction}
										data-reload-app=""
										onClick={handleReload}
										type="button"
									>
										🔄 {t("kidReload")}
									</button>
								</div>
							</div>
						) : null}
					</div>
					{onParent === undefined ? null : (
						<Button
							className={styles.parentBackBtn}
							data-parent-back=""
							hierarchy="secondary"
							onClick={handleParentReturn}
						>
							<span className={styles.parentBackFull}>{t("viewAsParent")}</span>
							<span className={styles.parentBackShort}>{t("parentShort")}</span>
						</Button>
					)}
				</div>
			</header>

			{offline ? (
				<output className={styles.offlineBanner}>
					<span>📡 {t("kidReconnecting")}</span>
					<button onClick={handleReload} type="button">
						{t("kidReload")}
					</button>
				</output>
			) : null}

			{toast !== null ? (
				<output className={styles.kidToast} data-kid-toast="">
					<span>{toast.text}</span>
					{toast.onUndo ? (
						<button className={styles.kidToastUndo} onClick={toast.onUndo} type="button">
							{toast.undoLabel ?? t("kidUndo")}
						</button>
					) : null}
				</output>
			) : null}

			{said}

			<main className={styles.heroStage}>
				<VoiceHero
					builderActivity={builderActivity}
					conv={conv}
					lab={lab}
					latestGameAt={latestGameAt}
					magic={magic}
					onShowGame={show}
					play={play}
					robot={robot}
					settings={settings}
					showing={showing}
					showTyping={showTyping}
					speechOutput={effectiveSpeechOutput}
					speechReady={speechReady}
					surpriseDismissSeq={surpriseDismissSeq}
					surpriseSeq={surpriseSeq}
					ttsDictionary={ttsDictionary}
					voiceActionsRef={voiceActionsRef}
					voiceProfile={voiceProfile}
				/>
			</main>

			<KidGamesShelf
				drawerOpen={drawerOpen}
				hiddenCount={hiddenCount}
				onShowGame={show}
				onToggleDrawer={() => (drawerOpen ? closeDrawer() : openDrawer())}
				onUnhideAll={unhideAll}
				settings={settings}
				visibleGames={visibleGames}
				younger={magic.younger}
			/>

			{drawerOpen ? (
				<KidGamesDrawer
					closeRef={drawerCloseRef}
					drawerGames={drawerGames}
					hiddenCount={hiddenCount}
					hiddenSet={hiddenSet}
					moreAfter={games.moreAfter}
					onClose={closeDrawer}
					onImproveError={showToast}
					onImproveToggled={handleImproveToggled}
					onLoadMore={() => void overlap((ctx) => play.more(ctx))}
					onShowGame={show}
					onShowHiddenChange={setShowHidden}
					onToggleHidden={toggleHidden}
					onUnhideAll={unhideAll}
					robot={robot}
					savedIdeas={magic.savedIdeas}
					settings={settings}
					showHidden={showHidden}
					studio={studio}
					younger={magic.younger}
				/>
			) : null}

			{showing === null ? null : (
				<div
					aria-label={shown?.title || t("games")}
					aria-modal="true"
					className={styles.player}
					data-player={showing}
					ref={playerDialogRef}
					role="dialog"
				>
					<div className={styles.gameNavBar} data-game-nav="">
						<button
							aria-label={t("kidBack")}
							className={styles.gameBackPill}
							data-close-game=""
							data-updated={updated ? "" : undefined}
							onClick={() => show(null)}
							type="button"
						>
							<span aria-hidden="true" className={styles.gameBackArrow}>
								←
							</span>
							<span>{settings.robot}</span>
						</button>
						<button
							aria-label={t("kidRestartGame")}
							className={styles.gameRestartBtn}
							data-restart-game=""
							disabled={restartCooling}
							onClick={triggerRestart}
							type="button"
						>
							🔄
						</button>
					</div>
					<GameFrame
						game={showing}
						language={settings.language}
						onBack={() => show(null)}
						player={participate ?? play}
						revision={`${shown?.updatedAt ?? 0}-${restartSeq}`}
						title={shown?.title ?? ""}
					/>
				</div>
			)}
		</div>
	);
}
