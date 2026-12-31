// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Voice choice list with instant sample preview via `SAMPLE_PATH`.

import { reportError, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { CheckIcon, ChoiceRow, RowHeading, RowList } from "@earendil-works/pi-roam/v1/web";
import { useEffect } from "react";
import { authHeaders } from "./client-utils.ts";
import { SAMPLE_PATH, type VoiceChoice, type Voices } from "./contract.ts";
import { useLabMessages } from "./use-lab-messages.ts";

const primaryLang = (tag: string): string => tag.trim().toLowerCase().split(/[-_]/)[0] ?? "";

export type SampleFrom = { readonly workspace: WorkspaceId; readonly kind: "robot" | "speech"; readonly thing: string };

let playing:
	| {
			readonly context: AudioContext;
			readonly source?: AudioBufferSourceNode;
			readonly controller: AbortController;
	  }
	| undefined;

export function playSample(from: SampleFrom, choice: VoiceChoice, language: string): void {
	stopSample();
	const context = new AudioContext();
	// Resume synchronously inside the user gesture so Safari/iOS does not stall sample playback.
	void context.resume().catch(() => {});
	const controller = new AbortController();
	const query = new URLSearchParams({
		engine: choice.engine,
		voice: choice.voice,
		speed: String(choice.speed),
		language,
	});
	playing = { context, controller };
	fetch(`${SAMPLE_PATH}/${from.workspace}/${from.kind}/${from.thing}?${query}`, {
		headers: authHeaders(),
		signal: controller.signal,
	})
		.then(async (reply) => {
			if (!reply.ok) throw new Error(`HTTP ${reply.status}`);
			const buffer = await context.decodeAudioData(await reply.arrayBuffer());
			if (playing?.context !== context) {
				if (context.state !== "closed") void context.close().catch(() => {});
				return;
			}
			if (context.state !== "running") await context.resume().catch(() => {});
			if (playing?.context !== context) {
				if (context.state !== "closed") void context.close().catch(() => {});
				return;
			}
			const source = context.createBufferSource();
			source.buffer = buffer;
			source.connect(context.destination);
			source.onended = () => {
				if (playing?.source === source) stopSample();
			};
			playing = { context, source, controller };
			source.start();
		})
		.catch((error: unknown) => {
			if (playing?.context === context) playing = undefined;
			if (context.state !== "closed") void context.close().catch(() => {});
			if (!controller.signal.aborted) reportError("arcade.gamelab: voice sample", error);
		});
}

export function stopSample(): void {
	const was = playing;
	playing = undefined;
	if (was === undefined) return;
	was.controller.abort();
	try {
		was.source?.stop();
	} catch {}
	if (was.context.state !== "closed") void was.context.close().catch(() => {});
}

export function VoiceList({
	voices,
	language,
	speed,
	from,
	selected,
	onSelect,
}: {
	readonly voices: Voices;
	readonly language: string | undefined;
	readonly speed: number;
	readonly from: SampleFrom;
	readonly selected?: VoiceChoice | null;
	readonly onSelect?: (choice: VoiceChoice | null) => void;
}) {
	const { t } = useLabMessages(language);
	useEffect(() => () => stopSample(), []);
	const sampleLanguage = language ?? "en";
	const langBase = language ? primaryLang(language) : undefined;
	const matchedEngines = voices.engines.filter(
		(engine) =>
			langBase === undefined ||
			langBase === "" ||
			engine.languages.length === 0 ||
			engine.languages.some((each) => primaryLang(each.id) === langBase),
	);
	const engines = matchedEngines.length > 0 ? matchedEngines : voices.engines;
	const mark = (on: boolean) => (on ? <CheckIcon /> : null);
	return (
		<div data-voice-list="">
			{onSelect === undefined ? null : (
				<RowList>
					<ChoiceRow
						current={selected === null || selected === undefined}
						data={{ "data-voice-row": "" }}
						end={mark(selected === null || selected === undefined)}
						Icon={undefined}
						name={t("voiceDefault")}
						onChoose={() => {
							stopSample();
							onSelect(null);
						}}
					/>
				</RowList>
			)}
			{engines.map((engine) => (
				<div key={engine.id}>
					<RowHeading>{engine.name}</RowHeading>
					<RowList>
						{engine.voices.map((voice) => {
							const choice = { engine: engine.id, voice: voice.id, speed };
							const chosen = selected?.engine === engine.id && selected.voice === voice.id;
							return (
								<ChoiceRow
									current={onSelect !== undefined && chosen}
									data={{ "data-voice-row": voice.id }}
									end={mark(onSelect !== undefined && chosen)}
									Icon={undefined}
									key={voice.id}
									name={voice.name}
									onChoose={() => {
										onSelect?.(choice);
										playSample(from, choice, sampleLanguage);
									}}
								/>
							);
						})}
					</RowList>
				</div>
			))}
		</div>
	);
}
