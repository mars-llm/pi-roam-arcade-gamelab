// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Parent Robot tab: Robot Settings, optional Speech service Settings, Robot rules, People/Invite & All Settings.

import type { ThingId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { InstructionsKind } from "@earendil-works/pi-roam/v1/prompt";
import {
	ActionRow,
	GroupIcon,
	Invite,
	LinkIcon,
	ManageDialog,
	RowHeading,
	RowList,
	SettingsIcon,
	ThingPart,
	useLinks,
	useThings,
} from "@earendil-works/pi-roam/v1/web";
import { useState } from "react";
import { type RobotId, SpeechKind } from "./contract.ts";
import { CATALOG, SUPPORTED_LOCALES } from "./messages.ts";
import styles from "./parent-lab.module.css";
import { useLabMessages } from "./use-lab-messages.ts";

const ROBOT_RULE_NAMES = new Set<string>(SUPPORTED_LOCALES.map((loc) => CATALOG[loc].robotRules));

export function RobotPanel({
	lab,
	robot,
	child,
	language,
}: {
	readonly lab: WorkspaceId;
	readonly robot: RobotId;
	readonly child: string;
	readonly language?: string;
}) {
	const { t } = useLabMessages(language);
	const links = useLinks();
	const rules = useThings(lab, { kind: InstructionsKind });
	const speeches = useThings(lab, { kind: SpeechKind });
	const [open, setOpen] = useState<"share" | "invite" | undefined>(undefined);
	const here = rules.kind === "ready" ? rules.rows.filter((row) => row.from === null && row.letIn) : [];
	const speech = speeches.kind === "ready" ? speeches.rows.find((row) => row.from === null && row.letIn) : undefined;
	return (
		<div className={styles.robot} data-robot-panel="">
			<RowHeading>{t("robotTab")}</RowHeading>
			<ThingPart part="Settings" thing={robot} workspace={lab} />
			{speech === undefined ? null : (
				<>
					<RowHeading>{t("speech")}</RowHeading>
					<ThingPart part="Settings" thing={speech.thing} workspace={lab} />
				</>
			)}
			{here.map((row) => (
				<Rules
					key={row.thing}
					name={ROBOT_RULE_NAMES.has(row.name) ? t("robotRules") : row.name}
					thing={row.thing}
					workspace={lab}
				/>
			))}
			<RowHeading>{t("people", child)}</RowHeading>
			<RowList data={{ "data-robot-people": "" }}>
				<ActionRow
					data={{ "data-robot-share": "" }}
					Icon={GroupIcon}
					label={t("peopleHere")}
					onChoose={() => setOpen("share")}
					plain
				/>
				<ActionRow
					data={{ "data-robot-invite": "" }}
					Icon={LinkIcon}
					label={t("invite", child)}
					onChoose={() => setOpen("invite")}
				/>
				<ActionRow
					data={{ "data-robot-all-settings": "" }}
					href={links.href({ kind: "workspace", workspace: lab }, { kind: "settings" })}
					Icon={SettingsIcon}
					label={t("allSettings")}
					plain
				/>
			</RowList>
			{open === "share" ? <ManageDialog onClose={() => setOpen(undefined)} workspace={lab} /> : null}
			{open === "invite" ? <Invite onClose={() => setOpen(undefined)} workspace={lab} /> : null}
		</div>
	);
}

function Rules({
	workspace,
	thing,
	name,
}: {
	readonly workspace: WorkspaceId;
	readonly thing: ThingId;
	readonly name: string;
}) {
	return (
		<>
			<RowHeading>{name}</RowHeading>
			<ThingPart part="Settings" thing={thing} workspace={workspace} />
		</>
	);
}
