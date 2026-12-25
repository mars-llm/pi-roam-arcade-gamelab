// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Theme-driven robot avatar component supporting all 6 presets (`auto`, `cyber`, `celestial`, `classic`, `forest`, `ocean`).
// Zero hardcoded personal robot names — `auto` derives deterministic proportions & accent from `robotName` via `robotLook`.

import type { CSSProperties } from "react";
import type { ThemePreset } from "./contract.ts";
import styles from "./lab.module.css";
import { robotLook } from "./robot-look.ts";

export type AvatarState = "inactive" | "listening" | "hearing" | "thinking" | "speaking" | "tool" | "error";

export function themeBadgeIcon(theme: ThemePreset): string {
	switch (theme) {
		case "cyber":
			return "🤖";
		case "celestial":
			return "✨";
		case "forest":
			return "🌿";
		case "ocean":
			return "🌊";
		case "classic":
		case "auto":
			return "🎮";
	}
}

export function KidAvatar({
	state,
	className,
	label,
	robotName,
	theme,
	onTap,
	data,
}: {
	readonly state: AvatarState;
	readonly className: string;
	readonly label: string;
	readonly robotName: string;
	readonly theme: ThemePreset;
	readonly onTap?: () => void;
	readonly data?: Readonly<Record<`data-${string}`, string | undefined>>;
}) {
	const look = theme === "auto" ? robotLook(robotName) : undefined;
	const inner = (
		<>
			{theme === "cyber" ? (
				<>
					<span aria-hidden="true" className={styles.cyberAntennaLeft} />
					<span aria-hidden="true" className={styles.cyberAntennaRight} />
					<span aria-hidden="true" className={styles.cyberEarLeft} />
					<span aria-hidden="true" className={styles.cyberEarRight} />
					<span aria-hidden="true" className={styles.cyberVisor} />
					<span aria-hidden="true" className={styles.cyberChest} />
				</>
			) : null}
			{theme === "celestial" ? (
				<>
					<span aria-hidden="true" className={styles.celestialAura} />
					<span aria-hidden="true" className={styles.celestialHalo} />
					<span aria-hidden="true" className={styles.celestialCrest} />
					<svg aria-hidden="true" className={styles.celestialWings} viewBox="0 0 280 140">
						<path
							className={styles.wingOuter}
							d="M74 72 C40 36, 12 16, 4 6 C18 28, 36 48, 66 64 C34 52, 10 48, 4 58 C24 68, 46 74, 68 76 C38 78, 18 86, 14 98 C36 98, 56 90, 76 82 Z"
						/>
						<path
							className={styles.wingInner}
							d="M76 74 C52 54, 34 42, 24 38 C38 56, 52 66, 72 72 C50 70, 32 72, 26 80 C44 84, 60 82, 76 80 Z"
						/>
						<path
							className={styles.wingOuter}
							d="M206 72 C240 36, 268 16, 276 6 C262 28, 244 48, 214 64 C246 52, 270 48, 276 58 C256 68, 234 74, 212 76 C242 78, 262 86, 266 98 C244 98, 224 90, 204 82 Z"
						/>
						<path
							className={styles.wingInner}
							d="M204 74 C228 54, 246 42, 256 38 C242 56, 228 66, 208 72 C230 70, 248 72, 254 80 C236 84, 220 82, 204 80 Z"
						/>
					</svg>
					<span aria-hidden="true" className={styles.celestialSparkle1} />
					<span aria-hidden="true" className={styles.celestialSparkle2} />
				</>
			) : null}
			<span className={styles.eyes}>
				<span />
				<span />
			</span>
			{theme === "cyber" ? (
				<span aria-hidden="true" className={styles.cyberEqBars}>
					<span />
					<span />
					<span />
					<span />
					<span />
				</span>
			) : null}
			{theme === "celestial" ? <span aria-hidden="true" className={styles.celestialSmile} /> : null}
		</>
	);
	if (onTap === undefined) {
		return (
			<div
				aria-label={label}
				className={`${styles.avatar} ${className}`}
				data-accent={look?.accent}
				data-state={state}
				data-theme={theme}
				role="img"
				style={{ ...(look?.style as CSSProperties | undefined), cursor: "default" }}
				{...data}
			>
				{inner}
			</div>
		);
	}
	return (
		<button
			aria-label={label}
			className={`${styles.avatar} ${className}`}
			data-accent={look?.accent}
			data-state={state}
			data-theme={theme}
			onClick={onTap}
			style={look?.style as CSSProperties | undefined}
			type="button"
			{...data}
		>
			{inner}
		</button>
	);
}
