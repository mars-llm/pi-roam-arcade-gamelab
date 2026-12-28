// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Kid-facing Studio UI controls (quota badge, Surprise Me! button + twist toggle, status & upgrade banners,
// and per-game overnight Auto-Improve toggle). Re-exports hooks & ParentInsightsBar for clean imports.

import { useAction } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useState } from "react";
import { localizedModelAlert } from "./audit.ts";
import { ageBandOf, type GameId, type GameRow, type LabSettings, type RobotId } from "./contract.ts";
import styles from "./lab.module.css";
import type { StudioKidHeld } from "./robot-held.ts";
import { friendlyKidError, type StudioKidState } from "./studio-hooks.ts";
import { useLabMessages } from "./use-lab-messages.ts";

export {
	friendlyKidError,
	type StudioKidState,
	useStudioForKid,
	useStudioKidState,
} from "./studio-hooks.ts";

export function KidQuotaBadge({
	magic,
	onExplain,
}: {
	readonly magic: StudioKidState;
	readonly onExplain?: (text: string) => void;
}) {
	const { t } = useLabMessages(magic.language);
	if (!magic.available || magic.quota.unlimited) return null;
	const { quota, younger, limitReached } = magic;
	const icon = limitReached ? "🔒" : quota.bonus > 0 ? "🎁" : younger ? "⚡" : "🎮";
	const fullLabel = limitReached ? `${icon} ${t("kidQuotaEmpty")}` : `${icon} ${t("kidQuotaLeft", quota.remaining)}`;
	const shortLabel = limitReached ? `${icon} ${t("kidQuotaEmptyShort")}` : fullLabel;
	const explanation = limitReached
		? t("kidQuotaEmptyExplain", quota.effective, quota.limit)
		: quota.bonus > 0
			? t("kidQuotaBonusExplain", quota.bonus, quota.remaining)
			: t("kidQuotaExplain", quota.remaining, quota.effective);

	return (
		<button
			aria-label={explanation}
			className={`${styles.topQuotaPill} ${quota.bonus > 0 ? styles.topQuotaBonus : ""} ${limitReached ? styles.topQuotaEmpty : ""}`}
			data-arcade-kid-quota=""
			data-limit-reached={limitReached ? "true" : "false"}
			onClick={() => onExplain?.(explanation)}
			title={explanation}
			type="button"
		>
			<span className={styles.quotaLabelFull}>{fullLabel}</span>
			<span className={styles.quotaLabelShort}>{shortLabel}</span>
		</button>
	);
}

export function KidSurpriseAction({
	magic,
	settings,
}: {
	readonly magic: StudioKidState;
	readonly settings: LabSettings;
}) {
	const { t } = useLabMessages(settings.language);
	if (!magic.available) return null;
	const { canSend, limitReached, creditsDepleted, isBuildingSurprise, younger, activeSurprise } = magic;

	const label = !canSend
		? `⏳ ${t("kidSurpriseWaking", settings.robot)}`
		: limitReached
			? `🔒 ${t("kidQuotaEmpty")}`
			: isBuildingSurprise
				? `✨ ${t("kidSurpriseInventing")}`
				: younger
					? `✨ ${t("kidSurpriseYoung")}`
					: `✨ ${t("kidSurpriseOlder")}`;

	const showTwistToggle = !younger && !isBuildingSurprise && !limitReached && !creditsDepleted;

	return (
		<>
			<button
				className={`${styles.surpriseBtn} ${younger ? styles.surpriseBtnYoung : ""} ${
					isBuildingSurprise ? styles.surpriseActive : ""
				} ${limitReached ? styles.surpriseLocked : ""}`}
				data-active={isBuildingSurprise ? "true" : "false"}
				data-arcade-kid-surprise=""
				data-limit-reached={limitReached ? "true" : "false"}
				data-ready={canSend ? "true" : "false"}
				disabled={!canSend || limitReached || creditsDepleted || magic.actionPending || isBuildingSurprise}
				onClick={() => void magic.onSurprise()}
				type="button"
			>
				{label}
			</button>
			{showTwistToggle ? (
				<button
					aria-expanded={magic.twistOpen}
					className={`${styles.twistToggleBtn} ${magic.twistOpen ? styles.twistToggleActive : ""}`}
					data-arcade-kid-twist-toggle=""
					onClick={() => magic.setTwistOpen((v) => !v)}
					type="button"
				>
					{magic.twistOpen ? t("kidTwistClose") : t("kidTwistAdd")}
				</button>
			) : null}
			{activeSurprise !== undefined ? (
				<button
					aria-label={t("kidClose")}
					className={styles.dismissBtn}
					data-arcade-kid-surprise-dismiss=""
					onClick={() => void magic.onDismissSurprise()}
					type="button"
				>
					✕
				</button>
			) : null}
		</>
	);
}

