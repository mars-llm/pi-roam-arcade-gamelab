// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Extracts committed and streaming assistant replies from a Pi Roam ConversationView.

import type { AssistantMessage, ConversationView } from "@earendil-works/pi-roam/v1/web";

export type Answer = {
	readonly key: string;
	readonly text: string;
	readonly done: boolean;
	readonly closed: boolean;
	readonly entry?: number;
};

function extractAnswer(msg: AssistantMessage, done: boolean, entry?: number): Answer {
	const textParts = msg.content.filter((part) => part.type === "text");
	const lastPart = msg.content.at(-1);
	return {
		key: String(msg.timestamp),
		text: textParts.map((part) => part.text).join("\n"),
		done,
		closed: textParts.length > 0 && lastPart?.type !== "text",
		...(entry === undefined ? {} : { entry }),
	};
}

/** Returns all committed assistant replies in order, plus the active streaming reply when present. */
export function responses(view: ConversationView): Answer[] {
	const list: Answer[] = [];
	for (const entry of view.entries) {
		const first = entry.model?.[0];
		if (first?.role === "assistant") {
			list.push(extractAnswer(first, true, entry.id));
		}
	}
	const live = view.docs["pi.live"] as { readonly generation?: { readonly message?: AssistantMessage } } | undefined;
	const streaming = live?.generation?.message;
	if (streaming?.role === "assistant") {
		list.push(extractAnswer(streaming, false));
	}
	return list;
}
