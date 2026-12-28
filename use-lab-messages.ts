// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Lab-scoped localization hook (`en` | `de` | `es` | `ja`).
// When a lab has a configured `language` (e.g. "de", "es", "ja", "en"), EVERY component in that lab
// renders 100% in that language regardless of the browser's UI locale — guaranteeing zero DE/EN mixing.
// When `language` is omitted (e.g. LabList, HomeTile, LabMake), falls back to Pi Roam's `useMessages`.

import type { WorkspaceId } from "@earendil-works/pi-roam/v1";
import { useMessages, useThing } from "@earendil-works/pi-roam/v1/web";
import { useCallback, useMemo } from "react";
import { useRobotId } from "./client-utils.ts";
import { RobotKind } from "./contract.ts";
import {
	CATALOG,
	type EntryArgs,
	type MessageKey,
	normalizeLocale,
	type SupportedLocale,
	translateFor,
} from "./messages.ts";
import { messages } from "./plugin.ts";

export type LabTranslator = <K extends MessageKey>(key: K, ...args: EntryArgs<K>) => string;

function inferLocaleFromSave(saveLabel: string): SupportedLocale {
	if (saveLabel === CATALOG.de.save) return "de";
	if (saveLabel === CATALOG.es.save) return "es";
	if (saveLabel === CATALOG.ja.save) return "ja";
	return "en";
}

/** Resolves localized UI strings for a lab's configured language (`en`, `de`, `es`, `ja`), or Pi Roam's locale if omitted. */
export function useLabMessages(language?: string | null): {
	readonly t: LabTranslator;
	readonly locale: SupportedLocale;
} {
	const fallback = useMessages(messages);
	const hasExplicit = typeof language === "string" && language.trim() !== "";
	const locale = hasExplicit ? normalizeLocale(language) : inferLocaleFromSave(fallback.t("save"));
	// Always bind `t` to the primitive `locale` so hooks like `useMakeState` never hit React #185 re-render loops.
	const stableT = useCallback<LabTranslator>((key, ...args) => translateFor(locale, key, ...args), [locale]);
	return useMemo(() => ({ t: stableT, locale }), [stableT, locale]);
}

const ROBOT_LANG_READ = ["settings"] as const;

/** Reads the active lab's configured language from its Robot thing (used by embedded settings parts like SpeechSettings). */
export function useLabLanguage(workspace: WorkspaceId): string | undefined {
	const robotId = useRobotId(workspace);
	const hold = useThing(RobotKind, workspace, robotId, ROBOT_LANG_READ);
	return hold.kind === "ready" ? hold.held.data.settings.language : undefined;
}
