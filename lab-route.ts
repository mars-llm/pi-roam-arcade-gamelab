// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// App route parsing and formatting for Arcade GameLab (`~games`, `~robot`, `~settings`, `~child`, `~game/<id>`).

import { checkValue, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { AppProps, RouteShape } from "@earendil-works/pi-roam/v1/web";
import { GameId } from "./contract.ts";

export type LabTab = "chat" | "games" | "robot";

export type LabRoute =
	| { readonly kind: "main"; readonly tab: LabTab }
	| { readonly kind: "settings" }
	| { readonly kind: "studio" }
	| { readonly kind: "child" }
	| { readonly kind: "game"; readonly game: GameId };

export const LAB_SETTINGS: LabRoute = { kind: "settings" };
export const LAB_STUDIO: LabRoute = { kind: "studio" };
export const MAIN: LabRoute = { kind: "main", tab: "chat" };

export function tabRoute(tab: LabTab): LabRoute {
	return tab === "chat" ? MAIN : { kind: "main", tab };
}

export const labRoute: RouteShape<LabRoute> = {
	parse: (segments) => {
		const [first, id, ...rest] = segments;
		if (first === "~settings") return segments.length === 1 ? { value: LAB_SETTINGS, inner: [] } : undefined;
		if (first === "~studio") return segments.length === 1 ? { value: LAB_STUDIO, inner: [] } : undefined;
		if (first === "~child") return segments.length === 1 ? { value: { kind: "child" }, inner: [] } : undefined;
		if (first === "~games" || first === "~robot") {
			return { value: tabRoute(first === "~games" ? "games" : "robot"), inner: segments.slice(1) };
		}
		if (first === "~game") {
			return id === undefined || checkValue(GameId, id) !== undefined || rest.length > 0
				? undefined
				: { value: { kind: "game", game: id as GameId }, inner: [] };
		}
		return { value: MAIN, inner: segments };
	},
	format: (value) => {
		switch (value.kind) {
			case "main":
				return value.tab === "chat" ? [] : [`~${value.tab}`];
			case "game":
				return ["~game", value.game];
			default:
				return [`~${value.kind}`];
		}
	},
};

export type Route = AppProps<LabRoute>["route"];
export type LabAt = { readonly lab: WorkspaceId; readonly route: Route };
