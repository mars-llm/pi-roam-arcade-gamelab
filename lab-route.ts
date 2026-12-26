// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Route parser and formatter for Arcade GameLab app segments (`~games`, `~robot`, `~settings`, `~studio`, `~child`, `~game/<id>`).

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

export const MAIN: LabRoute = { kind: "main", tab: "chat" };
export const LAB_SETTINGS: LabRoute = { kind: "settings" };
export const LAB_STUDIO: LabRoute = { kind: "studio" };

export function tabRoute(tab: LabTab): LabRoute {
	return tab === "chat" ? MAIN : { kind: "main", tab };
}

const SINGLE_SEGMENT_ROUTES: Readonly<Record<string, LabRoute>> = {
	"~settings": LAB_SETTINGS,
	"~studio": LAB_STUDIO,
	"~child": { kind: "child" },
};

export const labRoute: RouteShape<LabRoute> = {
	parse(segments) {
		const head = segments[0];
		if (head !== undefined && Object.hasOwn(SINGLE_SEGMENT_ROUTES, head)) {
			return segments.length === 1 ? { value: SINGLE_SEGMENT_ROUTES[head]!, inner: [] } : undefined;
		}
		if (head === "~games" || head === "~robot") {
			return { value: tabRoute(head === "~games" ? "games" : "robot"), inner: segments.slice(1) };
		}
		if (head === "~game") {
			const gameId = segments[1];
			if (segments.length !== 2 || gameId === undefined || checkValue(GameId, gameId) !== undefined) {
				return undefined;
			}
			return { value: { kind: "game", game: gameId as GameId }, inner: [] };
		}
		return { value: MAIN, inner: segments };
	},
	format(route) {
		if (route.kind === "main") return route.tab === "chat" ? [] : [`~${route.tab}`];
		if (route.kind === "game") return ["~game", route.game];
		return [`~${route.kind}`];
	},
};

export type Route = AppProps<LabRoute>["route"];
export type LabAt = { readonly lab: WorkspaceId; readonly route: Route };
