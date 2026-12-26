// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Shared preferences, localStorage helpers, and document/PWA branding hooks for KidView.

import type { WorkspaceId } from "@earendil-works/pi-roam/v1";
import { useEffect, useRef, useState } from "react";
import { type GameId, type LabSettings, MANIFEST_PATH, type RobotId } from "./contract.ts";
import { formatLabTitle } from "./messages.ts";

export type KidPrefs = { readonly speechOutput: boolean; readonly typingMode: boolean };
export type KidToast = { readonly text: string; readonly undoLabel?: string; readonly onUndo?: () => void };
export type VoiceActionsHandle = { surprise: () => void; unlock: () => void };

export function loadPrefs(key: string): KidPrefs {
	try {
		const raw = localStorage.getItem(key);
		if (raw) {
			const parsed = JSON.parse(raw) as Partial<KidPrefs>;
			return {
				speechOutput: typeof parsed.speechOutput === "boolean" ? parsed.speechOutput : true,
				typingMode: typeof parsed.typingMode === "boolean" ? parsed.typingMode : false,
			};
		}
	} catch {}
	return { speechOutput: true, typingMode: false };
}

export function loadHidden(key: string): readonly string[] {
	try {
		const raw = localStorage.getItem(key);
		const parsed = raw ? JSON.parse(raw) : [];
		return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
	} catch {
		return [];
	}
}

export function useUpdated(showing: GameId | null, updatedAt: number | undefined): boolean {
	const [updated, setUpdated] = useState(false);
	const prev = useRef<{ game: GameId | null; at: number | undefined }>({ game: showing, at: updatedAt });
	useEffect(() => {
		const p = prev.current;
		prev.current = { game: showing, at: updatedAt };
		if (
			showing !== null &&
			p.game === showing &&
			p.at !== undefined &&
			updatedAt !== undefined &&
			updatedAt !== p.at
		) {
			setUpdated(true);
			const id = window.setTimeout(() => setUpdated(false), 3000);
			return () => window.clearTimeout(id);
		}
		setUpdated(false);
	}, [showing, updatedAt]);
	return updated;
}

export function kidAppTitle(settings: Pick<LabSettings, "child" | "language">): string {
	return formatLabTitle(settings.child, settings.language);
}

/** Updates `document.title` and the PWA manifest link with narrow primitive dependencies. */
export function useKidBranding(lab: WorkspaceId, robot: RobotId, child: string, language: string): void {
	useEffect(() => {
		const prevTitle = document.title;
		document.title = formatLabTitle(child, language);
		const existing = document.querySelector<HTMLLinkElement>("link[rel='manifest']");
		const manifestEl = existing ?? document.createElement("link");
		const created = existing === null;
		const prevManifest = existing?.getAttribute("href") ?? null;
		const prevCrossOrigin = existing?.getAttribute("crossorigin") ?? null;
		if (created) {
			manifestEl.rel = "manifest";
			document.head.appendChild(manifestEl);
		}
		manifestEl.setAttribute("crossorigin", "use-credentials");
		const startPath = `${window.location.pathname}${window.location.search}`;
		manifestEl.setAttribute("href", `${MANIFEST_PATH}/${lab}/${robot}?start=${encodeURIComponent(startPath)}`);
		return () => {
			document.title = prevTitle;
			if (created) {
				manifestEl.remove();
			} else {
				if (prevManifest !== null) manifestEl.setAttribute("href", prevManifest);
				if (prevCrossOrigin !== null) manifestEl.setAttribute("crossorigin", prevCrossOrigin);
				else manifestEl.removeAttribute("crossorigin");
			}
		};
	}, [lab, robot, child, language]);
}
