// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Shared held-thing read lists and capability types for Arcade GameLab web views.

import type { Access, Held } from "@earendil-works/pi-roam/v1/web";
import type { RobotKind, StudioKind } from "./contract.ts";

export const ROBOT_NO_READ = [] as const;
export const ROBOT_SETTINGS_READ = ["settings"] as const;
export const ROBOT_SHELL_READ = ["settings", "session"] as const;
export const ROBOT_PARENT_READ = ["settings", "session", "games", "showing"] as const;
export type RobotParentHeld = Held<typeof RobotKind.contract, typeof ROBOT_PARENT_READ>;

export const ROBOT_READ = ["settings", "voiceProfile", "session", "games", "showing", "speechReady"] as const;
export type RobotHeld = Held<typeof RobotKind.contract, typeof ROBOT_READ>;

export const STUDIO_KID_READ = ["settings", "dailyQuotas", "ideas", "upgrades", "surprises"] as const;
export type StudioKidHeld = Held<typeof StudioKind.contract, typeof STUDIO_KID_READ>;

export const STUDIO_PARENT_READ = ["settings", "dailyQuotas", "upgrades", "preferences"] as const;
export type StudioParentHeld = Held<typeof StudioKind.contract, typeof STUDIO_PARENT_READ>;

export const STUDIO_HEALTH_READ = ["health"] as const;

export type Play = Access<typeof RobotKind.contract, "play">;
export type Configure = Access<typeof RobotKind.contract, "configure">;
