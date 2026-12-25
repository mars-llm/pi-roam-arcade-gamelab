// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Lists all Arcade GameLab workspaces under Pi with a 1-click "New GameLab" button.

import { Button, Card, EmptyState } from "@earendil-works/elanor-react";
import { mayMake, PI_WORKSPACE, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import {
	AddIcon,
	AddThing,
	AutoAwesomeIcon,
	SmartToyIcon,
	TitleRow,
	useLinks,
	useMessages,
	useThing,
	useWorkspace,
} from "@earendil-works/pi-roam/v1/web";
import { useState } from "react";
import { useRobotId } from "./client-utils.ts";
import { Lab, type RobotId, RobotKind } from "./contract.ts";
import styles from "./parent-lab.module.css";
import { messages } from "./plugin.ts";

const PI_READ = ["info", "children", "makes"] as const;
const SETTINGS = ["settings"] as const;

export function LabList({ onOpenStudio }: { readonly onOpenStudio?: () => void } = {}) {
	const { t } = useMessages(messages);
	const hold = useWorkspace(PI_WORKSPACE, PI_READ);
	const [adding, setAdding] = useState(false);
	const links = useLinks();
	if (hold.kind === "failed" || hold.kind === "unavailable") {
		return (
			<div className={styles.line} role="alert">
				{t("kidBootFailed")}
			</div>
		);
	}
	if (hold.kind !== "ready") {
		return <output className={styles.line}>{t("kidBootLoading")}</output>;
	}
	const { info, children, makes } = hold.held.data;
	const pi = info.workspace;
	const labs = children.rows.filter((row) => row.kind === Lab.name);
	return (
		<div className={styles.home} data-lab-list="">
			<TitleRow
				actions={
					<div className={styles.listActions}>
						{onOpenStudio ? (
							<Button
								data-open-studio-from-list=""
								hierarchy="secondary"
								iconStart={<AutoAwesomeIcon />}
								onClick={onOpenStudio}
							>
								{t("studio")}
							</Button>
						) : null}
						{mayMake(makes, Lab) ? (
							<Button
								data-new-lab=""
								hierarchy="primary"
								iconStart={<AddIcon />}
								onClick={() => setAdding(true)}
							>
								{t("newLab")}
							</Button>
						) : null}
					</div>
				}
				level={2}
				name={t("labs")}
			/>
			{labs.length === 0 ? (
				<EmptyState.Root>
					<EmptyState.Body>
						<EmptyState.Copy>
							<EmptyState.Title level={3}>{t("labsNone")}</EmptyState.Title>
							<EmptyState.Description>{t("labsNoneText")}</EmptyState.Description>
						</EmptyState.Copy>
					</EmptyState.Body>
				</EmptyState.Root>
			) : (
				<div className={styles.labs}>
					{labs.map((row) => (
						<Card
							className={styles.labCard}
							data-lab-card={row.workspace}
							key={row.workspace}
							render={(props) => (
								<a {...props} href={links.href({ kind: "workspace", workspace: row.workspace })}>
									{props.children}
								</a>
							)}
						>
							<span aria-hidden="true" className={styles.labMark}>
								<SmartToyIcon />
							</span>
							<span className={styles.labText}>
								<span className={styles.labName}>{row.name}</span>
								{row.presence.kind === "present" ? <LabLine lab={row.workspace} /> : null}
							</span>
						</Card>
					))}
				</div>
			)}
			{adding ? (
				<AddThing
					onAdded={() => setAdding(false)}
					onClose={() => setAdding(false)}
					opens
					start={{ kind: Lab.name }}
					workspace={pi}
				/>
			) : null}
		</div>
	);
}

function LabLine({ lab }: { readonly lab: WorkspaceId }) {
	const robot = useRobotId(lab);
	return robot === undefined ? null : <RobotLine lab={lab} robot={robot} />;
}

function RobotLine({ lab, robot }: { readonly lab: WorkspaceId; readonly robot: RobotId }) {
	const { t } = useMessages(messages);
	const hold = useThing(RobotKind, lab, robot, SETTINGS);
	if (hold.kind !== "ready") return null;
	const { settings } = hold.held.data;
	return <span className={styles.labLine}>{t("labLine", settings.robot, settings.child)}</span>;
}
