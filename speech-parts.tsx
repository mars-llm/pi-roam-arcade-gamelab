// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Optional Speech service make rows & Settings part.
// Empty URL is valid and the default — fresh labs work immediately in typing mode with zero sidecars!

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

/** Empty string (optional voice disabled) OR a valid http(s) URL. */
export const ADDRESS = /^(|https?:\/\/[^\s/]+(\/\S*)?)$/;
const normalizeAddress = (text: string) => text.trim().replace(/\/+$/, "");

export type SpeechEntry = { readonly url: string; readonly token: string };
export const SPEECH_ENTRY: SpeechEntry = { url: DEFAULT_SPEECH_URL, token: "" };

export type SpeechMakeState =
	| { readonly kind: "ready"; readonly input: { readonly speechUrl: string; readonly speechAttempt?: string } }
	| { readonly kind: "missing"; readonly line: string }
	| { readonly kind: "waiting" };

export function useSpeechMake(entry: SpeechEntry): SpeechMakeState {
	const { t } = useMessages(messages);
	const staging = useStaged(entry.url.trim() === "" ? "" : entry.token);
	return useMemo((): SpeechMakeState => {
		const trimmed = entry.url.trim();
		if (!ADDRESS.test(trimmed)) return { kind: "missing", line: t("addressInvalid") };
		const speechUrl = normalizeAddress(trimmed);
		if (entry.token === "" || speechUrl === "") return { kind: "ready", input: { speechUrl } };
		if (staging.kind === "failed") return { kind: "missing", line: staging.error };
		if (staging.kind === "waiting") return { kind: "waiting" };
		return { kind: "ready", input: { speechUrl, speechAttempt: staging.attempt } };
	}, [entry, staging, t]);
}

export function SpeechMakeRows({
	entry,
	onChange,
}: {
	readonly entry: SpeechEntry;
	readonly onChange: (entry: SpeechEntry) => void;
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

type Staging =
	| { readonly kind: "waiting" }
	| { readonly kind: "staged"; readonly attempt: string }
	| { readonly kind: "failed"; readonly error: string };
const WAITING: Staging = { kind: "waiting" };
const NO_PARAMS = {};
const NO_READ = [] as const;

function useStaged(token: string): Staging {
	const hold = useHeld(SpeechAttempts, NO_PARAMS, NO_READ);
	const attempts = hold.kind === "ready" ? hold.held.plain : undefined;
	const request = useMemo(
		() => (attempts === undefined || token === "" ? undefined : { attempts, token }),
		[attempts, token],
	);
	const [staged, setStaged] = useState<{ readonly request: object; readonly staging: Staging }>();
	const action = useAction(attempts);
	const run = useEffectEvent(action.overlap);
	useEffect(() => {
		if (request === undefined) return;
		let gone = false;
		const timer = setTimeout(() => {
			void run((ctx) => request.attempts.stage({ token: request.token }, ctx)).then((answer) => {
				if (gone) return;
				setStaged({
					request,
					staging:
						answer.kind === "done"
							? { kind: "staged", attempt: answer.value.attempt }
							: { kind: "failed", error: answer.error },
				});
			});
		}, 300);
		return () => {
			gone = true;
			clearTimeout(timer);
		};
	}, [request]);
	return request !== undefined && staged?.request === request ? staged.staging : WAITING;
}

export const SETTINGS_READ = ["url", "tokenSet"] as const;

export function SpeechSettings({
	workspace,
	thing,
	held,
	readOnly,
}: ThingSettingsProps<typeof SpeechKind, typeof SETTINGS_READ>) {
	const labLanguage = useLabLanguage(workspace);
	const { t } = useLabMessages(labLanguage);
	const sheet = useSheet();
	const manage = readOnly ? undefined : held.can.manage;
	const { url, tokenSet } = held.data;
	const [tokenSeq, setTokenSeq] = useState(0);
	const voices = useVoiceCatalog(
		manage,
		url !== "" && tokenSet,
		(m, ctx) => m.listVoices({}, ctx),
		`${url}:${tokenSeq}`,
	);
	const count =
		voices === undefined || voices === null ? voices : voices.engines.reduce((sum, e) => sum + e.voices.length, 0);
	return (
		<>
			<RowList data={{ "data-speech-settings": "" }}>
				<AutosaveRow
					check={(text) => (ADDRESS.test(text) ? undefined : t("addressInvalid"))}
					data={{ "data-speech-address": "" }}
					description={t("addressDesc")}
					label={t("address")}
					language={labLanguage}
					normalize={normalizeAddress}
					of={manage}
					placeholder="https://voice.example.com"
					save={manage && ((nextUrl, ctx) => manage.setUrl({ url: nextUrl }, ctx))}
					value={url}
				/>
				<ValueRow
					data={{ "data-speech-token": String(tokenSet) }}
					label={t("token")}
					value={tokenSet ? t("tokenSet") : t("tokenNotSet")}
				/>
				{manage === undefined ? null : (
					<AutosaveRow
						data={{ "data-speech-new-token": "" }}
						label={t("tokenNew")}
						language={labLanguage}
						of={manage}
						save={async (token, ctx) => {
							await manage.setToken({ token }, ctx);
							setTokenSeq((n) => n + 1);
						}}
						secret
						value=""
					/>
				)}
				{manage === undefined || url === "" ? null : (
					<ValueRow
						data={{ "data-speech-voices": count === undefined ? "" : String(count) }}
						label={t("voices")}
						onChoose={voices === undefined || voices === null ? undefined : () => sheet.open(VOICES)}
						value={count === undefined ? "…" : count === null ? t("voicesNone") : String(count)}
					/>
				)}
			</RowList>
			{voices !== undefined && voices !== null && sheet.isOpen(VOICES) ? (
				<SheetFrame
					onClose={() => {
						stopSample();
						sheet.close();
					}}
					title={t("voices")}
				>
					<VoiceList
						from={{ workspace, kind: "speech", thing }}
						language={labLanguage}
						speed={1}
						voices={voices}
					/>
				</SheetFrame>
			) : null}
		</>
	);
}

const VOICES = "voices";
