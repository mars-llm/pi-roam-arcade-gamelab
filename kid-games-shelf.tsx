// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Slim bottom quick-play dock (3-4 recent games + library trigger) and full games drawer for KidView.
// Keeps the robot center-stage with zero clutter while all games, Night Extra toggles, hide controls,
// and saved ideas live cleanly inside the slide-over library drawer.

import { memo, type RefObject } from "react";
import type { GameId, GameRow, IdeaRow, LabSettings, RobotId } from "./contract.ts";
import styles from "./lab.module.css";
import type { StudioKidHeld } from "./robot-held.ts";
import { KidNightUpgradeButton } from "./studio-bridge.tsx";
import { useLabMessages } from "./use-lab-messages.ts";

export function KidGamesShelf({
	visibleGames,
	hiddenCount,
	younger,
	drawerOpen,
	settings,
	onToggleDrawer,
	onShowGame,
	onUnhideAll,
}: {
	readonly visibleGames: readonly GameRow[];
	readonly hiddenCount: number;
	readonly younger: boolean;
	readonly drawerOpen: boolean;
	readonly settings: LabSettings;
	readonly onToggleDrawer: () => void;
	readonly onShowGame: (game: GameId) => void;
	readonly onUnhideAll: () => void;
}) {
	const { t } = useLabMessages(settings.language);
	const quickLimit = younger ? 3 : 4;
	const quickGames = visibleGames.slice(0, quickLimit);

	return (
		<section aria-label={t("kidYourGames")} className={styles.shelfDock}>
			<div className={styles.shelf} data-shelf="">
				{visibleGames.length === 0 ? (
					<div className={styles.shelfEmpty}>
						{hiddenCount > 0 ? (
							<button className={styles.shelfUnhideBtn} onClick={onUnhideAll} type="button">
								👁️ {t("kidShowHiddenBtn", hiddenCount)}
							</button>
						) : (
							t("kidShelfEmpty")
						)}
					</div>
				) : (
					<>
						{quickGames.map((game) => (
							<QuickGamePill game={game} key={game.game} onShow={onShowGame} />
						))}
						<button
							aria-expanded={drawerOpen}
							className={styles.shelfAllBtn}
							data-shelf-manage=""
							onClick={onToggleDrawer}
							type="button"
						>
							<span aria-hidden="true">🎮</span>
							<span>{t("kidYourGames")}</span>
							<em className={styles.shelfAllCount}>{visibleGames.length}</em>
						</button>
					</>
				)}
			</div>
		</section>
	);
}

