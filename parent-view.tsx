// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Parent view: lab header + View as child button, chat beside Games & Robot tabs (desktop) or 3 tabs (mobile).

import { Button, Container, IconButton, Tabs } from "@earendil-works/elanor-react";
import {
	ArrowBackIcon,
	HostedView,
	RefreshIcon,
	SmartToyIcon,
	TitleRow,
	useAction,
} from "@earendil-works/pi-roam/v1/web";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { LANGUAGES } from "./client-utils.ts";
import type { GameId, RobotId } from "./contract.ts";
import { GameFrame } from "./game-frame.tsx";
import { GamesPanel } from "./games-panel.tsx";
import { LAB_STUDIO, type LabAt, type LabTab, tabRoute } from "./lab-route.ts";
import styles from "./parent-lab.module.css";
import type { Configure, RobotParentHeld } from "./robot-held.ts";
import { RobotPanel } from "./robot-panel.tsx";
import { useLabMessages } from "./use-lab-messages.ts";

export function ParentView({
	at,
	robot,
	held,
	configure,
}: {
	readonly at: LabAt;
	readonly robot: RobotId;
	readonly held: RobotParentHeld;
	readonly configure: Configure;
}) {
	const { lab, route } = at;
	const { settings, session, games, showing } = held.data;
	const { t } = useLabMessages(settings.language);
	const action = useAction(configure);
	const [narrow, setNarrow] = useState(() =>
		typeof window !== "undefined" ? window.matchMedia("(max-width: 899px)").matches : false,
	);
	const [restartSeq, setRestartSeq] = useState(0);
	const playerDialogRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		const mq = window.matchMedia("(max-width: 899px)");
		const onChange = () => setNarrow(mq.matches);
		setNarrow(mq.matches);
		mq.addEventListener("change", onChange);
		return () => mq.removeEventListener("change", onChange);
	}, []);

	const activeTab: LabTab = route.value.kind === "main" ? route.value.tab : "games";
	const sideTab: "games" | "robot" = activeTab === "robot" ? "robot" : "games";
	const playingGameId: GameId | null = route.value.kind === "game" ? route.value.game : null;
	const playingRow = playingGameId === null ? undefined : games.rows.find((g) => g.game === playingGameId);
	const languageLabel = LANGUAGES.find((l) => l.value === settings.language)?.label ?? settings.language;

	const closePlayer = useEffectEvent(() => route.replace(tabRoute("games")));

	useEffect(() => {
		if (playingGameId === null) return;
		const previousFocus = document.activeElement as HTMLElement | null;
		const dialog = playerDialogRef.current;
		dialog?.querySelector<HTMLElement>("button")?.focus();
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				closePlayer();
				return;
			}
			if (e.key === "Tab" && dialog) {
				const focusables = [
					...dialog.querySelectorAll<HTMLElement>(
						'button:not(:disabled), [href], [tabindex]:not([tabindex="-1"])',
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
			}
		};
		window.addEventListener("keydown", onKey);
		return () => {
			window.removeEventListener("keydown", onKey);
			previousFocus?.focus?.();
		};
	}, [playingGameId]);

	const chatNode =
		session === null ? (
			<div className={styles.line}>{t("noSession")}</div>
		) : (
			<HostedView
				onPiece={(piece, how) =>
					how === "push" ? route.go(tabRoute(activeTab), piece) : route.replace(tabRoute(activeTab), piece)
				}
				piece={route.inner}
				target={{ kind: "workspace", workspace: session }}
			/>
		);

	const gamesNode = (
		<GamesPanel
			configure={configure}
			games={games.rows}
			lab={lab}
			moreAfter={games.moreAfter}
			onLoadMore={() => void action.overlap((ctx) => configure.more(ctx))}
			onOpenStudio={() => route.go(LAB_STUDIO)}
			onPlay={(game) => {
				setRestartSeq(0);
				route.go({ kind: "game", game });
			}}
			robot={robot}
			session={session}
			settings={settings}
			showing={showing}
		/>
	);

	const robotNode = <RobotPanel child={settings.child} lab={lab} language={settings.language} robot={robot} />;

	return (
		<Container className={styles.parent} width="full">
			<TitleRow
				actions={
					<Button data-view-as-child="" hierarchy="secondary" onClick={() => route.go({ kind: "child" })}>
						{t("viewAsChild")}
					</Button>
				}
				mark={
					<span aria-hidden="true" className={styles.mark}>
						<SmartToyIcon />
					</span>
				}
				level={2}
				name={t("robotLine", settings.robot, settings.child, settings.age, languageLabel)}
			/>

			{narrow ? (
				<div className={styles.phoneTabs}>
					<Tabs.Root onValueChange={(value) => route.replace(tabRoute(value as LabTab))} value={activeTab}>
						<Tabs.List className={styles.tabsFill}>
							<Tabs.Tab value="chat">{t("chat")}</Tabs.Tab>
							<Tabs.Tab value="games">{t("games")}</Tabs.Tab>
							<Tabs.Tab value="robot">{t("robotTab")}</Tabs.Tab>
						</Tabs.List>
					</Tabs.Root>
					<div
						aria-label={activeTab === "chat" ? t("chat") : activeTab === "games" ? t("games") : t("robotTab")}
						className={styles.panel}
						role="tabpanel"
					>
						{activeTab === "chat" ? (
							<div className={styles.chat}>{chatNode}</div>
						) : activeTab === "games" ? (
							gamesNode
						) : (
							robotNode
						)}
					</div>
				</div>
			) : (
				<div className={styles.columns}>
					<div className={styles.chat}>{chatNode}</div>
					<div className={styles.side}>
						<Tabs.Root onValueChange={(value) => route.replace(tabRoute(value as LabTab))} value={sideTab}>
							<Tabs.List className={styles.tabsFill}>
								<Tabs.Tab value="games">{t("games")}</Tabs.Tab>
								<Tabs.Tab value="robot">{t("robotTab")}</Tabs.Tab>
							</Tabs.List>
						</Tabs.Root>
						<div
							aria-label={sideTab === "games" ? t("games") : t("robotTab")}
							className={styles.panel}
							role="tabpanel"
						>
							{sideTab === "games" ? gamesNode : robotNode}
						</div>
					</div>
				</div>
			)}

			{playingGameId === null ? null : (
				<div
					aria-label={playingRow?.title ?? t("games")}
					aria-modal="true"
					className={styles.parentPlayer}
					data-parent-player={playingGameId}
					ref={playerDialogRef}
					role="dialog"
				>
					<div className={styles.playerBar}>
						<IconButton
							aria-label={t("backToLab")}
							hierarchy="tertiary"
							onClick={() => route.replace(tabRoute("games"))}
						>
							<ArrowBackIcon />
						</IconButton>
						<span className={styles.playerTitle}>
							{playingRow ? `${playingRow.emoji} ${playingRow.title}` : playingGameId}
						</span>
						<IconButton
							aria-label={t("startAgain")}
							hierarchy="tertiary"
							onClick={() => setRestartSeq((n) => n + 1)}
						>
							<RefreshIcon />
						</IconButton>
					</div>
					<div className={styles.playerGame}>
						<GameFrame
							game={playingGameId}
							language={settings.language}
							onBack={() => route.replace(tabRoute("games"))}
							player={configure}
							revision={`${playingRow?.updatedAt ?? 0}-${restartSeq}`}
							showTechnicalError
							title={playingRow?.title ?? ""}
						/>
					</div>
				</div>
			)}
		</Container>
	);
}