export function KidStatusBanners({
	magic,
	settings,
	buildActive,
	voiceActive,
	onShowGame,
}: {
	readonly magic: StudioKidState;
	readonly settings: LabSettings;
	readonly buildActive?: boolean;
	readonly voiceActive?: boolean;
	readonly onShowGame?: (game: GameId) => void;
}) {
	const { t } = useLabMessages(settings.language);
	const [upgradeIdx, setUpgradeIdx] = useState(0);
	const [upgradeOpen, setUpgradeOpen] = useState(false);
	const count = magic.pendingUpgrades.length;
	useEffect(() => {
		if (upgradeIdx >= count && count > 0) setUpgradeIdx(0);
		if (count === 0) setUpgradeOpen(false);
	}, [upgradeIdx, count]);

	if (!magic.available) return null;
	const {
		younger,
		liveAlert,
		isBuildingSurprise,
		activeSurprise,
		limitReached,
		creditsDepleted,
		pendingUpgrades,
		actionError,
	} = magic;
	const busy = Boolean(buildActive || voiceActive);
	const showTwist = !younger && magic.twistOpen && !isBuildingSurprise && !limitReached && !creditsDepleted;
	const showLimitBanner = limitReached && !creditsDepleted && !busy;
	const showSurprisePill = isBuildingSurprise && activeSurprise !== undefined && !buildActive;
	const currentUpgrade = busy
		? undefined
		: pendingUpgrades[Math.min(upgradeIdx, Math.max(0, pendingUpgrades.length - 1))];
	if (!liveAlert && !showTwist && !showLimitBanner && !showSurprisePill && !actionError && !currentUpgrade)
		return null;

	const canRevert = magic.canSend && !creditsDepleted && !magic.actionPending;

	return (
		<div className={styles.magicWrap} data-arcade-kid-magic="">
			{showLimitBanner ? (
				<output className={styles.kidLimitBanner} data-arcade-kid-limit-banner="">
					🌙 {younger ? t("kidLimitBannerYoung", magic.quota.limit) : t("kidLimitBannerOlder", magic.quota.limit)}
				</output>
			) : null}

			{showTwist ? (
				<form
					className={styles.twistForm}
					onSubmit={(e) => {
						e.preventDefault();
						if (!isBuildingSurprise && !magic.actionPending) void magic.onSurprise();
					}}
				>
					<input
						aria-label={t("kidTwistPlaceholder")}
						className={styles.twistInput}
						data-arcade-kid-twist=""
						maxLength={120}
						onChange={(e) => magic.setTwist(e.currentTarget.value)}
						placeholder={`✨ ${t("kidTwistPlaceholder")}`}
						type="text"
						value={magic.twist}
					/>
					<button
						className={styles.twistGoBtn}
						disabled={!magic.canSend || magic.actionPending || isBuildingSurprise}
						type="submit"
					>
						✨ {t("kidTwistGo")}
					</button>
				</form>
			) : null}

			{liveAlert !== null ? (
				<output className={styles.kidAlertBanner} data-arcade-kid-alert={liveAlert.classified.code}>
					<span>
						{liveAlert.classified.code === "credits_depleted" ? "😴 " : "⏳ "}
						{localizedModelAlert(liveAlert.classified, "kid", settings.language)}
					</span>
				</output>
			) : null}

			{showSurprisePill ? (
				<output className={styles.surpriseStatus} data-arcade-surprise-status="">
					<span aria-hidden="true" className={styles.pulseDot} />
					<span>{t("kidSurpriseStatus", settings.robot)}</span>
				</output>
			) : null}

			{actionError ? (
				<div className={styles.kidErrorNote} role="alert">
					⚠️ {actionError}
				</div>
			) : null}

			{currentUpgrade !== undefined ? (
				upgradeOpen ? (
					<div className={styles.upgradeBanner} data-arcade-kid-upgrade={currentUpgrade.upgrade}>
						<div className={styles.upgradeHead}>
							<strong className={styles.upgradeHeading}>
								🎁 {t("kidUpgradeHeading", currentUpgrade.gameTitle, currentUpgrade.featureTitle)}
							</strong>
							<div className={styles.upgradeHeadRight}>
								{pendingUpgrades.length > 1 ? (
									<div className={styles.upgradePager}>
										<button
											aria-label={t("kidPrevious")}
											className={styles.pagerBtn}
											onClick={() =>
												setUpgradeIdx((i) => (i - 1 + pendingUpgrades.length) % pendingUpgrades.length)
											}
											type="button"
										>
											‹
										</button>
										<span>
											{Math.min(upgradeIdx + 1, pendingUpgrades.length)} / {pendingUpgrades.length}
										</span>
										<button
											aria-label={t("kidNext")}
											className={styles.pagerBtn}
											onClick={() => setUpgradeIdx((i) => (i + 1) % pendingUpgrades.length)}
											type="button"
										>
											›
										</button>
									</div>
								) : null}
								<button
									aria-label={t("kidClose")}
									className={styles.pagerBtn}
									onClick={() => setUpgradeOpen(false)}
									type="button"
								>
									✕
								</button>
							</div>
						</div>
						<div className={styles.upgradeSummary}>{currentUpgrade.featureSummary}</div>
						<div className={styles.upgradeBtns}>
							{onShowGame ? (
								<button
									className={styles.tryBtn}
									data-arcade-kid-try={currentUpgrade.upgrade}
									onClick={() => onShowGame(currentUpgrade.game)}
									type="button"
								>
									▶ {t("kidTryFirst")}
								</button>
							) : null}
							<button
								className={styles.keepBtn}
								data-arcade-kid-keep={currentUpgrade.upgrade}
								disabled={magic.actionPending}
								onClick={() => void magic.onDecideUpgrade(currentUpgrade, true)}
								type="button"
							>
								👍 {younger ? t("kidKeepYoung") : t("kidKeepOlder")}
							</button>
							<button
								className={styles.revertBtn}
								data-arcade-kid-revert={currentUpgrade.upgrade}
								disabled={!canRevert}
								onClick={() => void magic.onDecideUpgrade(currentUpgrade, false)}
								type="button"
							>
								↩️ {younger ? t("kidRevertYoung") : t("kidRevertOlder")}
							</button>
						</div>
					</div>
				) : (
					<button
						aria-expanded="false"
						className={styles.upgradePill}
						data-arcade-kid-upgrade-pill={currentUpgrade.upgrade}
						onClick={() => setUpgradeOpen(true)}
						type="button"
					>
						<span aria-hidden="true">🎁</span>
						<span className={styles.upgradePillText}>
							{t("kidUpgradeHeading", currentUpgrade.gameTitle, currentUpgrade.featureTitle)}
						</span>
						{pendingUpgrades.length > 1 ? (
							<em className={styles.upgradePillCount}>+{pendingUpgrades.length - 1}</em>
						) : null}
						<span aria-hidden="true" className={styles.upgradePillChevron}>
							▾
						</span>
					</button>
				)
			) : null}
		</div>
	);
}

