// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Make form for creating a new Arcade GameLab workspace (child name, age, language, robot name, theme, optional voice).

import { InputRow, type MakeProps, PickRow, RowHeading, RowList, useMakeState } from "@earendil-works/pi-roam/v1/web";
import { useState } from "react";
import { isValidChildAge, LANGUAGES, themeOptions } from "./client-utils.ts";
import type { ThemePreset } from "./contract.ts";
import { SPEECH_ENTRY, type SpeechEntry, SpeechMakeRows, useSpeechMake } from "./speech-parts.tsx";
import { useLabMessages } from "./use-lab-messages.ts";

export type LabInput = {
	child: string;
	age?: number;
	language?: string;
	theme?: ThemePreset;
	robot?: string;
	speechUrl?: string;
	speechAttempt?: string;
};

export function LabMake({ onState }: MakeProps<LabInput>) {
	const { t, locale } = useLabMessages();
	const [child, setChild] = useState("");
	const [age, setAge] = useState("");
	const [language, setLanguage] = useState<(typeof LANGUAGES)[number]["value"]>(locale);
	const [robot, setRobot] = useState("Robo");
	const [theme, setTheme] = useState<ThemePreset>("auto");
	const [speech, setSpeech] = useState<SpeechEntry>(SPEECH_ENTRY);
	const speechState = useSpeechMake(speech);
	const trimmedAge = age.trim();
	const ageOk = isValidChildAge(trimmedAge);

	useMakeState(
		onState,
		() =>
			child.trim() === ""
				? { kind: "missing", line: t("child") }
				: !ageOk
					? { kind: "missing", line: t("ageInvalid") }
					: robot.trim() === ""
						? { kind: "missing", line: t("robot") }
						: speechState.kind !== "ready"
							? speechState
							: {
									kind: "ready",
									input: {
										child: child.trim(),
										...(trimmedAge === "" ? {} : { age: Number(trimmedAge) }),
										language,
										theme,
										robot: robot.trim(),
										...speechState.input,
									},
								},
		[child, trimmedAge, ageOk, language, theme, robot, speechState, t],
	);

	return (
		<>
			<RowList data={{ "data-lab-make": "" }}>
				<InputRow label={t("child")} onChange={setChild} value={child} />
				<InputRow label={t("age")} onChange={setAge} value={age} />
				<PickRow label={t("language")} onPick={setLanguage} options={LANGUAGES} value={language} />
				<InputRow label={t("robot")} onChange={setRobot} value={robot} />
				<PickRow label={t("theme")} onPick={setTheme} options={themeOptions(t)} value={theme} />
			</RowList>
			<RowHeading>{t("speech")}</RowHeading>
			<SpeechMakeRows entry={speech} onChange={setSpeech} />
		</>
	);
}
