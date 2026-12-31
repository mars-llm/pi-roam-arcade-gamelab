// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Robot Settings part: child name, age, language, robot name, optional TTS pronunciation override,
// theme preset, daily new-game limit override, optional voice + speed + listen pause, and allowed CDN sources.

import { Button } from "@earendil-works/elanor-react";
import { checkValue, idOf } from "@earendil-works/pi-roam/v1";
import {
	ErrorLine,
	PickRow,
	RowList,
	SheetFrame,
	type ThingSettingsProps,
	useAction,
	useSheet,
	useThing,
	useThings,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { useEffect, useState } from "react";
import { AutosaveRow } from "./autosave-row.tsx";
import { isValidChildAge, LANGUAGES, themeOptions, useVoiceCatalog } from "./client-utils.ts";
import {
	type RobotKind,
	SourceHost,
	SpeechKind,
	type SttEngineChoice,
	type ThemePreset,
	type TtsQualityPreset,
	type VoiceChoice,
	type VoiceResponseSpeed,
} from "./contract.ts";
import styles from "./parent-lab.module.css";
import { SETTINGS_READ as SPEECH_SETTINGS_READ, SPEECH_UPDATED_EVENT } from "./speech-parts.tsx";
import { useLabMessages } from "./use-lab-messages.ts";
import { stopSample, VoiceList } from "./voice-list.tsx";

const SPEEDS = [
	{ value: "0.75", label: "0.75×" },
	{ value: "0.9", label: "0.9×" },
	{ value: "1", label: "1×" },
	{ value: "1.05", label: "1.05×" },
	{ value: "1.15", label: "1.15×" },
	{ value: "1.3", label: "1.3×" },
] as const;

const PAUSES = [
	{ value: "0.5", label: "0.5 s" },
	{ value: "0.65", label: "0.65 s" },
	{ value: "0.8", label: "0.8 s" },
	{ value: "1", label: "1.0 s" },
	{ value: "1.25", label: "1.25 s" },
	{ value: "1.5", label: "1.5 s" },
	{ value: "1.8", label: "1.8 s" },
] as const;

export const SETTINGS_READ = ["settings", "voiceProfile", "speechReady"] as const;

export function RobotSettings({
	workspace,
	thing,
	held,
	readOnly,
}: ThingSettingsProps<typeof RobotKind, typeof SETTINGS_READ>) {
	const sheet = useSheet();
	const configure = readOnly ? undefined : held.can.configure;
	const action = useAction(configure);
	const { settings, voiceProfile, speechReady } = held.data;
	const { t } = useLabMessages(settings.language);
	const [voiceRefreshSeq, setVoiceRefreshSeq] = useState(0);
	const speeches = useThings(workspace, { kind: SpeechKind });
	const speechId =
		speeches.kind === "ready"
			? speeches.rows.map((row) => idOf(SpeechKind, row)).find((id) => id !== undefined)
			: undefined;
	const speechHold = useThing(SpeechKind, workspace, speechId, SPEECH_SETTINGS_READ);
	useEffect(() => {
		const onUpdated = (event: Event) => {
			const detail = (event as CustomEvent<string>).detail;
			if (detail === workspace) setVoiceRefreshSeq((n) => n + 1);
		};
		window.addEventListener(SPEECH_UPDATED_EVENT, onUpdated);
		return () => window.removeEventListener(SPEECH_UPDATED_EVENT, onUpdated);
	}, [workspace]);
	const speechKey =
		speechHold.kind === "ready"
			? `${speechHold.held.data.url}:${String(speechHold.held.data.tokenSet)}`
			: String(speechReady);
	const voices = useVoiceCatalog(
		configure,
		speechReady,
		(c, ctx) => c.voices({}, ctx),
		`${speechKey}:${voiceRefreshSeq}`,
	);
	const [sourcesDraft, setSourcesDraft] = useState(settings.sources.join("\n"));
	const [sourcesError, setSourcesError] = useState<string | undefined>();

	const limitOptions = [
		{ value: "inherit", label: t("dailyLimitInherit") },
		{ value: "0", label: t("dailyLimitUnlimited") },
		{ value: "1", label: "1" },
		{ value: "2", label: "2" },
		{ value: "3", label: "3" },
		{ value: "5", label: "5" },
		{ value: "10", label: "10" },
	];

	const limitValue = settings.dailyNewGamesLimit === null ? "inherit" : String(settings.dailyNewGamesLimit);
	const voiceLabel =
		settings.voice === null ? t("voiceDefault") : `${settings.voice.voice} (${settings.voice.engine})`;

	const saveSources = () => {
		if (!configure) return;
		const lines = sourcesDraft
			.split(/\r?\n/)
			.map((l) => l.trim().toLowerCase())
			.filter(Boolean);
		for (const host of lines) {
			if (checkValue(SourceHost, host) !== undefined) {
				setSourcesError(t("sourcesInvalid", host));
				return;
			}
		}
		setSourcesError(undefined);
		void action
			.run((ctx) => configure.setSettings({ sources: lines }, ctx))
			.then((res) => {
				if (res.kind === "done") sheet.close();
			});
	};

	return (
		<>
			<RowList data={{ "data-robot-settings": "" }}>
				<AutosaveRow
					check={(text) => (text.trim() === "" ? t("requiredField") : undefined)}
					data={{ "data-robot-child": "" }}
					label={t("child")}
					language={settings.language}
					of={configure}
					save={configure && ((child, ctx) => configure.setSettings({ child }, ctx))}
					value={settings.child}
				/>
				<AutosaveRow
					check={(text) => (isValidChildAge(text) ? undefined : t("ageInvalid"))}
					data={{ "data-robot-age": "" }}
					label={t("age")}
					language={settings.language}
					of={configure}
					save={configure && ((age, ctx) => configure.setSettings({ age: age === "" ? 0 : Number(age) }, ctx))}
					value={settings.age > 0 ? String(settings.age) : ""}
				/>
				<PickRow
					label={t("language")}
					onPick={
						configure
							? (language) => void action.overlap((ctx) => configure.setSettings({ language }, ctx))
							: undefined
					}
					options={LANGUAGES}
					value={settings.language}
				/>
				<AutosaveRow
					check={(text) => (text.trim() === "" ? t("requiredField") : undefined)}
					data={{ "data-robot-name": "" }}
					label={t("robot")}
					language={settings.language}
					of={configure}
					save={configure && ((robot, ctx) => configure.setSettings({ robot }, ctx))}
					value={settings.robot}
				/>
				<AutosaveRow
					data={{ "data-robot-spoken-name": "" }}
					description={t("spokenRobotNameDesc")}
					label={t("spokenRobotName")}
					language={settings.language}
					of={configure}
					save={configure && ((spokenRobotName, ctx) => configure.setSettings({ spokenRobotName }, ctx))}
					value={settings.spokenRobotName}
				/>
				<PickRow
					label={t("theme")}
					onPick={
						configure
							? (theme) =>
									void action.overlap((ctx) => configure.setSettings({ theme: theme as ThemePreset }, ctx))
							: undefined
					}
					options={themeOptions(t)}
					value={settings.theme}
				/>
				<PickRow
					label={t("dailyLimitOverride")}
					onPick={
						configure
							? (val) =>
									void action.overlap((ctx) =>
										configure.setSettings(
											{ dailyNewGamesLimit: val === "inherit" ? null : Number(val) },
											ctx,
										),
									)
							: undefined
					}
					options={limitOptions}
					value={limitValue}
				/>
				{speechReady ? (
					<>
						<ValueRow
							data={{ "data-robot-voice": "" }}
							label={t("voice")}
							onChoose={
								configure
									? voices
										? () => sheet.open("voice")
										: voices === null
											? () => setVoiceRefreshSeq((n) => n + 1)
											: undefined
									: undefined
							}
							value={voices === undefined ? "…" : voices === null ? t("voicesNone") : voiceLabel}
						/>
						{settings.voice !== null ? (
							<PickRow
								label={t("speed")}
								onPick={
									configure
										? (speed) => {
												const cur = settings.voice;
												if (cur === null) return;
												const next: VoiceChoice = { ...cur, speed: Number(speed) };
												void action.overlap((ctx) => configure.setSettings({ voice: next }, ctx));
											}
										: undefined
								}
								options={SPEEDS}
								value={String(settings.voice.speed)}
							/>
						) : null}
						<PickRow
							label={t("listenPause")}
							onPick={
								configure
									? (p) =>
											void action.overlap((ctx) => configure.setSettings({ listenPauseSec: Number(p) }, ctx))
									: undefined
							}
							options={PAUSES}
							value={String(settings.listenPauseSec)}
						/>
						<PickRow
							label={t("voiceResponseSpeed")}
							onPick={
								configure
									? (mode) =>
											void action.overlap((ctx) =>
												configure.setVoiceProfile({ responseSpeed: mode as VoiceResponseSpeed }, ctx),
											)
									: undefined
							}
							options={[
								{ value: "sentence", label: t("voiceResponseSentence") },
								{ value: "balanced", label: t("voiceResponseBalanced") },
								{ value: "fast", label: t("voiceResponseFast") },
							]}
							value={voiceProfile.responseSpeed}
						/>
						<PickRow
							label={t("sttEngine")}
							onPick={
								configure
									? (engine) =>
											void action.overlap((ctx) =>
												configure.setVoiceProfile({ sttEngine: engine as SttEngineChoice }, ctx),
											)
									: undefined
							}
							options={[
								{ value: "auto", label: t("sttEngineAuto") },
								{ value: "tinyasr", label: t("sttEngineTinyAsr") },
								{ value: "parakeet", label: t("sttEngineParakeet") },
							]}
							value={voiceProfile.sttEngine}
						/>
						<PickRow
							label={t("ttsQuality")}
							onPick={
								configure
									? (quality) =>
											void action.overlap((ctx) =>
												configure.setVoiceProfile({ ttsQuality: quality as TtsQualityPreset }, ctx),
											)
									: undefined
							}
							options={[
								{ value: "high", label: t("ttsQualityHigh") },
								{ value: "balanced", label: t("ttsQualityBalanced") },
								{ value: "fast", label: t("ttsQualityFast") },
							]}
							value={voiceProfile.ttsQuality}
						/>
						<PickRow
							label={t("instantReactions")}
							onPick={
								configure
									? (val) =>
											void action.overlap((ctx) =>
												configure.setVoiceProfile({ instantReactions: val === "on" }, ctx),
											)
									: undefined
							}
							options={[
								{ value: "off", label: t("instantReactionsOff") },
								{ value: "on", label: t("instantReactionsOn") },
							]}
							value={voiceProfile.instantReactions ? "on" : "off"}
						/>
					</>
				) : null}
				<ValueRow
					data={{ "data-robot-sources": "" }}
					description={t("sourcesNote")}
					label={t("sources")}
					onChoose={
						configure
							? () => {
									setSourcesDraft(settings.sources.join("\n"));
									setSourcesError(undefined);
									sheet.open("sources");
								}
							: undefined
					}
					value={settings.sources.length === 0 ? "—" : String(settings.sources.length)}
				/>
			</RowList>
			{action.error === undefined ? null : <ErrorLine text={action.error} />}

			{voices && sheet.isOpen("voice") ? (
				<SheetFrame
					onClose={() => {
						stopSample();
						sheet.close();
					}}
					title={t("voice")}
				>
					<VoiceList
						from={{ workspace, kind: "robot", thing }}
						language={settings.language}
						onSelect={(voice) => {
							if (configure) void action.overlap((ctx) => configure.setSettings({ voice }, ctx));
						}}
						selected={settings.voice}
						speed={settings.voice?.speed ?? 1}
						voices={voices}
					/>
				</SheetFrame>
			) : null}

			{sheet.isOpen("sources") ? (
				<SheetFrame onClose={() => sheet.close()} title={t("sources")}>
					<div className={styles.sourcesSheet}>
						<textarea
							aria-label={t("sources")}
							className={styles.sourcesTextarea}
							onChange={(e) => setSourcesDraft(e.currentTarget.value)}
							placeholder={t("sourcesEdit")}
							rows={6}
							value={sourcesDraft}
						/>
						{sourcesError ? <ErrorLine text={sourcesError} /> : null}
						<Button disabled={action.pending} hierarchy="primary" onClick={saveSources}>
							{t("save")}
						</Button>
					</div>
				</SheetFrame>
			) : null}
		</>
	);
}
