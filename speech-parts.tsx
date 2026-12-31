// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Optional speech-service form rows and Thing Settings panel for Arcade GameLab.
// An empty speech URL is valid and the default so new labs start in zero-sidecar typing mode.

import {
	InputRow,
	RowList,
	SheetFrame,
	type ThingSettingsProps,
	useAction,
	useHeld,
	useMessages,
	useSheet,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { useEffect, useEffectEvent, useMemo, useState } from "react";
import { AutosaveRow } from "./autosave-row.tsx";
import { useVoiceCatalog } from "./client-utils.ts";
import { DEFAULT_SPEECH_URL, SpeechAttempts, type SpeechKind } from "./contract.ts";
import { messages } from "./plugin.ts";
import { useLabLanguage, useLabMessages } from "./use-lab-messages.ts";
import { stopSample, VoiceList } from "./voice-list.tsx";

export const ADDRESS = /^(|https?:\/\/[^\s/]+(\/\S*)?)$/;
export const SETTINGS_READ = ["url", "tokenSet"] as const;

export type SpeechEntry = { readonly url: string; readonly token: string };
export const SPEECH_ENTRY: SpeechEntry = { url: DEFAULT_SPEECH_URL, token: "" };

export type SpeechMakeState =
	| { readonly kind: "ready"; readonly input: { readonly speechUrl: string; readonly speechAttempt?: string } }
	| { readonly kind: "missing"; readonly line: string }
	| { readonly kind: "waiting" };

type TokenStageResult =
	| { readonly kind: "waiting" }
	| { readonly kind: "staged"; readonly attempt: string }
	| { readonly kind: "failed"; readonly error: string };

const EMPTY_PARAMS = {};
const EMPTY_READ = [] as const;
const VOICE_SHEET_KEY = "voices";
const STAGE_DEBOUNCE_MS = 300;
const WAITING_STAGE: TokenStageResult = { kind: "waiting" };

const cleanSpeechUrl = (raw: string): string => raw.trim().replace(/\/+$/, "");

function useTokenStaging(token: string): TokenStageResult {
	const hold = useHeld(SpeechAttempts, EMPTY_PARAMS, EMPTY_READ);
	const service = hold.kind === "ready" ? hold.held.plain : undefined;
	const job = useMemo(() => (service && token !== "" ? { service, token } : undefined), [service, token]);
	const [result, setResult] = useState<{ readonly job: object; readonly state: TokenStageResult }>();
	const action = useAction(service);
	const overlap = useEffectEvent(action.overlap);

	useEffect(() => {
		if (!job) return;
		let cancelled = false;
		const timer = setTimeout(() => {
			void overlap((ctx) => job.service.stage({ token: job.token }, ctx)).then((res) => {
				if (cancelled) return;
				setResult({
					job,
					state:
						res.kind === "done"
							? { kind: "staged", attempt: res.value.attempt }
							: { kind: "failed", error: res.error },
				});
			});
		}, STAGE_DEBOUNCE_MS);
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [job]);

	return job && result?.job === job ? result.state : WAITING_STAGE;
}

/** Event dispatched on `window` when a lab's Speech service URL or token changes, so sibling settings panels refresh voices. */
export const SPEECH_UPDATED_EVENT = "arcade-speech-updated";

function notifySpeechUpdated(workspace: string): void {
	try {
		window.dispatchEvent(new CustomEvent(SPEECH_UPDATED_EVENT, { detail: workspace }));
	} catch {}
}

/** Validates optional speech URL and requires/stages a bearer token whenever a speech URL is set. */
export function useSpeechMake(entry: SpeechEntry): SpeechMakeState {
	const { t } = useLabMessages();
	const staged = useTokenStaging(entry.url.trim() === "" ? "" : entry.token);
	const rawUrl = entry.url.trim();
	const token = entry.token;
	return useMemo((): SpeechMakeState => {
		if (!ADDRESS.test(rawUrl)) return { kind: "missing", line: t("addressInvalid") };
		const speechUrl = cleanSpeechUrl(rawUrl);
		if (speechUrl === "") return { kind: "ready", input: { speechUrl } };
		if (token.trim() === "") return { kind: "missing", line: t("tokenRequired") };
		if (staged.kind === "failed") return { kind: "missing", line: staged.error };
		if (staged.kind === "waiting") return { kind: "waiting" };
		return { kind: "ready", input: { speechUrl, speechAttempt: staged.attempt } };
	}, [rawUrl, token, staged, t]);
}

/** Form rows for configuring an optional external `sts-server` during lab creation. */
export function SpeechMakeRows({
	entry,
	onChange,
}: {
	readonly entry: SpeechEntry;
	readonly onChange: (next: SpeechEntry) => void;
}) {
	const { t } = useMessages(messages);
	return (
		<RowList data={{ "data-speech-make": "" }}>
			<InputRow
				description={t("addressDesc")}
				label={t("address")}
				onChange={(url) => onChange({ ...entry, url })}
				placeholder="https://voice.example.com"
				value={entry.url}
			/>
			<InputRow
				label={t("tokenOptional")}
				onChange={(token) => onChange({ ...entry, token })}
				secret
				value={entry.token}
			/>
		</RowList>
	);
}

/** Settings panel for editing a lab's optional speech URL, bearer token, and voice catalog. */
export function SpeechSettings({
	workspace,
	thing,
	held,
	readOnly,
}: ThingSettingsProps<typeof SpeechKind, typeof SETTINGS_READ>) {
	const labLang = useLabLanguage(workspace);
	const { t } = useLabMessages(labLang);
	const sheet = useSheet();
	const manage = readOnly ? undefined : held.can.manage;
	const { url, tokenSet } = held.data;
	const [tokenRevision, setTokenRevision] = useState(0);

	const catalog = useVoiceCatalog(
		manage,
		url !== "" && tokenSet,
		(m, ctx) => m.listVoices({}, ctx),
		`${url}:${tokenRevision}`,
	);
	const voiceTotal =
		catalog === undefined || catalog === null
			? catalog
			: catalog.engines.reduce((acc, engine) => acc + engine.voices.length, 0);

	return (
		<>
			<RowList data={{ "data-speech-settings": "" }}>
				<AutosaveRow
					check={(val) => (ADDRESS.test(val) ? undefined : t("addressInvalid"))}
					data={{ "data-speech-address": "" }}
					description={t("addressDesc")}
					label={t("address")}
					language={labLang}
					normalize={cleanSpeechUrl}
					of={manage}
					placeholder="https://voice.example.com"
					save={
						manage &&
						(async (nextUrl, ctx) => {
							await manage.setUrl({ url: nextUrl }, ctx);
							notifySpeechUpdated(workspace);
						})
					}
					value={url}
				/>
				<ValueRow
					data={{ "data-speech-token": String(tokenSet) }}
					label={t("token")}
					value={tokenSet ? t("tokenSet") : t("tokenNotSet")}
				/>
				{manage ? (
					<AutosaveRow
						data={{ "data-speech-new-token": "" }}
						label={t("tokenNew")}
						language={labLang}
						of={manage}
						save={async (token, ctx) => {
							await manage.setToken({ token }, ctx);
							setTokenRevision((rev) => rev + 1);
							notifySpeechUpdated(workspace);
						}}
						secret
						value=""
					/>
				) : null}
				{manage && url !== "" ? (
					<ValueRow
						data={{
							"data-speech-voices": !tokenSet || voiceTotal === undefined ? "" : String(voiceTotal),
						}}
						label={t("voices")}
						onChoose={tokenSet && catalog ? () => sheet.open(VOICE_SHEET_KEY) : undefined}
						value={
							!tokenSet
								? t("tokenNotSet")
								: voiceTotal === undefined
									? "…"
									: voiceTotal === null
										? t("voicesNone")
										: String(voiceTotal)
						}
					/>
				) : null}
			</RowList>
			{catalog && sheet.isOpen(VOICE_SHEET_KEY) ? (
				<SheetFrame
					onClose={() => {
						stopSample();
						sheet.close();
					}}
					title={t("voices")}
				>
					<VoiceList from={{ workspace, kind: "speech", thing }} language={labLang} speed={1} voices={catalog} />
				</SheetFrame>
			) : null}
		</>
	);
}
