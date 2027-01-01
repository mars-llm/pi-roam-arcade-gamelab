// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Unit tests for live background-builder subagent detection and stage extraction (`kid-builder-activity.ts`).

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import type { ConversationView } from "@earendil-works/pi-roam/v1/web";
import { classifyBuilderTool, extractBuilderLiveInfo, findActiveBuilders } from "../kid-builder-activity.ts";

describe("kid-builder-activity.ts", () => {
	it("maps Arcade GameLab tool names accurately to the 4 child-facing build stages", () => {
		assert.equal(classifyBuilderTool("arcade__gamelab__robot__read"), 0);
		assert.equal(classifyBuilderTool("arcade__gamelab__robot__list"), 0);
		assert.equal(classifyBuilderTool("arcade__gamelab__robot__assets"), 1);
		assert.equal(classifyBuilderTool("arcade__gamelab__robot__asset-packs"), 1);
		assert.equal(classifyBuilderTool("arcade__gamelab__studio__forge-sprite"), 1);
		assert.equal(classifyBuilderTool("arcade__gamelab__robot__make"), 2);
		assert.equal(classifyBuilderTool("arcade__gamelab__robot__edit"), 2);
		assert.equal(classifyBuilderTool("arcade__gamelab__robot__rewrite"), 2);
		assert.equal(classifyBuilderTool("arcade__gamelab__robot__open"), 3);
		assert.equal(classifyBuilderTool("arcade__gamelab__robot__errors"), 3);
		assert.equal(classifyBuilderTool("arcade__gamelab__studio__audit"), 3);
		assert.equal(classifyBuilderTool("unknown_tool"), null);
	});

	it("identifies busy background builder subagents while ignoring main chat and idle conversations", () => {
		const mainKey = "main" as ConversationKey;
		const b1 = "builder-astro-crew" as ConversationKey;
		const b2 = "builder-old" as ConversationKey;
		const rows = [
			{ conversation: mainKey, run: { kind: "busy" }, lastActivityAt: 100 },
			{ conversation: b1, run: { kind: "busy" }, lastActivityAt: 200 },
			{ conversation: b2, run: { kind: "idle" }, lastActivityAt: 150 },
		];
		const active = findActiveBuilders(rows, mainKey);
		assert.equal(active.length, 1);
		assert.equal(active[0]!.conversation, b1);
	});

	it("extracts monotonic live milestone stage, tool count, and active tool from ConversationView", () => {
		const view = {
			entries: [
				{
					id: 1,
					model: [
						{
							role: "assistant",
							content: [
								{ type: "toolCall", name: "arcade__gamelab__robot__assets" },
								{ type: "toolCall", name: "arcade__gamelab__robot__make" },
							],
						},
					],
				},
			],
			docs: {
				"pi.live": {
					tools: [{ name: "arcade__gamelab__robot__open", result: undefined }],
				},
			},
		} as unknown as ConversationView;

		const info = extractBuilderLiveInfo(view);
		assert.equal(info.stage, 3);
		assert.equal(info.toolCount, 3);
		assert.equal(info.activeTool, "arcade__gamelab__robot__open");

		// While assets search is in flight (before make), stage stays at 1 (art)
		const artView = {
			entries: [],
			docs: {
				"pi.live": {
					tools: [{ name: "arcade__gamelab__robot__assets", result: undefined }],
				},
			},
		} as unknown as ConversationView;
		const artInfo = extractBuilderLiveInfo(artView);
		assert.equal(artInfo.stage, 1);
		assert.equal(artInfo.activeTool, "arcade__gamelab__robot__assets");

		// Streaming tool call inside live generation (e.g., streaming large HTML into __make) advances stage immediately
		const streamingView = {
			entries: [],
			docs: {
				"pi.live": {
					generation: {
						message: {
							role: "assistant",
							content: [{ type: "toolCall", name: "arcade__gamelab__robot__make" }],
						},
					},
				},
			},
		} as unknown as ConversationView;
		const streamingInfo = extractBuilderLiveInfo(streamingView);
		assert.equal(streamingInfo.stage, 2);
		assert.equal(streamingInfo.toolCount, 1);
		assert.equal(streamingInfo.activeTool, "arcade__gamelab__robot__make");

		assert.deepEqual(extractBuilderLiveInfo(null), { stage: 0, toolCount: 0, activeTool: null });
	});
});
