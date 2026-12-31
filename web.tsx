// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Web facet entry point for Arcade GameLab (`arcade.gamelab`).

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import {
	AutoAwesomeIcon,
	appView,
	CloudIcon,
	PluginTexts,
	SmartToyIcon,
	thingPage,
	workspacePage,
} from "@earendil-works/pi-roam/v1/web";
import { homePart } from "@earendil-works/pi-roam/v1/web/home";
import { Lab, LabApp, RobotKind, SpeechKind, StudioKind, StudioView } from "./contract.ts";
import { HomeTile } from "./home-tile.tsx";
import { LabAppView } from "./lab-app.tsx";
import { LabMake } from "./lab-make.tsx";
import { LAB_SETTINGS, labRoute } from "./lab-route.ts";
import { CATALOG } from "./messages.ts";
import { arcadePlugin, messages } from "./plugin.ts";
import { SETTINGS_READ as ROBOT_SETTINGS_READ, RobotSettings } from "./robot-settings.tsx";
import { SETTINGS_READ as SPEECH_SETTINGS_READ, SpeechSettings } from "./speech-parts.tsx";
import { STUDIO_VIEW_READ, StudioScreen } from "./studio-view.tsx";

export default defineFacet((_host, self) => {
	self.contribute(PluginTexts, [
		{
			locale: "en",
			plugins: {
				[arcadePlugin.name]: {
					title: CATALOG.en.pluginTitle,
					description: CATALOG.en.pluginDescription,
				},
			},
		},
		{
			locale: "de",
			plugins: {
				[arcadePlugin.name]: {
					title: CATALOG.de.pluginTitle,
					description: CATALOG.de.pluginDescription,
				},
			},
		},
		{
			locale: "es",
			plugins: {
				[arcadePlugin.name]: {
					title: CATALOG.es.pluginTitle,
					description: CATALOG.es.pluginDescription,
				},
			},
		},
		{
			locale: "ja",
			plugins: {
				[arcadePlugin.name]: {
					title: CATALOG.ja.pluginTitle,
					description: CATALOG.ja.pluginDescription,
				},
			},
		},
	]);
	workspacePage(self, Lab, { title: messages.message("lab"), icon: SmartToyIcon, make: { component: LabMake } });
	thingPage(self, RobotKind, {
		title: messages.message("labThing"),
		icon: SmartToyIcon,
		views: [],
		settings: { component: RobotSettings, read: ROBOT_SETTINGS_READ },
	});
	thingPage(self, SpeechKind, {
		title: messages.message("speech"),
		icon: CloudIcon,
		views: [],
		settings: { component: SpeechSettings, read: SPEECH_SETTINGS_READ },
	});
	thingPage(self, StudioKind, {
		title: messages.message("studio"),
		icon: AutoAwesomeIcon,
		views: [
			{
				id: StudioView,
				title: messages.message("studio"),
				area: "main",
				component: StudioScreen,
				read: STUDIO_VIEW_READ,
			},
		],
	});
	appView(self, {
		id: LabApp,
		title: messages.message("app"),
		icon: SmartToyIcon,
		component: LabAppView,
		route: labRoute,
		settingsPiece: LAB_SETTINGS,
		chrome: "app",
	});
	homePart(self, { slot: "tile", part: "arcade.gamelab.tile", component: HomeTile });
	self.contribute(Translations, messages.translations);
});