export function KidNightUpgradeButton({
	studio,
	robot,
	game,
	settings,
	variant,
	onToggled,
	onError,
}: {
	readonly studio: StudioKidHeld | undefined;
	readonly robot: RobotId;
	readonly game: GameRow;
	readonly settings: LabSettings;
	readonly variant: "card" | "drawer";
	readonly onToggled?: (title: string, nowEnabled: boolean) => void;
	readonly onError?: (msg: string) => void;
}) {
	const { t } = useLabMessages(settings.language);
	const action = useAction(studio);
	const participate = studio?.can.participate;
	if (studio === undefined || participate === undefined) return null;

	const younger = ageBandOf(settings.age) === "young";
	const enabled = game.autoImprove;
	const text = younger
		? enabled
			? `🌙 ${t("kidNightExtraOn")}`
			: `🌙 ${t("kidNightExtra")}`
		: enabled
			? `🌙 ${t("kidNightUpgradeOn")}`
			: `🌙 ${t("kidNightUpgrade")}`;

	return (
		<button
			aria-label={`${text} — ${game.title}`}
			aria-pressed={enabled}
			className={
				variant === "card"
					? `${styles.cardImproveBtn} ${enabled ? styles.cardImproveOn : ""}`
					: `${styles.drawerImproveBtn} ${enabled ? styles.cardImproveOn : ""}`
			}
			data-arcade-kid-improve={game.game}
			data-enabled={enabled ? "true" : "false"}
			disabled={action.pending}
			onClick={(e) => {
				e.stopPropagation();
				const nextEnabled = !enabled;
				void action
					.run((ctx) => participate.setAutoImprove({ robot, game: game.game, enabled: nextEnabled }, ctx))
					.then((res) => {
						if (res.kind === "done") onToggled?.(game.title, nextEnabled);
						else if (res.kind === "failed") onError?.(friendlyKidError(res.error, t) ?? t("kidErrGeneric"));
					});
			}}
			type="button"
		>
			{text}
		</button>
	);
}
