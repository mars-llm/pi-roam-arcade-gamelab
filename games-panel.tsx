// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Parent Games panel: live screen status, ParentInsightsBar, game cards grid, and ⋯ action sheet
// (Show on child's screen, Play here, 1-click privacy-vetted Offline HTML Export, Rename, Undo, Hide, Delete).

import { Button, Card, Chip, EmptyState, IconButton } from "@earendil-works/elanor-react";
import type { SessionId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import {
	ActionRow,
	ComputerIcon,
	ConfirmSheet,
	DeleteIcon,
	DownloadIcon,
	ErrorLine,
	MoreHorizIcon,
	RowList,
	SheetFrame,
	useAction,
	useSheet,
} from "@earendil-works/pi-roam/v1/web";
import { useState } from "react";
import { slugifyGameTitle } from "./audit.ts";
import { AutosaveRow } from "./autosave-row.tsx";
import { authHeaders } from "./client-utils.ts";
import { GAME_PATH, type GameId, type GameRow, type LabSettings, type RobotId } from "./contract.ts";
import { ParentInsightsBar } from "./parent-insights-bar.tsx";
import styles from "./parent-lab.module.css";
import type { Configure } from "./robot-held.ts";
import { useLabMessages } from "./use-lab-messages.ts";

export function GamesPanel({
	lab,
	robot,
	configure,
	settings,
	session,
	games,
	moreAfter = false,
	showing,
	onPlay,
	onLoadMore,
	onOpenStudio,
}: {
	readonly lab: WorkspaceId;
	readonly robot: RobotId;
	readonly configure: Configure;
	readonly settings: LabSettings;
	readonly session: SessionId | null;
	readonly games: readonly GameRow[];
	readonly moreAfter?: boolean;
	readonly showing: GameId | null;
	readonly onPlay: (game: GameId) => void;
	readonly onLoadMore?: () => void;
	readonly onOpenStudio?: () => void;
}) {
	const { t } = useLabMessages(settings.language);
	const action = useAction(configure);
	const sheet = useSheet();
	const [selected, setSelected] = useState<GameId | null>(null);
	const [confirmDelete, setConfirmDelete] = useState<GameRow | null>(null);
	const [exportBusy, setExportBusy] = useState(false);
	const [exportError, setExportError] = useState<string | undefined>();

	const shownRow = showing === null ? undefined : games.find((g) => g.game === showing);
	const activeGame = selected === null ? undefined : games.find((g) => g.game === selected);

	const exportForFriends = async (game: GameRow) => {
		if (exportBusy) return;
		setExportBusy(true);
		setExportError(undefined);
		try {
			const res = await fetch(`${GAME_PATH}/export/${lab}/${robot}/${game.game}`, {
				headers: authHeaders(),
			});
			if (res.status === 422) {
				const body = (await res.json().catch(() => ({}))) as { findings?: string[] };
				setExportError(t("exportBlocked", (body.findings ?? []).join("; ") || t("exportFailed")));
				return;
			}
			if (!res.ok) {
				setExportError(`${t("exportFailed")} (HTTP ${res.status})`);
				return;
			}
			const blob = await res.blob();
			const url = URL.createObjectURL(blob);
			const a = document.createElement("a");
			a.href = url;
			a.download = `${slugifyGameTitle(game.title)}.html`;
			document.body.appendChild(a);
			a.click();
			setTimeout(() => {
				URL.revokeObjectURL(url);
				a.remove();
			}, 1000);
		} catch {
			setExportError(t("exportFailed"));
		} finally {
			setExportBusy(false);
		}
	};

	return (
		<div className={styles.games} data-games-panel="">
			<ParentInsightsBar
				games={games}
				lab={lab}
				onOpenStudio={onOpenStudio}
				robot={robot}
				session={session}
				settings={settings}
			/>

			{action.error && !sheet.isOpen("game") ? <ErrorLine text={action.error} /> : null}

			{shownRow ? (
				<div className={styles.screen}>
					<span className={styles.screenTile}>{shownRow.emoji}</span>
					<div className={styles.screenText}>
						<span className={styles.screenLabel}>{t("onScreen", settings.child)}</span>
						<span className={styles.screenName}>{shownRow.title}</span>
					</div>
					<Button
						density="compact"
						hierarchy="secondary"
						onClick={() => void action.overlap((ctx) => configure.show({ game: null }, ctx))}
					>
						{t("showRobot")}
					</Button>
				</div>
			) : null}

			{games.length === 0 ? (
				<EmptyState.Root>
					<EmptyState.Body>
						<EmptyState.Copy>
							<EmptyState.Title level={3}>{t("gamesNone")}</EmptyState.Title>
							<EmptyState.Description>
								{t("gamesNoneText", settings.child, settings.robot)}
							</EmptyState.Description>
						</EmptyState.Copy>
					</EmptyState.Body>
				</EmptyState.Root>
			) : (
				<>
					<div className={styles.grid}>
						{games.map((game) => (
							<Card
								className={styles.card}
								data-game-card={game.game}
								data-hidden={game.hidden ? "" : undefined}
								key={game.game}
							>
								<a
									className={styles.cardLink}
									href={`#play-${game.game}`}
									onClick={(e) => {
										e.preventDefault();
										onPlay(game.game);
									}}
								>
									<span className={styles.tile}>{game.emoji}</span>
									<span className={styles.cardName}>{game.title}</span>
								</a>
								<div className={styles.cardFooter}>
									<span className={styles.cardMeta}>
										{showing === game.game ? (
											<Chip.Root density="compact" variant="soft">
												<Chip.Label>{t("chipOnScreen")}</Chip.Label>
											</Chip.Root>
										) : null}
										{game.hidden ? (
											<Chip.Root density="compact" variant="soft">
												<Chip.Label>{t("chipHidden")}</Chip.Label>
											</Chip.Root>
										) : null}
										{game.autoImprove ? (
											<Chip.Root density="compact" variant="soft">
												<Chip.Label aria-label={t("kidNightUpgradeOn")} title={t("kidNightUpgradeOn")}>
													🌙
												</Chip.Label>
											</Chip.Root>
										) : null}
									</span>
									<IconButton
										aria-label={t("moreFor", game.title)}
										className={styles.cardMore}
										data-game-more={game.game}
										density="compact"
										hierarchy="tertiary"
										onClick={() => {
											setSelected(game.game);
											setExportError(undefined);
											sheet.open("game");
										}}
									>
										<MoreHorizIcon />
									</IconButton>
								</div>
							</Card>
						))}
					</div>
					{moreAfter && onLoadMore ? (
						<div className={styles.loadMoreRow}>
							<Button
								data-games-load-more=""
								density="compact"
								disabled={action.pending}
								hierarchy="secondary"
								onClick={onLoadMore}
							>
								{t("kidLoadMore")}
							</Button>
						</div>
					) : null}
				</>
			)}

			{activeGame && sheet.isOpen("game") ? (
				<SheetFrame onClose={() => sheet.close()} title={`${activeGame.emoji} ${activeGame.title}`}>
					{activeGame.autoImprove || activeGame.lastRunNote ? (
						<div className={styles.parentInsights}>
							{activeGame.autoImprove ? <span>🌙 {t("kidNightUpgradeOn")}</span> : null}
							{activeGame.lastRunNote ? (
								<span>
									{activeGame.lastRunOutcome === "succeeded" ? "✨ " : "ℹ️ "}
									{activeGame.lastRunNote}
								</span>
							) : null}
						</div>
					) : null}
					<RowList>
						<ActionRow
							Icon={ComputerIcon}
							label={t("playHere")}
							onChoose={() => {
								sheet.close();
								onPlay(activeGame.game);
							}}
						/>
						<ActionRow
							Icon={ComputerIcon}
							label={t("showOnScreen", settings.child)}
							onChoose={() => {
								void action
									.overlap((ctx) => configure.show({ game: activeGame.game }, ctx))
									.then((res) => {
										if (res.kind === "done") sheet.close();
									});
							}}
						/>
						<ActionRow
							data={{ "data-game-export": activeGame.game }}
							disabled={exportBusy}
							Icon={DownloadIcon}
							label={exportBusy ? t("exporting") : t("exportForFriends")}
							onChoose={() => void exportForFriends(activeGame)}
						/>
						<AutosaveRow
							check={(text) => (text.trim() === "" ? t("requiredField") : undefined)}
							label={t("rename")}
							language={settings.language}
							of={configure}
							save={(title, ctx) => configure.renameGame({ game: activeGame.game, title }, ctx)}
							value={activeGame.title}
						/>
						{activeGame.undo ? (
							<ActionRow
								label={t("undo")}
								onChoose={() => {
									void action
										.overlap((ctx) => configure.undoGame({ game: activeGame.game }, ctx))
										.then((res) => {
											if (res.kind === "done") sheet.close();
										});
								}}
							/>
						) : null}
						<ActionRow
							label={activeGame.hidden ? t("kidShowGame") : t("hiddenFrom", settings.child)}
							onChoose={() => {
								void action
									.overlap((ctx) =>
										configure.hideGame({ game: activeGame.game, hidden: !activeGame.hidden }, ctx),
									)
									.then((res) => {
										if (res.kind === "done") sheet.close();
									});
							}}
						/>
						<ActionRow
							Icon={DeleteIcon}
							label={t("delete")}
							onChoose={() => {
								sheet.close();
								setConfirmDelete(activeGame);
							}}
						/>
					</RowList>
					{exportError ? <ErrorLine text={exportError} /> : null}
					{action.error ? <ErrorLine text={action.error} /> : null}
				</SheetFrame>
			) : null}

			{confirmDelete ? (
				<ConfirmSheet
					act={t("delete")}
					onClose={() => setConfirmDelete(null)}
					onConfirm={async (ctx) => {
						const target = confirmDelete;
						await configure.removeGame({ game: target.game }, ctx);
						setConfirmDelete(null);
					}}
					text={t("deleteText", settings.child)}
					title={t("deleteAsk", confirmDelete.title)}
				/>
			) : null}
		</div>
	);
}
