// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Arcade GameLab plugin identity and 4-language (EN, DE, ES, JA) message catalog handle.
// Keep templates in `messages.ts` so Pi Roam can inspect the plugin name cleanly.

import { plugin } from "@earendil-works/pi-roam/v1";
import { CATALOG } from "./messages.ts";

/** Namespace builder for every identifier in Arcade GameLab (`arcade.gamelab.<short>`). */
export const arcadePlugin = plugin("arcade.gamelab");

/** Localized messages (`en`, `de`, `es`, `ja`) in the plugin's namespace. */
export const messages = arcadePlugin.messages(CATALOG);
