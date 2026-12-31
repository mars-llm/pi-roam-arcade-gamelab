// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Self-saving text input row (commits 800 ms after last keystroke, on Enter, or on blur).

import { Button } from "@earendil-works/elanor-react";
import type { Context } from "@earendil-works/pi-roam/v1";
import { ErrorLine, InputRow, type Owned, useAction, ValueRow } from "@earendil-works/pi-roam/v1/web";
import { useCallback, useEffect, useRef, useState } from "react";
import { useLabMessages } from "./use-lab-messages.ts";

const SAVE_AFTER = 800;

export function AutosaveRow({
	label,
	language,
	of,
	value,
	save,
	check,
	normalize = (text) => text.trim(),
	secret = false,
	description,
	placeholder,
	data,
}: {
	readonly label: string;
	readonly language?: string;
	readonly of?: Owned;
	readonly value: string;
	readonly save: ((text: string, ctx: Context) => Promise<unknown>) | undefined;
	readonly check?: (text: string) => string | undefined;
	readonly normalize?: (text: string) => string;
	readonly secret?: boolean;
	readonly description?: string;
	readonly placeholder?: string;
	readonly data?: Record<`data-${string}`, string>;
}) {
	const { t } = useLabMessages(language);
	const action = useAction(of);
	const { overlap } = action;
	const [text, setText] = useState(value);
	const [saved, setSaved] = useState(false);
	const [invalid, setInvalid] = useState<string | undefined>(undefined);
	const stored = useRef(value);
	const saving = useRef<{ readonly n: number; readonly text: string } | undefined>(undefined);
	const saves = useRef(0);
	const landed = useRef(0);
	const editing = useRef(false);
	const latest = useRef(text);
	latest.current = text;
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

	useEffect(() => {
		stored.current = value;
		if (!editing.current && saving.current === undefined) setText(value);
	}, [value]);

	const commit = useCallback(() => {
		clearTimeout(timer.current);
		const next = normalize(latest.current);
		if (save === undefined || (secret && next === "")) return;
		const out = saving.current;
		if (next === (out?.text ?? stored.current)) {
			if (!secret && out === undefined && !editing.current) setText(next);
			return;
		}
		const why = check?.(next);
		setInvalid(why);
		if (why !== undefined) return;
		const mine = { n: ++saves.current, text: next };
		saving.current = mine;
		void overlap(async (ctx) => {
			await save(next, ctx);
			if (mine.n > landed.current) {
				landed.current = mine.n;
				stored.current = next;
			}
			setSaved(true);
			if (secret) setText("");
			else if (!editing.current && normalize(latest.current) === next) setText(next);
		}).then(() => {
			if (saving.current === mine) saving.current = undefined;
		});
	}, [save, check, normalize, secret, overlap]);

	const latestCommit = useRef(commit);
	latestCommit.current = commit;
	useEffect(
		() => () => {
			if (!secret) latestCommit.current();
		},
		[secret],
	);

	if (save === undefined) return <ValueRow data={data} label={label} value={value} />;
	const status = action.pending
		? t("saving")
		: saved && action.error === undefined && invalid === undefined
			? t("saved")
			: "";

	return (
		<fieldset
			onBlur={(e) => {
				if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
				editing.current = false;
				if (!secret) latestCommit.current();
			}}
			onFocus={() => {
				editing.current = true;
			}}
			style={{ display: "contents", border: 0, margin: 0, padding: 0 }}
		>
			<InputRow
				data={data}
				description={description}
				end={
					<span style={{ display: "inline-flex", alignItems: "center", gap: "0.5rem" }}>
						{secret && text.trim() !== "" && !action.pending ? (
							<Button
								data-autosave-save=""
								density="compact"
								hierarchy="secondary"
								onClick={commit}
								type="button"
							>
								{t("save")}
							</Button>
						) : null}
						<span
							data-autosave={action.pending ? "saving" : status === "" ? "" : "saved"}
							style={{ fontSize: "0.8em", opacity: 0.7, whiteSpace: "nowrap" }}
						>
							{status}
						</span>
					</span>
				}
				label={label}
				onChange={(next) => {
					setText(next);
					setSaved(false);
					setInvalid(undefined);
					if (!secret) {
						clearTimeout(timer.current);
						timer.current = setTimeout(() => latestCommit.current(), SAVE_AFTER);
					}
				}}
				onSubmit={commit}
				placeholder={placeholder}
				secret={secret}
				value={text}
			/>
			{invalid === undefined ? null : <ErrorLine text={invalid} />}
			{action.error === undefined ? null : <ErrorLine text={action.error} />}
		</fieldset>
	);
}