export function KidGamesDrawer({
	drawerGames,
	hiddenSet,
	hiddenCount,
	moreAfter,
	showHidden,
	savedIdeas,
	younger,
	robot,
	settings,
	studio,
	closeRef,
	onClose,
	onLoadMore,
	onShowGame,
	onToggleHidden,
	onUnhideAll,
	onShowHiddenChange,
	onImproveToggled,
	onImproveError,
}: {
	readonly drawerGames: readonly GameRow[];
	readonly hiddenSet: ReadonlySet<string>;
	readonly hiddenCount: number;
	readonly moreAfter: boolean;
	readonly showHidden: boolean;
	readonly savedIdeas: readonly IdeaRow[];
	readonly younger: boolean;
	readonly robot: RobotId;
	readonly settings: LabSettings;
	readonly studio: StudioKidHeld | undefined;
	readonly closeRef: RefObject<HTMLButtonElement | null>;
	readonly onClose: () => void;
	readonly onLoadMore: () => void;
	readonly onShowGame: (game: GameId) => void;
	readonly onToggleHidden: (game: GameRow) => void;
	readonly onUnhideAll: () => void;
	readonly onShowHiddenChange: (checked: boolean) => void;
	readonly onImproveToggled: (title: string, nowEnabled: boolean) => void;
	readonly onImproveError: (msg: string) => void;
}) {
	const { t } = useLabMessages(settings.language);
	const handleDrawerKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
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
	};
	return (
		<>
			<div aria-hidden="true" className={styles.drawerBackdrop} onClick={onClose} />
			<aside
				aria-label={t("kidMyGames")}
				aria-modal="true"
				className={styles.drawer}
				data-games-drawer="open"
				onKeyDown={handleDrawerKeyDown}
				role="dialog"
			>
				<div className={styles.drawerHeader}>
					<strong>🎮 {t("kidMyGames")}</strong>
					<button
						aria-label={t("kidClose")}
						className={styles.drawerClose}
						onClick={onClose}
						ref={closeRef}
						type="button"
					>
						✕
					</button>
				</div>
				<div className={styles.drawerList}>
					{drawerGames.length === 0 ? (
						<div className={styles.drawerEmpty}>
							{hiddenCount > 0 ? (
								<button className={styles.shelfUnhideBtn} onClick={onUnhideAll} type="button">
									👁️ {t("kidShowHiddenBtn", hiddenCount)}
								</button>
							) : (
								t("gamesNone")
							)}
						</div>
					) : (
						drawerGames.map((game) => {
							const isHidden = hiddenSet.has(game.game);
							return (
								<div className={styles.drawerItem} data-hidden={isHidden ? "true" : "false"} key={game.game}>
									<button className={styles.drawerPlay} onClick={() => onShowGame(game.game)} type="button">
										<span className={styles.drawerEmoji}>{game.emoji}</span>
										<span className={styles.drawerTitle}>{game.title}</span>
									</button>
									<div className={styles.drawerItemActions}>
										<KidNightUpgradeButton
											game={game}
											onError={onImproveError}
											onToggled={onImproveToggled}
											robot={robot}
											settings={settings}
											studio={studio}
											variant="drawer"
										/>
										<button
											aria-label={`${isHidden ? t("kidShowGame") : t("kidHideGame")}: ${game.title}`}
											className={styles.drawerHide}
											onClick={() => onToggleHidden(game)}
											type="button"
										>
											{isHidden ? "👁️" : younger ? "🙈" : "👁️‍🗨️"}
										</button>
									</div>
								</div>
							);
						})
					)}
					{moreAfter ? (
						<button className={styles.shelfMoreBtn} onClick={onLoadMore} type="button">
							{t("kidLoadMore")}
						</button>
					) : null}
					{savedIdeas.length > 0 ? (
						<div className={styles.drawerIdeas}>
							<div className={styles.drawerIdeasTitle}>💡 {t("kidSavedIdeas", savedIdeas.length)}</div>
							{savedIdeas.slice(0, 6).map((idea) => (
								<div className={styles.drawerIdeaItem} key={idea.idea}>
									<strong>{idea.title}</strong>
									{idea.notes ? <span>{idea.notes}</span> : null}
								</div>
							))}
						</div>
					) : null}
				</div>
				<label className={styles.drawerFooter}>
					<input
						checked={showHidden}
						data-show-hidden-checkbox=""
						onChange={(e) => onShowHiddenChange(e.target.checked)}
						type="checkbox"
					/>
					<span>{t("kidShowHiddenCheck", hiddenCount)}</span>
				</label>
			</aside>
		</>
	);
}

const QuickGamePill = memo(function QuickGamePill({
	game,
	onShow,
}: {
	readonly game: GameRow;
	readonly onShow: (game: GameId) => void;
}) {
	return (
		<button
			className={styles.gameQuickPill}
			data-armed={game.autoImprove ? "true" : "false"}
			onClick={() => onShow(game.game)}
			type="button"
		>
			<span aria-hidden="true" className={styles.gameQuickEmoji}>
				{game.emoji}
			</span>
			<span className={styles.gameQuickTitle}>{game.title}</span>
			{game.autoImprove ? (
				<span aria-hidden="true" className={styles.gameQuickMoon}>
					🌙
				</span>
			) : null}
		</button>
	);
});
