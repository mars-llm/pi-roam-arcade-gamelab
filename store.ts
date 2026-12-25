// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Thin entrypoint for the persistent Chord SQLite store (`ArcadeStore`) of Arcade GameLab (`arcade.gamelab`).
// Schema, live queries, robot/game mutations, and studio/learning mutations live cleanly under `store/`.

import type { FacetHost, PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { buildStoreHelpers, buildStoreQueries, openStoreTables } from "./store/mappers.ts";
import { buildRobotGameMethods } from "./store/robots-games.ts";
import { ArcadeStore } from "./store/schema.ts";
import { buildStudioMethods } from "./store/studio.ts";

export { ArcadeStore };

export function serveStore(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(ArcadeStore, (_params, self) => {
		const tables = openStoreTables(self);
		const helpers = buildStoreHelpers(tables);
		return {
			...buildStoreQueries(self, tables),
			...buildRobotGameMethods(self, tables, helpers),
			...buildStudioMethods(self, tables, helpers),
		};
	});
}
