// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Shared client-side utilities, hooks, and localized metadata for Arcade GameLab web views.

import { type Context, idOf, SIGN_IN_STORAGE, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { type Owned, useAction, useThings } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useEffectEvent, useState } from "react";
import { type RobotId, RobotKind, type ThemePreset, type Voices } from "./contract.ts";
import type { SupportedLocale } from "./messages.ts";

/** Reads the browser's Pi Roam sign-in token safely (returns empty string if storage is unavailable). */
export function readSignInToken(): string {
	try {
		return localStorage.getItem(SIGN_IN_STORAGE) ?? "";
	} catch {
		return "";
	}
}

/** Builds `Authorization: Bearer ...` headers when signed in (empty object otherwise). */
export function authHeaders(): Record<string, string> {
	const token = readSignInToken();
	return token ? { Authorization: `Bearer ${token}` } : {};
}

/** Resolves the first `RobotKind` thing ID inside `workspace` (`undefined` while loading or absent). */
export function useRobotId(workspace: WorkspaceId): RobotId | undefined {
	const things = useThings(workspace, { kind: RobotKind });
	return things.kind === "ready"
		? things.rows.map((row) => idOf(RobotKind, row)).find((id) => id !== undefined)
		: undefined;
}

/** Validates an optional child age input string (empty OR integer 1..18). */
export function isValidChildAge(text: string): boolean {
	const trimmed = text.trim();
	return trimmed === "" || (/^\d{1,2}$/.test(trimmed) && Number(trimmed) >= 1 && Number(trimmed) <= 18);
}

export const LANGUAGES = [
	{ value: "en", label: "English" },
	{ value: "de", label: "Deutsch" },
	{ value: "es", label: "Español" },
	{ value: "ja", label: "日本語" },
] as const;

export const LOCALE_SHORT_LABELS: Readonly<Record<SupportedLocale, string>> = {
	en: "EN",
	de: "DE",
	es: "ES",
	ja: "日本語",
};

export type ThemeMsgKey = "themeAuto" | "themeCyber" | "themeCelestial" | "themeClassic" | "themeForest" | "themeOcean";
export type ThemeTranslator = (key: ThemeMsgKey) => string;

export function themeLabel(t: ThemeTranslator, theme: ThemePreset): string {
	switch (theme) {
		case "cyber":
			return t("themeCyber");
		case "celestial":
			return t("themeCelestial");
		case "classic":
			return t("themeClassic");
		case "forest":
			return t("themeForest");
		case "ocean":
			return t("themeOcean");
		default:
			return t("themeAuto");
	}
}

export function themeOptions(t: ThemeTranslator) {
	return [
		{ value: "auto" as ThemePreset, label: t("themeAuto") },
		{ value: "cyber" as ThemePreset, label: t("themeCyber") },
		{ value: "celestial" as ThemePreset, label: t("themeCelestial") },
		{ value: "classic" as ThemePreset, label: t("themeClassic") },
		{ value: "forest" as ThemePreset, label: t("themeForest") },
		{ value: "ocean" as ThemePreset, label: t("themeOcean") },
	];
}

/** Shared hook to fetch the speech service's voice catalog cleanly whenever `owner`, `enabled`, or `cacheKey` change. */
export function useVoiceCatalog<O extends Owned>(
	owner: O | undefined,
	enabled: boolean,
	load: (owner: O, ctx: Context) => Promise<Voices | null>,
	cacheKey?: string | number,
): Voices | null | undefined {
	const [voices, setVoices] = useState<Voices | null | undefined>(undefined);
	const action = useAction(owner);
	const run = useEffectEvent(action.overlap);
	const fetchCatalog = useEffectEvent(load);
	useEffect(() => {
		void cacheKey;
		if (owner === undefined || !enabled) {
			setVoices(null);
			return;
		}
		let gone = false;
		setVoices(undefined);
		void run((ctx) => fetchCatalog(owner, ctx)).then((answer) => {
			if (!gone) setVoices(answer.kind === "done" ? answer.value : null);
		});
		return () => {
			gone = true;
		};
	}, [owner, enabled, cacheKey]);
	return voices;
}
