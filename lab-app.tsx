// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Root app view for Arcade GameLab (`arcade.gamelab.app`):
// routes between LabList (at Pi), KidView (Participant or ~child), ParentView (Editor+), and Focused Settings.

import { Button, Container, IconButton } from "@earendil-works/elanor-react";
import { idOf, PI_WORKSPACE, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import {
	AppCannotShow,
	type AppProps,
	ArrowBackIcon,
	HostedView,
	Settings,
	type Target,
	useLinks,
	useMessages,
	useThing,
	useThings,
	useWorkspace,
} from "@earendil-works/pi-roam/v1/web";
import { useChrome } from "@earendil-works/pi-roam/v1/web/chrome";
import { type ReactNode, useState } from "react";
import { LabApp, type RobotId, RobotKind, StudioKind } from "./contract.ts";
import { KidView } from "./kid-view.tsx";
import kidStyles from "./lab.module.css";
import { LabList } from "./lab-list.tsx";
import { LAB_STUDIO, type LabAt, type LabRoute, MAIN, type Route, tabRoute } from "./lab-route.ts";
import type { SupportedLocale } from "./messages.ts";
import styles from "./parent-lab.module.css";
import { ParentView } from "./parent-view.tsx";
import { messages } from "./plugin.ts";
import { ROBOT_NO_READ, ROBOT_PARENT_READ, ROBOT_READ, ROBOT_SETTINGS_READ, ROBOT_SHELL_READ } from "./robot-held.ts";
import { useStudioId } from "./studio-hooks.ts";
import { STUDIO_VIEW_READ, StudioContent } from "./studio-view.tsx";
import { useLabMessages } from "./use-lab-messages.ts";

const PI_INFO_READ = ["info"] as const;

export function LabAppView({ root, focus, route }: AppProps<LabRoute>) {
	if (root === null) return <NoLab focus={focus} route={route} />;
	return <Lab focus={focus} key={root} lab={root} route={route} />;
}

function NoLab({ focus, route }: { readonly focus: Target | null; readonly route: Route }) {
	useChrome(true);
	const piHold = useWorkspace(PI_WORKSPACE, PI_INFO_READ);
	const piWs = piHold.kind === "ready" ? piHold.held.data.info.workspace : undefined;
	if (focus === null && route.value.kind === "studio") {
		if (piWs !== undefined) {
			return <StudioInApp key={piWs} onBack={() => route.replace(MAIN)} workspace={piWs} />;
		}
		if (piHold.kind === "failed" || piHold.kind === "unavailable") {
			return <BootStatus failed />;
		}
		return <BootStatus failed={false} />;
	}
	return (
		<Container className={styles.noLab}>
			{focus === null ? (
				<LabList onOpenStudio={() => route.go(LAB_STUDIO)} />
			) : (
				<AppCannotShow app={LabApp} target={focus} />
			)}
		</Container>
	);
}

function Lab({ focus, ...at }: LabAt & { readonly focus: Target | null }) {
	const things = useThings(at.lab, { kind: RobotKind });
	const robot =
		things.kind === "ready"
			? things.rows.map((row) => idOf(RobotKind, row)).find((id) => id !== undefined)
			: undefined;
	if (things.kind === "failed" || things.kind === "unavailable") return <BootStatus failed />;
	if (things.kind === "ready" && robot === undefined) return <BootStatus failed />;
	if (robot === undefined) return <BootStatus failed={false} />;
	return <Robot at={at} focus={focus} key={robot} robot={robot} />;
}

function BootStatus({ failed }: { readonly failed: boolean }) {
	const { t } = useMessages(messages);
	const links = useLinks();
	useChrome(failed);
	return (
		<div className={kidStyles.bootScreen} role={failed ? "alert" : "status"}>
			<span aria-hidden="true" className={kidStyles.gameStatusIcon}>
				{failed ? "📡" : "🤖"}
			</span>
			<strong>{failed ? t("kidBootFailed") : t("kidBootLoading")}</strong>
			{failed ? (
				<div className={kidStyles.gameStatusActions}>
					<button
						className={kidStyles.gameStatusBtnPrimary}
						onClick={() => window.location.reload()}
						type="button"
					>
						🔄 {t("kidTryAgain")}
					</button>
					<button
						className={kidStyles.gameStatusBtn}
						onClick={() => links.replace({ kind: "workspace", workspace: PI_WORKSPACE })}
						type="button"
					>
						← {t("studioBackToLabs")}
					</button>
				</div>
			) : null}
		</div>
	);
}

function Robot({ at, robot, focus }: { readonly at: LabAt; readonly robot: RobotId; readonly focus: Target | null }) {
	const { lab, route } = at;
	const hold = useThing(RobotKind, lab, robot, ROBOT_NO_READ);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const play = held?.can.play;
	const configure = held?.can.configure;
	const asChild = route.value.kind === "child";
	const parent = configure !== undefined && !asChild;
	const terminalFailure =
		hold.kind === "failed" || hold.kind === "unavailable" || (hold.kind === "ready" && play === undefined);
	useChrome(parent || terminalFailure);
	if (terminalFailure) return <BootStatus failed />;
	if (held === undefined || play === undefined) return <BootStatus failed={false} />;
	if (!parent) {
		return (
			<KidRobot lab={lab} onParent={configure === undefined ? undefined : () => route.replace(MAIN)} robot={robot} />
		);
	}
	if (route.value.kind === "studio" || route.value.kind === "settings") {
		return <ParentOverlayRoute at={at} focus={focus} robot={robot} />;
	}
	return <ParentShell at={at} focus={focus} robot={robot} />;
}

function KidRobot({
	lab,
	robot,
	onParent,
}: {
	readonly lab: WorkspaceId;
	readonly robot: RobotId;
	readonly onParent?: () => void;
}) {
	const hold = useThing(RobotKind, lab, robot, ROBOT_READ);
	if (hold.kind === "failed" || hold.kind === "unavailable") return <BootStatus failed />;
	if (hold.kind !== "ready" || hold.held.can.play === undefined) return <BootStatus failed={false} />;
	return <KidView held={hold.held} lab={lab} onParent={onParent} play={hold.held.can.play} robot={robot} />;
}

function ParentOverlayRoute({
	at,
	robot,
	focus,
}: {
	readonly at: LabAt;
	readonly robot: RobotId;
	readonly focus: Target | null;
}) {
	const { lab, route } = at;
	const hold = useThing(RobotKind, lab, robot, ROBOT_SETTINGS_READ);
	const piHold = useWorkspace(PI_WORKSPACE, PI_INFO_READ);
	const piWs = piHold.kind === "ready" ? piHold.held.data.info.workspace : undefined;
	if (hold.kind === "failed" || hold.kind === "unavailable") return <BootStatus failed />;
	if (hold.kind !== "ready") return <BootStatus failed={false} />;
	const { settings } = hold.held.data;
	if (route.value.kind === "studio") {
		if (piWs === undefined && piHold.kind !== "failed" && piHold.kind !== "unavailable") {
			return <BootStatus failed={false} />;
		}
		const studioWs = piWs ?? lab;
		return (
			<StudioInApp
				backLabel={settings.robot}
				defaultLanguage={settings.language}
				key={studioWs}
				onBack={() => route.replace(tabRoute("games"))}
				workspace={studioWs}
			/>
		);
	}
	return (
		<Focused
			lab={lab}
			language={settings.language}
			route={route}
			settings
			target={focus ?? { kind: "workspace", workspace: lab }}
		/>
	);
}

function ParentShell({
	at,
	robot,
	focus,
}: {
	readonly at: LabAt;
	readonly robot: RobotId;
	readonly focus: Target | null;
}) {
	const { lab, route } = at;
	const hold = useThing(RobotKind, lab, robot, ROBOT_SHELL_READ);
	if (hold.kind === "failed" || hold.kind === "unavailable") return <BootStatus failed />;
	if (hold.kind !== "ready") return <BootStatus failed={false} />;
	const { settings, session } = hold.held.data;
	const labScreen =
		focus === null || (focus.kind === "workspace" && (focus.workspace === lab || focus.workspace === session));
	if (!labScreen) return <Focused lab={lab} language={settings.language} route={route} target={focus} />;
	return <ParentRobot at={at} robot={robot} />;
}

function ParentRobot({ at, robot }: { readonly at: LabAt; readonly robot: RobotId }) {
	const hold = useThing(RobotKind, at.lab, robot, ROBOT_PARENT_READ);
	if (hold.kind === "failed" || hold.kind === "unavailable") return <BootStatus failed />;
	if (hold.kind !== "ready" || hold.held.can.configure === undefined) return <BootStatus failed={false} />;
	return <ParentView at={at} configure={hold.held.can.configure} held={hold.held} robot={robot} />;
}

function Focused({
	lab,
	language,
	target: asked,
	route,
	settings = false,
}: {
	readonly lab: WorkspaceId;
	readonly language?: string;
	readonly target: Target;
	readonly settings?: boolean;
	readonly route: Route;
}) {
	const { t } = useLabMessages(language);
	const links = useLinks();
	const target = usePlaced(asked, lab);
	const back = () => links.replace({ kind: "workspace", workspace: lab });
	const body: ReactNode =
		settings && (target.kind === "workspace" || target.kind === "thing") ? (
			<Settings target={target} />
		) : (
			<HostedView
				onPiece={(piece, how) => (how === "push" ? route.go(MAIN, piece) : route.replace(MAIN, piece))}
				piece={route.inner}
				target={target}
			/>
		);
	return (
		<Container
			className={styles.focused}
			data-focused={target.kind === "thing" ? target.thing : target.kind}
			width="full"
		>
			<div className={styles.focusedBar}>
				<IconButton aria-label={t("backToLab")} data-focused-back="" hierarchy="tertiary" onClick={back}>
					<ArrowBackIcon />
				</IconButton>
			</div>
			<div className={styles.focusedBody}>{body}</div>
		</Container>
	);
}

function StudioInApp({
	workspace,
	defaultLanguage,
	backLabel,
	onBack,
}: {
	readonly workspace: WorkspaceId;
	readonly defaultLanguage?: string;
	readonly backLabel?: string;
	readonly onBack: () => void;
}) {
	const [overrideLocale, setOverrideLocale] = useState<SupportedLocale | undefined>(undefined);
	const { t } = useLabMessages(overrideLocale ?? defaultLanguage);
	const studioId = useStudioId(workspace);
	const hold = useThing(StudioKind, workspace, studioId, STUDIO_VIEW_READ);
	return (
		<Container className={styles.focused} data-in-app-studio="" width="full">
			<div className={styles.focusedBar}>
				<Button
					data-studio-back=""
					density="compact"
					hierarchy="secondary"
					iconStart={<ArrowBackIcon />}
					onClick={onBack}
				>
					{backLabel ? `${t("backToLab")} · ${backLabel}` : t("studioBackToLabs")}
				</Button>
			</div>
			<div className={styles.focusedBody}>
				{hold.kind === "ready" ? (
					<StudioContent
						controlledLocale={overrideLocale}
						defaultLanguage={defaultLanguage}
						embedded
						held={hold.held}
						onLocaleChange={setOverrideLocale}
						workspace={workspace}
					/>
				) : hold.kind === "failed" || hold.kind === "unavailable" ? (
					<div className={styles.line} role="alert">
						{t("kidBootFailed")}
					</div>
				) : (
					<output className={styles.line}>{t("kidBootLoading")}</output>
				)}
			</div>
		</Container>
	);
}

function usePlaced(target: Target, lab: WorkspaceId): Target {
	const things = useThings(target.kind === "thing" ? target.workspace : lab);
	if (target.kind !== "thing" || things.kind !== "ready") return target;
	const from = things.rows.find((row) => row.thing === target.thing)?.from ?? null;
	return from === null ? target : { ...target, workspace: from };
}
