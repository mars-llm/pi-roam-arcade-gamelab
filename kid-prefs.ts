// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Shared preferences, localStorage helpers, and document/PWA branding hooks for KidView.

import { useAction } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { GameId, LabSettings } from "./contract.ts";
import { formatLabTitle } from "./messages.ts";
import type { Play } from "./robot-held.ts";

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

/** Updates `document.title` and sets a signed per-lab PWA manifest link without leaking query tokens or causing 401s. */
export function useKidBranding(play: Play, child: string, language: string): void {
	const action = useAction(play);
	const run = useEffectEvent(action.overlap);
	useEffect(() => {
		const prevTitle = document.title;
		document.title = formatLabTitle(child, language);
		const existing = document.querySelector<HTMLLinkElement>("link[rel='manifest']");
		const prevManifest = existing?.getAttribute("href") ?? null;
		const prevCrossOrigin = existing?.getAttribute("crossorigin") ?? null;
		let manifestEl: HTMLLinkElement | null = null;
		let created = false;
		let gone = false;

		// Whitelist ONLY pathname + `app` query param so invite/session query params are never baked into start_url.
		const appParam = new URLSearchParams(window.location.search).get("app");
		const safeStart = appParam
			? `${window.location.pathname}?app=${encodeURIComponent(appParam)}`
			: window.location.pathname;

		void run((ctx) => play.manifestUrl({ start: safeStart }, ctx)).then((res) => {
			if (gone || res.kind !== "done" || !res.value.url) return;
			const target = existing ?? document.createElement("link");
			created = existing === null;
			manifestEl = target;
			if (created) {
				target.rel = "manifest";
				document.head.appendChild(target);
			}
			target.removeAttribute("crossorigin");
			target.setAttribute("href", res.value.url);
		});

		return () => {
			gone = true;
			document.title = prevTitle;
			if (manifestEl !== null) {
				if (created) {
					manifestEl.remove();
				} else {
					if (prevManifest !== null) manifestEl.setAttribute("href", prevManifest);
					if (prevCrossOrigin !== null) manifestEl.setAttribute("crossorigin", prevCrossOrigin);
					else manifestEl.removeAttribute("crossorigin");
				}
			}
		};
	}, [play, child, language]);
}
