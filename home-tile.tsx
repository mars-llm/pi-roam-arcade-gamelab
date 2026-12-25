// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Localized Pi Home tile linking to Arcade GameLab.

import { Card } from "@earendil-works/elanor-react";
import { SmartToyIcon, useMessages } from "@earendil-works/pi-roam/v1/web";
import { LabApp } from "./contract.ts";
import styles from "./parent-lab.module.css";
import { messages } from "./plugin.ts";

export function HomeTile() {
	const { t } = useMessages(messages);
	return (
		<Card
			className={styles.labCard}
			data-arcade-home-tile=""
			render={(props) => (
				<a {...props} href={`/?app=${encodeURIComponent(LabApp)}`}>
					{props.children}
				</a>
			)}
		>
			<span aria-hidden="true" className={styles.labMark}>
				<SmartToyIcon />
			</span>
			<span className={styles.labText}>
				<span className={styles.labName}>{t("homeTileTitle")}</span>
				<span className={styles.labLine}>{t("homeTileLine")}</span>
			</span>
		</Card>
	);
}
