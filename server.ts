// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Unified server facet entrypoint for Arcade GameLab (`arcade.gamelab`).
// All backend domains live in cohesive modules under `store/` and `server/`.

import { defineFacet } from "@earendil-works/pi-roam/v1";
import { serveSamples } from "./sample.ts";
import { serveScheduler } from "./server/automation.ts";
import { serveHttpRoutes } from "./server/http-routes.ts";
import { serveStudioThing } from "./server/thing-studio.ts";
import { serveLabThings } from "./server/things-lab.ts";
import { serveStore } from "./store.ts";
import { serveVoice } from "./voice.ts";

export default defineFacet((host) => {
	const watchdogs = new Set<ReturnType<typeof setTimeout>>();
	const automationState = { disposed: false };

	serveStore(host);
	serveLabThings(host);
	serveStudioThing(host, watchdogs, automationState);
	serveHttpRoutes(host);
	serveScheduler(host, watchdogs, automationState);
	serveVoice(host);
	serveSamples(host);
});
