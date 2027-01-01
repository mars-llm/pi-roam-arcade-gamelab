// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Generalized N-Lab Arcade Studio view (100% Elanor design tokens, 100% `messages.ts` i18n, zero hardcoded kids!).

import { Button, Card, Chip, Container, Tabs } from "@earendil-works/elanor-react";
import { PI_WORKSPACE, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import {
	ArrowBackIcon,
	ErrorLine,
	type ThingViewProps,
	TitleRow,
	useAction,
	useLinks,
	useWorkspace,
} from "@earendil-works/pi-roam/v1/web";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { LOCALE_SHORT_LABELS, themeLabel } from "./client-utils.ts";
import { type AuditResult, LabApp, type PipelineSettings, type StudioKind, type StudioSnapshot } from "./contract.ts";
import { labRoute, tabRoute } from "./lab-route.ts";
import { SUPPORTED_LOCALES, type SupportedLocale } from "./messages.ts";
import styles from "./studio.module.css";
import { useLabMessages } from "./use-lab-messages.ts";

export const STUDIO_VIEW_READ = ["settings", "upgrades", "preferences", "audits"] as const;
const PI_INFO_READ = ["info"] as const;

type StudioHeld = ThingViewProps<typeof StudioKind, typeof STUDIO_VIEW_READ>["held"];

const STUDIO_LANG_KEY = "arcade-studio-lang";

type PipelineDraft = {
	readonly blocklist: string;
	readonly timezone: string;
	readonly overnightEnabled: boolean;
	readonly overnightHour: string;
	readonly dailyLimit: string;
	readonly provider: string;
	readonly robotModel: string;
	readonly assetApiUrl: string;
	readonly assetBaseUrl: string;
};

function draftFromSettings(s: PipelineSettings): PipelineDraft {
	return {
		blocklist: s.privacyBlocklist.join("\n"),
		timezone: s.schedule.timezone,
		overnightEnabled: s.schedule.overnightEnabled,
		overnightHour: String(s.schedule.overnightHour),
		dailyLimit: String(s.defaultDailyNewGamesLimit),
		provider: s.modelRouting.provider,
		robotModel: s.modelRouting.robotModel,
		assetApiUrl: s.sidecars.assetApiUrl,
		assetBaseUrl: s.sidecars.assetBaseUrl,
	};
}

function loadStudioLang(): SupportedLocale | undefined {
	try {
		const saved = localStorage.getItem(STUDIO_LANG_KEY);
		if (saved === "en" || saved === "de" || saved === "es" || saved === "ja") return saved;
	} catch {}
	return undefined;
}

export function StudioScreen({ workspace, held }: ThingViewProps<typeof StudioKind, typeof STUDIO_VIEW_READ>) {
	return <StudioContent embedded={false} held={held} workspace={workspace} />;
}

export function StudioContent({
	held,
	workspace,
	embedded = false,
	defaultLanguage,
	controlledLocale,
	onLocaleChange,
}: {
	readonly held: StudioHeld;
	readonly workspace?: WorkspaceId;
	readonly embedded?: boolean;
	readonly defaultLanguage?: string;
	readonly controlledLocale?: SupportedLocale;
	readonly onLocaleChange?: (next: SupportedLocale) => void;
}) {
	const [overrideLang, setOverrideLang] = useState<SupportedLocale | undefined>(() =>
		embedded ? undefined : loadStudioLang(),
	);
	const { t, locale } = useLabMessages(controlledLocale ?? overrideLang ?? defaultLanguage);
	const links = useLinks();
	const piHold = useWorkspace(PI_WORKSPACE, PI_INFO_READ);
	const piWs = piHold.kind === "ready" ? piHold.held.data.info.workspace : undefined;
	const isHome = workspace !== undefined && piWs !== undefined && workspace === piWs;
	const action = useAction(held);
	const overlap = useEffectEvent(action.overlap);
	const [tab, setTab] = useState<"overview" | "overnight" | "pipeline" | "audits">("overview");
	const [snap, setSnap] = useState<StudioSnapshot | null>(null);
	const [snapState, setSnapState] = useState<"loading" | "ready" | "failed">("loading");
	const [snapRetrySeq, setSnapRetrySeq] = useState(0);
	const [statusNote, setStatusNote] = useState<string>("");
	const [validationError, setValidationError] = useState<string>("");
	const [auditDraft, setAuditDraft] = useState("");
	const [auditOut, setAuditOut] = useState<AuditResult | null>(null);

	const pickLocale = (next: SupportedLocale) => {
		setOverrideLang(next);
		onLocaleChange?.(next);
		if (!embedded) {
			try {
				localStorage.setItem(STUDIO_LANG_KEY, next);
			} catch {}
		}
	};

	const settings = held.data.settings;
	const [draft, setDraft] = useState<PipelineDraft>(() => draftFromSettings(settings));
	const dirtyRef = useRef(false);

	const patchDraft = (patch: Partial<PipelineDraft>) => {
		dirtyRef.current = true;
		setDraft((prev) => ({ ...prev, ...patch }));
	};

	useEffect(() => {
		if (!dirtyRef.current) setDraft(draftFromSettings(settings));
	}, [settings]);

	const read = held.can.read;
	useEffect(() => {
		void held.data.upgrades;
		void held.data.preferences;
		void held.data.audits;
		void snapRetrySeq;
		if (!read) {
			setSnapState("failed");
			return;
		}
		let gone = false;
		setSnapState((prev) => (prev === "ready" ? "ready" : "loading"));
		void overlap((ctx) => read.snapshot({}, ctx)).then((res) => {
			if (gone) return;
			if (res.kind === "done") {
				setSnap(res.value);
				setSnapState("ready");
			} else {
				setSnapState((prev) => (prev === "ready" ? "ready" : "failed"));
			}
		});
		return () => {
			gone = true;
		};
	}, [read, held.data.upgrades, held.data.preferences, held.data.audits, snapRetrySeq]);

	const configure = held.can.configure;
	const manage = isHome ? held.can.manage : undefined;

	const validatePipelineDraft = (): { patch: Partial<PipelineSettings> } | { error: string } => {
		const privacyBlocklist = draft.blocklist
			.split(/\r?\n/)
			.map((s) => s.trim())
			.filter(Boolean);
		const rawLimit = draft.dailyLimit.trim();
		const numLimit = rawLimit === "" ? settings.defaultDailyNewGamesLimit : Number(rawLimit);
		if (!Number.isInteger(numLimit) || numLimit < 0 || numLimit > 50) {
			return { error: `${t("dailyLimitOverride")}: 0–50` };
		}
		const rawHour = draft.overnightHour.trim();
		const numHour = rawHour === "" ? settings.schedule.overnightHour : Number(rawHour);
		if (!Number.isInteger(numHour) || numHour < 0 || numHour > 23) {
			return { error: `${t("studioFieldOvernightHour")}: 0–23` };
		}
		const rawTz = draft.timezone.trim();
		if (rawTz !== "") {
			try {
				new Intl.DateTimeFormat("en-US", { timeZone: rawTz });
			} catch {
				return { error: t("studioTimezoneInvalid", rawTz) };
			}
		}
		return {
			patch: {
				defaultDailyNewGamesLimit: numLimit,
				privacyBlocklist,
				schedule: {
					...settings.schedule,
					timezone: rawTz,
					overnightEnabled: draft.overnightEnabled,
					overnightHour: numHour,
				},
				modelRouting: {
					...settings.modelRouting,
					provider: draft.provider.trim(),
					robotModel: draft.robotModel.trim(),
				},
				sidecars: {
					assetApiUrl: draft.assetApiUrl.trim().replace(/\/+$/, ""),
					assetBaseUrl: draft.assetBaseUrl.trim().replace(/\/+$/, ""),
				},
			},
		};
	};

	const savePipelineSettings = () => {
		if (!manage) return;
		const validated = validatePipelineDraft();
		if ("error" in validated) {
			setValidationError(validated.error);
			setStatusNote("");
			return;
		}
		setValidationError("");
		void action
			.run((ctx) => manage.updateSettings(validated.patch, ctx))
			.then((res) => {
				if (res.kind === "done") {
					dirtyRef.current = false;
					setDraft(draftFromSettings(res.value));
					setStatusNote(t("saved"));
				}
			});
	};

	const applyModelsNow = () => {
		if (!configure) return;
		let validatedPatch: Partial<PipelineSettings> | undefined;
		if (dirtyRef.current && manage) {
			const validated = validatePipelineDraft();
			if ("error" in validated) {
				setValidationError(validated.error);
				setStatusNote("");
				return;
			}
			validatedPatch = validated.patch;
		}
		setValidationError("");
		void action
			.run(async (ctx) => {
				if (validatedPatch && manage) {
					const updatedSettings = await manage.updateSettings(validatedPatch, ctx);
					dirtyRef.current = false;
					setDraft(draftFromSettings(updatedSettings));
				}
				return configure.applyModelRouting({}, ctx);
			})
			.then((res) => {
				if (res.kind === "done") {
					setStatusNote(t("studioUpdatedStatus", res.value.updated.join(", ") || t("studioNone")));
				}
			});
	};

	const labs = snap?.labs ?? [];
	const upgradeStatusLabel = (status: string) =>
		status === "kept"
			? t("upgradeStatusKept")
			: status === "reverted"
				? t("upgradeStatusReverted")
				: t("upgradeStatusPending");

	return (
		<Container className={styles.studio} data-arcade-studio="" width="full">
			<TitleRow
				actions={
					<div className={styles.actionsRow} data-studio-locale-bar="">
						{embedded ? null : (
							<Button
								data-studio-all-labs=""
								density="compact"
								hierarchy="secondary"
								iconStart={<ArrowBackIcon />}
								nativeButton={false}
								render={(props) => (
									<a {...props} href={`/?app=${encodeURIComponent(LabApp)}`}>
										{props.children}
									</a>
								)}
							>
								{t("studioBackToLabs")}
							</Button>
						)}
						{SUPPORTED_LOCALES.map((loc) => (
							<Button
								aria-pressed={locale === loc}
								data-studio-locale={loc}
								density="compact"
								hierarchy={locale === loc ? "primary" : "secondary"}
								key={loc}
								onClick={() => pickLocale(loc)}
							>
								{LOCALE_SHORT_LABELS[loc]}
							</Button>
						))}
					</div>
				}
				level={2}
				name={t("studio")}
			/>
			<p className={`${styles.muted} ${styles.subtitle}`}>{t("studioSubtitle")}</p>
			<Tabs.Root
				onValueChange={(v) => {
					setTab(v as typeof tab);
					setStatusNote("");
				}}
				value={tab}
			>
				<Tabs.List>
					<Tabs.Tab data-arcade-tab="overview" value="overview">
						{t("studioTabOverview")}
					</Tabs.Tab>
					<Tabs.Tab data-arcade-tab="overnight" value="overnight">
						{t("studioTabOvernight")}
					</Tabs.Tab>
					<Tabs.Tab data-arcade-tab="pipeline" value="pipeline">
						{t("studioTabPipeline")}
					</Tabs.Tab>
					<Tabs.Tab data-arcade-tab="audits" value="audits">
						{t("studioTabAudits")}
					</Tabs.Tab>
				</Tabs.List>
			</Tabs.Root>

			{action.error ? <ErrorLine text={action.error} /> : null}
			{statusNote ? <output className={styles.statusLine}>{statusNote}</output> : null}

			{tab === "overview" ? (
				<div aria-label={t("studioTabOverview")} className={styles.section} role="tabpanel">
					{snapState === "failed" && snap === null ? (
						<div className={styles.actionsRow} role="alert">
							<span className={styles.muted}>{t("kidBootFailed")}</span>
							{read ? (
								<Button density="compact" hierarchy="secondary" onClick={() => setSnapRetrySeq((n) => n + 1)}>
									{t("kidTryAgain")}
								</Button>
							) : null}
						</div>
					) : snap === null ? (
						<output className={styles.muted}>{t("kidBootLoading")}</output>
					) : labs.length === 0 ? (
						<p className={styles.muted}>{t("studioNoLabs")}</p>
					) : (
						<div className={styles.labGrid}>
							{labs.map((lab) => {
								const prefs = held.data.preferences.rows
									.filter((p) => p.robot === lab.robot && p.affinity > 0)
									.sort((a, b) => b.affinity - a.affinity)
									.slice(0, 4);
								return (
									<Card className={styles.card} key={lab.robot}>
										<div className={styles.cardHead}>
											<strong>
												{lab.child} · {lab.robotName}
											</strong>
											<Chip.Root density="compact" variant="soft">
												<Chip.Label>{themeLabel(t, lab.theme)}</Chip.Label>
											</Chip.Root>
										</div>
										<div className={styles.muted}>
											{lab.gamesCount} {t("games")} · 🌙 {lab.armedCount}
										</div>
										{prefs.length > 0 ? (
											<div className={styles.muted}>
												👍 {prefs.map((p) => `${p.tag} (+${p.affinity})`).join(", ")}
											</div>
										) : null}
										<div className={`${styles.actionsRow} ${styles.cardActions}`}>
											<Button
												data-studio-open-lab={lab.workspace}
												density="compact"
												hierarchy="secondary"
												nativeButton={false}
												render={(props) => (
													<a
														{...props}
														href={links.href(
															{ kind: "workspace", workspace: lab.workspace },
															{ kind: "piece", piece: labRoute.format(tabRoute("games")) },
														)}
													>
														{props.children}
													</a>
												)}
											>
												{t("studioOpenLab")}
											</Button>
											<Button
												data-studio-open-child={lab.workspace}
												density="compact"
												hierarchy="secondary"
												nativeButton={false}
												render={(props) => (
													<a
														{...props}
														href={links.href(
															{ kind: "workspace", workspace: lab.workspace },
															{ kind: "piece", piece: labRoute.format({ kind: "child" }) },
														)}
													>
														{props.children}
													</a>
												)}
											>
												{t("studioOpenChild")}
											</Button>
										</div>
									</Card>
								);
							})}
						</div>
					)}
				</div>
			) : null}

			{tab === "overnight" ? (
				<div aria-label={t("studioTabOvernight")} className={styles.section} role="tabpanel">
					<div className={styles.actionsRow}>
						{configure ? (
							<Button
								data-arcade-run-overnight=""
								disabled={action.pending}
								hierarchy="primary"
								onClick={() =>
									void action
										.run((ctx) => configure.runOvernightNow({}, ctx))
										.then((res) => {
											if (res.kind === "done") {
												setStatusNote(
													t(
														"studioDispatchedStatus",
														res.value.dispatched.join(", ") || t("studioNone"),
														res.value.skipped.join(", ") || t("studioNone"),
													),
												);
											}
										})
								}
							>
								🌙 {t("studioRunOvernight")}
							</Button>
						) : null}
					</div>
					<div className={styles.list}>
						{held.data.upgrades.rows.length === 0 ? (
							<p className={styles.muted}>{t("studioUpgradesNone")}</p>
						) : (
							held.data.upgrades.rows.map((u) => (
								<Card className={styles.card} key={u.upgrade}>
									<div className={styles.cardHead}>
										<strong>
											{u.gameTitle}: {u.featureTitle}
										</strong>
										<Chip.Root density="compact" variant="soft">
											<Chip.Label>{upgradeStatusLabel(u.status)}</Chip.Label>
										</Chip.Root>
									</div>
									<p className={styles.muted}>{u.featureSummary}</p>
								</Card>
							))
						)}
					</div>
				</div>
			) : null}

			{tab === "pipeline" ? (
				<div aria-label={t("studioTabPipeline")} className={styles.section} role="tabpanel">
					<Card className={styles.card} data-arcade-pipeline-section="">
						<h3>{t("studioScheduleTitle")}</h3>
						<label className={styles.field}>
							<span>
								{t("dailyLimitOverride")} (0 = {t("dailyLimitUnlimited")})
							</span>
							<input
								className={styles.input}
								disabled={!manage}
								max={50}
								min={0}
								onChange={(e) => patchDraft({ dailyLimit: e.currentTarget.value })}
								step={1}
								type="number"
								value={draft.dailyLimit}
							/>
						</label>
						<label className={styles.field}>
							<span>{t("studioFieldTimezone")}</span>
							<input
								className={styles.input}
								disabled={!manage}
								onChange={(e) => patchDraft({ timezone: e.currentTarget.value })}
								placeholder={t("studioFieldTimezonePlaceholder")}
								type="text"
								value={draft.timezone}
							/>
						</label>
						<label className={styles.checkboxRow}>
							<input
								checked={draft.overnightEnabled}
								disabled={!manage}
								onChange={(e) => patchDraft({ overnightEnabled: e.currentTarget.checked })}
								type="checkbox"
							/>
							<span>{t("studioFieldOvernightToggle")}</span>
						</label>
						<label className={styles.field}>
							<span>{t("studioFieldOvernightHour")}</span>
							<input
								className={styles.input}
								disabled={!manage}
								max={23}
								min={0}
								onChange={(e) => patchDraft({ overnightHour: e.currentTarget.value })}
								step={1}
								type="number"
								value={draft.overnightHour}
							/>
						</label>
					</Card>

					<Card className={styles.card}>
						<h3>{t("studioModelTitle")}</h3>
						<label className={styles.field}>
							<span>{t("studioFieldProvider")}</span>
							<input
								className={styles.input}
								disabled={!manage}
								onChange={(e) => patchDraft({ provider: e.currentTarget.value })}
								placeholder="google"
								type="text"
								value={draft.provider}
							/>
						</label>
						<label className={styles.field}>
							<span>{t("studioFieldRobotModel")}</span>
							<input
								className={styles.input}
								disabled={!manage}
								onChange={(e) => patchDraft({ robotModel: e.currentTarget.value })}
								type="text"
								value={draft.robotModel}
							/>
						</label>
						{configure ? (
							<div className={styles.actionsRow}>
								<Button disabled={action.pending} hierarchy="secondary" onClick={applyModelsNow}>
									{t("studioApplyModels")}
								</Button>
							</div>
						) : null}
					</Card>

					<Card className={styles.card}>
						<h3>{t("studioPrivacyTitle")}</h3>
						<p className={styles.muted}>{t("studioPrivacyDesc")}</p>
						<textarea
							aria-label={t("studioPrivacyTitle")}
							className={styles.textarea}
							disabled={!manage}
							onChange={(e) => patchDraft({ blocklist: e.currentTarget.value })}
							rows={4}
							value={draft.blocklist}
						/>
					</Card>

					<Card className={styles.card}>
						<h3>{t("studioSidecarTitle")}</h3>
						<label className={styles.field}>
							<span>{t("studioFieldAssetApi")}</span>
							<input
								className={styles.input}
								disabled={!manage}
								onChange={(e) => patchDraft({ assetApiUrl: e.currentTarget.value })}
								placeholder="http://127.0.0.1:8012/api"
								type="text"
								value={draft.assetApiUrl}
							/>
						</label>
						<label className={styles.field}>
							<span>{t("studioFieldAssetBase")}</span>
							<input
								className={styles.input}
								disabled={!manage}
								onChange={(e) => patchDraft({ assetBaseUrl: e.currentTarget.value })}
								placeholder="/assets"
								type="text"
								value={draft.assetBaseUrl}
							/>
						</label>
					</Card>

					{manage ? (
						<div className={styles.actionsRow}>
							<Button disabled={action.pending} hierarchy="primary" onClick={savePipelineSettings}>
								{t("studioSaveSettings")}
							</Button>
							{validationError ? <ErrorLine text={validationError} /> : null}
						</div>
					) : null}
				</div>
			) : null}

			{tab === "audits" ? (
				<div aria-label={t("studioTabAudits")} className={styles.section} role="tabpanel">
					<Card className={styles.card}>
						<textarea
							aria-label={t("studioAuditRun")}
							className={styles.textarea}
							onChange={(e) => setAuditDraft(e.currentTarget.value)}
							placeholder={t("studioAuditPlaceholder")}
							rows={6}
							value={auditDraft}
						/>
						<div className={styles.actionsRow}>
							<Button
								disabled={!read || auditDraft.trim() === "" || action.pending}
								hierarchy="primary"
								onClick={() => {
									if (!read) return;
									void action
										.run((ctx) => read.auditHtml({ html: auditDraft }, ctx))
										.then((res) => {
											if (res.kind === "done") setAuditOut(res.value);
										});
								}}
							>
								{t("studioAuditRun")}
							</Button>
						</div>
						{auditOut ? (
							<div className={styles.auditResult}>
								<strong>
									{t("studioGrade")}: {auditOut.grade} ({auditOut.score}/100 · {auditOut.sizeKb} KB)
								</strong>
								{auditOut.findings.length > 0 ? (
									<ul>
										{auditOut.findings.map((f, i) => (
											<li key={`${i}-${f}`}>{f}</li>
										))}
									</ul>
								) : null}
							</div>
						) : null}
					</Card>
					{held.data.audits.rows.length > 0 ? (
						<div className={styles.list}>
							{held.data.audits.rows.slice(0, 10).map((a) => (
								<Card className={styles.card} key={a.audit}>
									<div className={styles.cardHead}>
										<strong>{a.gameTitle}</strong>
										<span className={styles.badge}>
											{t("studioGrade")} {a.grade} ({a.score}/100 · {a.sizeKb} KB)
										</span>
									</div>
									{a.findings.length > 0 ? <p className={styles.muted}>{a.findings[0]}</p> : null}
								</Card>
							))}
						</div>
					) : null}
				</div>
			) : null}
		</Container>
	);
}
