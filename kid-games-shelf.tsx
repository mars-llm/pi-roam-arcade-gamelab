// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Bottom games shelf dock and slide-over games management drawer for KidView.

import { memo, type RefObject, useCallback, useEffect, useRef, useState } from "react";
import type { GameId, GameRow, IdeaRow, LabSettings, RobotId } from "./contract.ts";
import styles from "./lab.module.css";
import type { StudioKidHeld } from "./robot-held.ts";
import { KidNightUpgradeButton } from "./studio-bridge.tsx";
import { useLabMessages } from "./use-lab-messages.ts";

export function KidGamesShelf({
	visibleGames,
	hiddenCount,
	moreAfter,
	younger,
	drawerOpen,
	robot,
	settings,
	studio,
	onToggleDrawer,
	onShowGame,
	onLoadMore,
	onUnhideAll,
	onImproveToggled,
	onImproveError,
}: {
	readonly visibleGames: readonly GameRow[];
	readonly hiddenCount: number;
	readonly moreAfter: boolean;
	readonly younger: boolean;
	readonly drawerOpen: boolean;
	readonly robot: RobotId;
	readonly settings: LabSettings;
	readonly studio: StudioKidHeld | undefined;
	readonly onToggleDrawer: () => void;
	readonly onShowGame: (game: GameId) => void;
	readonly onLoadMore: () => void;
	readonly onUnhideAll: () => void;
	readonly onImproveToggled: (title: string, nowEnabled: boolean) => void;
	readonly onImproveError: (msg: string) => void;
}) {
	const { t } = useLabMessages(settings.language);
	const shelfRef = useRef<HTMLDivElement | null>(null);
	const [shelfScroll, setShelfScroll] = useState<{ left: boolean; right: boolean }>({ left: false, right: false });

	const updateShelfScroll = useCallback(() => {
		const el = shelfRef.current;
		if (!el) return;
		const left = el.scrollLeft > 6;
		const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 6;
		setShelfScroll((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
	}, []);

	useEffect(() => {
		void visibleGames.length;
		const el = shelfRef.current;
		if (!el) return;
		updateShelfScroll();
		const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(updateShelfScroll) : null;
		ro?.observe(el);
		el.addEventListener("scroll", updateShelfScroll, { passive: true });
		return () => {
			ro?.disconnect();
			el.removeEventListener("scroll", updateShelfScroll);
		};
	}, [updateShelfScroll, visibleGames.length]);

	return (
		<section aria-label={t("kidYourGames")} className={styles.shelfDock}>
			<div className={styles.shelfHeader}>
				<span className={styles.shelfHeading}>
					🎮 {t("kidYourGames")} <em>({visibleGames.length})</em>
				</span>
				<button
					aria-expanded={drawerOpen}
					className={styles.shelfManageBtn}
					data-shelf-manage=""
					onClick={onToggleDrawer}
					type="button"
				>
					{younger ? t("kidAllGamesArrow") : t("kidManageArrow")}
				</button>
			</div>
			<div className={styles.shelfRow}>
				{shelfScroll.left ? (
					<button
						aria-label={t("kidScrollLeft")}
						className={`${styles.shelfScrollBtn} ${styles.shelfScrollLeft}`}
						onClick={() => shelfRef.current?.scrollBy({ left: -320, behavior: "smooth" })}
						type="button"
					>
						‹
					</button>
				) : null}
				<div
					className={styles.shelf}
					data-shelf=""
					onWheel={(e) => {
						if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && shelfRef.current) {
							const el = shelfRef.current;
							if (el.scrollWidth > el.clientWidth + 2) el.scrollLeft += e.deltaY;
						}
					}}
					ref={shelfRef}
				>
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
							{visibleGames.map((game) => (
								<GameButton
									game={game}
									key={game.game}
									onImproveError={onImproveError}
									onImproveToggled={onImproveToggled}
									onShow={onShowGame}
									robot={robot}
									settings={settings}
									studio={studio}
								/>
							))}
							{moreAfter ? (
								<button className={styles.shelfMoreBtn} onClick={onLoadMore} type="button">
									{t("kidLoadMore")}
								</button>
							) : null}
						</>
					)}
				</div>
				{shelfScroll.right ? (
					<button
						aria-label={t("kidScrollRight")}
						className={`${styles.shelfScrollBtn} ${styles.shelfScrollRight}`}
						onClick={() => shelfRef.current?.scrollBy({ left: 320, behavior: "smooth" })}
						type="button"
					>
						›
					</button>
				) : null}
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

const GameButton = memo(function GameButton({
	game,
	robot,
	studio,
	settings,
	onShow,
	onImproveToggled,
	onImproveError,
}: {
	readonly game: GameRow;
	readonly robot: RobotId;
	readonly studio: StudioKidHeld | undefined;
	readonly settings: LabSettings;
	readonly onShow: (game: GameId) => void;
	readonly onImproveToggled: (title: string, nowEnabled: boolean) => void;
	readonly onImproveError: (msg: string) => void;
}) {
	return (
		<div className={styles.gameSlot}>
			<button className={styles.game} onClick={() => onShow(game.game)} type="button">
				<span>{game.emoji}</span>
				<span>{game.title}</span>
			</button>
			<KidNightUpgradeButton
				game={game}
				onError={onImproveError}
				onToggled={onImproveToggled}
				robot={robot}
				settings={settings}
				studio={studio}
				variant="card"
			/>
		</div>
	);
});
