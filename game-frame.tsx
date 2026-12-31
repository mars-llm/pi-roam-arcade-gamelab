// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Sandboxed full-screen game iframe with dark loading state, localized error/retry UI,
// online auto-retry, Escape exit relay, and deduplicated error reporting.

import { reportError } from "@earendil-works/pi-roam/v1";
import { type Access, ErrorLine, type Owned, useAction } from "@earendil-works/pi-roam/v1/web";
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { GAME_MESSAGE, type GameId, type RobotKind } from "./contract.ts";
import styles from "./lab.module.css";
import type { Play } from "./robot-held.ts";
import { useLabMessages } from "./use-lab-messages.ts";

type Player = Owned &
	Pick<Play, "gameUrl"> & {
		readonly reportErrors?: Access<typeof RobotKind.contract, "participate">["reportErrors"];
	};
const ERROR_REPORT_THROTTLE_MS = 3000;
const ERROR_REPORT_MIN_GAP_MS = 1500;
const MAX_ERROR_REPORTS_PER_LOAD = 10;
const IFRAME_LOAD_TIMEOUT_MS = 15_000;

export function GameFrame({
	player,
	game,
	revision,
	title,
	language,
	onBack,
	showTechnicalError = false,
}: {
	readonly player: Player;
	readonly game: GameId;
	readonly revision: string | number | undefined;
	readonly title: string;
	readonly language?: string;
	readonly onBack?: () => void;
	readonly showTechnicalError?: boolean;
}) {
	const { t } = useLabMessages(language);
	const [page, setPage] = useState<
		{ readonly kind: "url"; readonly url: string } | { readonly kind: "failed"; readonly error: string }
	>();
	const [retrySeq, setRetrySeq] = useState(0);
	const [frameLoaded, setFrameLoaded] = useState(false);
	const frame = useRef<HTMLIFrameElement>(null);
	const lastErrorReport = useRef<{ sig: string; at: number; count: number }>({ sig: "", at: 0, count: 0 });
	const action = useAction(player);
	const run = useEffectEvent(action.overlap);
	const handleBack = useEffectEvent(() => onBack?.());
	const retry = useCallback(() => setRetrySeq((n) => n + 1), []);

	useEffect(() => {
		void revision;
		void retrySeq;
		let gone = false;
		lastErrorReport.current = { sig: "", at: 0, count: 0 };
		setFrameLoaded(false);
		setPage(undefined);
		void run((ctx) => player.gameUrl({ game }, ctx)).then((answer) => {
			if (!gone) setPage(answer.kind === "done" ? { kind: "url", url: answer.value.url } : answer);
		});
		return () => {
			gone = true;
		};
	}, [player, game, revision, retrySeq]);

	const timeoutMessage = useEffectEvent(() => t("kidGameLoadTimeout"));
	useEffect(() => {
		if (page?.kind !== "url" || frameLoaded) return;
		const id = window.setTimeout(() => {
			setPage({ kind: "failed", error: timeoutMessage() });
		}, IFRAME_LOAD_TIMEOUT_MS);
		return () => window.clearTimeout(id);
	}, [page, frameLoaded]);

	useEffect(() => {
		if (page?.kind !== "failed") return;
		const onOnline = () => setRetrySeq((n) => n + 1);
		window.addEventListener("online", onOnline);
		return () => window.removeEventListener("online", onOnline);
	}, [page?.kind]);

	useEffect(() => {
		const onMessage = (event: MessageEvent) => {
			if (event.source !== frame.current?.contentWindow) return;
			if (typeof event.data !== "object" || event.data === null) return;
			const data = event.data as { [GAME_MESSAGE]?: unknown; errors?: unknown };
			if (data[GAME_MESSAGE] === "exit") {
				handleBack();
				return;
			}
			if (data[GAME_MESSAGE] !== "errors" || !Array.isArray(data.errors)) return;
			const errors = data.errors.filter((line): line is string => typeof line === "string").slice(0, 20);
			if (errors.length === 0) return;
			const lines = errors.map((line) => line.slice(0, 2000));
			const sig = lines.join("|");
			const now = Date.now();
			const state = lastErrorReport.current;
			if (state.count >= MAX_ERROR_REPORTS_PER_LOAD) return;
			if (now - state.at < ERROR_REPORT_MIN_GAP_MS) return;
			if (sig === state.sig && now - state.at < ERROR_REPORT_THROTTLE_MS) return;
			lastErrorReport.current = { sig, at: now, count: state.count + 1 };
			const reportErrors = player.reportErrors;
			if (!reportErrors) return;
			void run((ctx) => reportErrors({ game, errors: lines }, ctx)).then((reported) => {
				if (reported.kind === "failed") reportError("arcade.gamelab: game errors", reported.error);
			});
		};
		addEventListener("message", onMessage);
		return () => removeEventListener("message", onMessage);
	}, [player, game]);

	if (page === undefined) {
		return (
			<output className={styles.gameStatusScreen} data-game-loading="">
				<span aria-hidden="true" className={styles.gameStatusIcon}>
					🎮
				</span>
				<strong>{title || t("games")}</strong>
				<span>{t("kidGameStarting")}</span>
			</output>
		);
	}
	if (page.kind === "failed") {
		return (
			<div className={styles.gameStatusScreen} data-game-error="" role="alert">
				<span aria-hidden="true" className={styles.gameStatusIcon}>
					😕
				</span>
				<strong>{t("kidGameLoadFailed")}</strong>
				<span>{t("kidGameLoadHint")}</span>
				{showTechnicalError ? <ErrorLine text={page.error} /> : null}
				<div className={styles.gameStatusActions}>
					<button className={styles.gameStatusBtnPrimary} onClick={retry} type="button">
						🔄 {t("kidTryAgain")}
					</button>
					{onBack ? (
						<button className={styles.gameStatusBtn} onClick={onBack} type="button">
							← {t("backToLab")}
						</button>
					) : null}
				</div>
			</div>
		);
	}
	return (
		<div className={styles.gameFrameWrap}>
			{!frameLoaded ? (
				<output className={`${styles.gameStatusScreen} ${styles.gameStatusOverlay}`} data-game-loading="">
					<span aria-hidden="true" className={styles.gameStatusIcon}>
						🎮
					</span>
					<strong>{title || t("games")}</strong>
					<span>{t("kidGameStarting")}</span>
				</output>
			) : null}
			<iframe
				allow="fullscreen; autoplay; gamepad"
				data-game={game}
				data-revision={revision ?? ""}
				key={`${page.url}#${revision ?? ""}-${retrySeq}`}
				onLoad={() => {
					setFrameLoaded(true);
					try {
						frame.current?.contentWindow?.focus();
					} catch {
						frame.current?.focus();
					}
				}}
				ref={frame}
				sandbox="allow-scripts allow-pointer-lock"
				src={page.url}
				title={title || t("games")}
			/>
		</div>
	);
}
