// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Parent Studio insights bar inside GamesPanel: overnight Auto-Improve status, daily quota + bonus button,
// provider alert banner, learned player preferences, and one-click Studio shortcut.

import { Button } from "@earendil-works/elanor-react";
import { PI_WORKSPACE, type SessionId, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { AutoAwesomeIcon, ErrorLine, useAction, useLinks, useWorkspace } from "@earendil-works/pi-roam/v1/web";
import { localizedModelAlert } from "./audit.ts";
import { type GameRow, type LabSettings, type RobotId, StudioView } from "./contract.ts";
import styles from "./parent-lab.module.css";
import { dailyQuotaFor, useActiveSessionAlert, useStudioForParent } from "./studio-hooks.ts";
import { useLabMessages } from "./use-lab-messages.ts";

const PI_INFO_READ = ["info"] as const;

export function ParentInsightsBar({
	lab,
	robot,
	games,
	settings,
	session,
	onOpenStudio,
}: {
	readonly lab: WorkspaceId;
	readonly robot: RobotId;
	readonly games: readonly GameRow[];
	readonly settings: LabSettings;
	readonly session: SessionId | null;
	readonly onOpenStudio?: () => void;
}) {
	const { t } = useLabMessages(settings.language);
	const { studio, studioId } = useStudioForParent(lab);
	const piHold = useWorkspace(PI_WORKSPACE, PI_INFO_READ);
	const piWs = piHold.kind === "ready" ? piHold.held.data.info.workspace : undefined;
	const links = useLinks();
	const action = useAction(studio);
	const liveAlert = useActiveSessionAlert(session, lab, studioId);
	if (studio === undefined) return null;

	const quota = dailyQuotaFor(studio, robot, settings);
	const armedCount = games.filter((g) => g.autoImprove).length;
	const pendingCount = studio.data.upgrades.rows.filter((u) => u.robot === robot && u.status === "pending").length;
	const prefs = studio.data.preferences.rows.filter((p) => p.robot === robot);
	const topLikes = [...prefs]
		.filter((p) => p.affinity > 0)
		.sort((a, b) => b.affinity - a.affinity)
		.slice(0, 4);
	const avoids = [...prefs]
		.filter((p) => p.affinity < 0)
		.sort((a, b) => a.affinity - b.affinity)
		.slice(0, 3);
	const hourLabel = `${String(studio.data.settings.schedule.overnightHour).padStart(2, "0")}:00`;
	const configure = studio.can.configure;
	const showAlert = liveAlert !== null;

	return (
		<div className={styles.parentInsights} data-arcade-parent-insights="">
			<div className={styles.parentInsightsRow}>
				<span className={styles.parentInsightsTitle}>🌙 {t("insightsOvernightTitle", settings.child)}</span>
				<span className={styles.parentInsightsStat}>
					{armedCount > 0 ? t("insightsArmed", armedCount, hourLabel) : t("insightsNoneArmed", hourLabel)}
					{pendingCount > 0 ? ` · ${t("insightsPending", pendingCount)}` : ""}
				</span>
				<span className={styles.parentQuotaPill} data-arcade-parent-quota="">
					🎮 {quota.unlimited ? t("insightsUnlimited") : t("insightsQuota", quota.used, quota.effective)}
				</span>
				{configure && !quota.unlimited ? (
					<Button
						density="compact"
						disabled={action.pending}
						hierarchy="secondary"
						onClick={() => void action.run((ctx) => configure.grantBonusGames({ robot, delta: 1 }, ctx))}
					>
						{t("grantBonus")}
					</Button>
				) : null}
				{onOpenStudio ? (
					<Button
						data-open-arcade-studio=""
						density="compact"
						hierarchy="secondary"
						iconStart={<AutoAwesomeIcon />}
						onClick={onOpenStudio}
					>
						{t("openStudio")}
					</Button>
				) : studioId ? (
					<Button
						data-open-arcade-studio=""
						density="compact"
						hierarchy="secondary"
						iconStart={<AutoAwesomeIcon />}
						nativeButton={false}
						render={(props) => (
							<a
								{...props}
								href={links.href(
									{ kind: "thing", workspace: piWs ?? lab, thing: studioId },
									{ kind: "view", view: StudioView },
								)}
							>
								{props.children}
							</a>
						)}
					>
						{t("openStudio")}
					</Button>
				) : null}
			</div>

			{action.error ? <ErrorLine text={action.error} /> : null}

			{showAlert ? (
				<div className={styles.parentAlert} data-arcade-parent-alert="" role="alert">
					<span>⚠️ {localizedModelAlert(liveAlert.classified, "parent", settings.language)}</span>
					{configure ? (
						<Button
							density="compact"
							hierarchy="secondary"
							onClick={() => void action.run((ctx) => configure.clearHealthAlert({}, ctx))}
						>
							{t("dismissAlert")}
						</Button>
					) : null}
				</div>
			) : null}

			{topLikes.length > 0 || avoids.length > 0 ? (
				<div className={styles.parentInsightsTaste}>
					{topLikes.length > 0 ? (
						<span>
							👍 {t("topLikes")}: {topLikes.map((p) => `${p.tag} (+${p.affinity})`).join(", ")}
						</span>
					) : null}
					{avoids.length > 0 ? (
						<span>
							👎 {t("avoids")}: {avoids.map((p) => `${p.tag} (${p.affinity})`).join(", ")}
						</span>
					) : null}
				</div>
			) : null}
		</div>
	);
}
