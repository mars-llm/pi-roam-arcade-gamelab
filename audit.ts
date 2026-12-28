// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Pure static HTML5 60-FPS & privacy auditor, export sanitizer, timezone clock, provider error classifier,
// and generalized Surprise Me! brief builder for Arcade GameLab. Zero hardcoded names, hosts, or timezones.

import type {
	AgeBand,
	AuditGrade,
	AuditResult,
	ExportPrepResult,
	PipelineSettings,
	PreferenceRow,
	ProviderAlertCode,
} from "./contract.ts";
import { normalizeLocale, type SupportedLocale } from "./messages.ts";
import { detectHtmlScriptDefects } from "./script-validator.ts";

/** Returns the active IANA timezone (explicit setting -> host runtime TZ -> UTC). */
export function resolveTimezone(configured?: string): string {
	const tz = (configured ?? "").trim();
	if (tz) {
		try {
			new Intl.DateTimeFormat("en-US", { timeZone: tz });
			return tz;
		} catch {
			// Invalid IANA zone: fall through to host default.
		}
	}
	try {
		return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
	} catch {
		return "UTC";
	}
}

/** Current local wall-clock parts in `timezone` (for daily quota rollover & overnight scheduling). */
export function studioClock(
	timezone?: string,
	now = new Date(),
): {
	readonly timezone: string;
	readonly dateKey: string;
	readonly hour: number;
	readonly minute: number;
} {
	const tz = resolveTimezone(timezone);
	const parts = new Intl.DateTimeFormat("en-CA", {
		timeZone: tz,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).formatToParts(now);
	const pick = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
	const dateKey = `${pick("year")}-${pick("month")}-${pick("day")}`;
	return { timezone: tz, dateKey, hour: Number(pick("hour")), minute: Number(pick("minute")) };
}

export type ClassifiedModelError = {
	readonly code: ProviderAlertCode;
	readonly parent: Readonly<Record<SupportedLocale, string>>;
	readonly kid: Readonly<Record<SupportedLocale, string>>;
};

/** Returns the localized alert copy (`en` | `de` | `es` | `ja`) for either the kid or parent audience. */
export function localizedModelAlert(
	classified: ClassifiedModelError,
	audience: "kid" | "parent",
	language?: string | null,
): string {
	const locale = normalizeLocale(language);
	return classified[audience][locale];
}

/** Provider-agnostic classification of 402/429/503 LLM API failures into clear 4-language parent & kid messages. */
export function classifyModelError(rawDetail: string): ClassifiedModelError {
	const d = rawDetail.toLowerCase();
	if (
		/\b402\b/.test(d) ||
		d.includes("prepayment") ||
		d.includes("credits are depleted") ||
		d.includes("insufficient_quota") ||
		d.includes("billing") ||
		d.includes("payment required")
	) {
		const parent: Record<SupportedLocale, string> = {
			en: "Model provider credits/budget are depleted (HTTP 402). Top up your provider billing to resume building.",
			de: "Das Guthaben/Budget beim Modell-Anbieter ist aufgebraucht (HTTP 402). Bitte Abrechnung prüfen.",
			es: "El saldo o presupuesto del proveedor de modelos se agotó (HTTP 402). Revisa la facturación para seguir creando.",
			ja: "モデルプロバイダのクレジット／予算が上限に達しました（HTTP 402）。課金設定を確認してください。",
		};
		const kid: Record<SupportedLocale, string> = {
			en: "My game workshop is taking a short break — ask a grown-up to recharge it, and play your games below meanwhile!",
			de: "Meine Spiele-Werkstatt macht kurz Pause — sag kurz Mama oder Papa Bescheid und spiel solange deine Spiele unten!",
			es: "Mi taller de juegos está descansando un momento — ¡avisa a un adulto para recargarlo y mientras juega a tus juegos de abajo!",
			ja: "ゲーム工房は今ちょっとお休み中だよ — おうちの人にチャージをお願いして、そのあいだ下のゲームで遊んでね！",
		};
		return { code: "credits_depleted", parent, kid };
	}
	if (
		/\b429\b/.test(d) ||
		d.includes("rate limit") ||
		d.includes("resource_exhausted") ||
		d.includes("too many requests") ||
		d.includes("quota exceeded")
	) {
		const parent: Record<SupportedLocale, string> = {
			en: "Model API rate limit hit (HTTP 429). Requests recover automatically after a short pause.",
			de: "Modell-API-Rate-Limit erreicht (HTTP 429). Nach einer kurzen Pause geht es automatisch weiter.",
			es: "Se alcanzó el límite de peticiones de la API (HTTP 429). Se recuperará automáticamente tras una breve pausa.",
			ja: "モデルAPIのレート制限に達しました（HTTP 429）。少し待つと自動で回復します。",
		};
		const kid: Record<SupportedLocale, string> = {
			en: "Whoa, lots of game ideas at once! Give me a quick breather and try again in a minute.",
			de: "Hui, ganz schön viele Spielideen auf einmal! Gib mir kurz eine kleine Pause und probier es gleich nochmal.",
			es: "¡Guau, cuántas ideas a la vez! Dame un pequeño respiro e inténtalo de nuevo en un minuto.",
			ja: "わぁ、アイデアがいっぱいだね！ちょっと一息いれたら、1分後にもういちど試してね。",
		};
		return { code: "rate_limited", parent, kid };
	}
	if (/\b50[234]\b/.test(d) || d.includes("overloaded") || d.includes("unavailable") || d.includes("timeout")) {
		const parent: Record<SupportedLocale, string> = {
			en: "Model provider is temporarily unavailable (HTTP 5xx/timeout).",
			de: "Der Modell-Anbieter ist gerade vorübergehend nicht erreichbar (HTTP 5xx/Timeout).",
			es: "El proveedor de modelos no está disponible temporalmente (HTTP 5xx/timeout).",
			ja: "モデルプロバイダが一時的に利用できません（HTTP 5xx／タイムアウト）。",
		};
		const kid: Record<SupportedLocale, string> = {
			en: "My workshop computer is momentarily busy — try again in a moment!",
			de: "Mein Werkstatt-Computer hängt gerade kurz — probier es gleich noch einmal!",
			es: "El ordenador de mi taller está un poco ocupado — ¡inténtalo de nuevo en un momento!",
			ja: "工房のコンピュータが今ちょっと混み合ってるよ — 少ししてからもういちど試してね！",
		};
		return { code: "provider_outage", parent, kid };
	}
	const snippet = rawDetail.slice(0, 180);
	const parent: Record<SupportedLocale, string> = {
		en: `Model error: ${snippet}`,
		de: `Modellfehler: ${snippet}`,
		es: `Error del modelo: ${snippet}`,
		ja: `モデルエラー: ${snippet}`,
	};
	const kid: Record<SupportedLocale, string> = {
		en: "Oops, something got stuck — tap me and try again!",
		de: "Huch, da hat kurz etwas geklemmt — tippe mich einfach nochmal an!",
		es: "¡Uy, algo se atascó un momento! ¡Tócame e inténtalo de nuevo!",
		ja: "あれっ、ちょっと引っかかっちゃった — もういちどタップしてみてね！",
	};
	return { code: "unknown_error", parent, kid };
}

/** Escapes special RegExp metacharacters for literal pattern matching. */
export function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Strips ASCII control characters (`0x00..0x1f`, `0x7f`) and line/tag-break characters from untrusted prompt inputs. */
export function sanitizePromptText(text: string, maxLength = 240): string {
	let out = "";
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		const ch = text[i]!;
		if (code <= 0x1f || code === 0x7f || ch === "<" || ch === ">") {
			out += " ";
		} else {
			out += ch;
		}
	}
	return out.replace(/\s+/g, " ").trim().slice(0, maxLength);
}

/** Extracts top positive (`likes`) and negative (`dislikes`) preference tags sorted by affinity. */
export function summarizePreferences(
	preferences: readonly PreferenceRow[],
	maxLikes = 5,
	maxDislikes = 4,
): { readonly likes: readonly string[]; readonly dislikes: readonly string[] } {
	const likes = [...preferences]
		.filter((p) => p.affinity > 0)
		.sort((a, b) => b.affinity - a.affinity)
		.slice(0, maxLikes)
		.map((p) => p.tag);
	const dislikes = [...preferences]
		.filter((p) => p.affinity < 0)
		.sort((a, b) => a.affinity - b.affinity)
		.slice(0, maxDislikes)
		.map((p) => p.tag);
	return { likes, dislikes };
}

/** Escapes HTML special characters for safe `<title>` and text embedding. */
export function escapeHtmlText(text: string): string {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

function hasControlChar(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		if (c <= 0x1f || c === 0x7f) return true;
	}
	return false;
}

function parseIpv6Groups(raw: string): readonly number[] | null {
	let s = raw;
	const zone = s.indexOf("%");
	if (zone >= 0) s = s.slice(0, zone);
	if (!s.includes(":")) return null;
	// Handle trailing dotted IPv4 tail (e.g. `::ffff:169.254.169.254`, `64:ff9b::169.254.169.254`)
	const lastColon = s.lastIndexOf(":");
	const tail = s.slice(lastColon + 1);
	if (tail.includes(".")) {
		const octets = tail.split(".");
		if (octets.length !== 4) return null;
		const nums = octets.map((o) => (/^\d{1,3}$/.test(o) ? Number(o) : -1));
		if (nums.some((n) => n < 0 || n > 255)) return null;
		const hi = ((nums[0]! << 8) | nums[1]!).toString(16);
		const lo = ((nums[2]! << 8) | nums[3]!).toString(16);
		s = `${s.slice(0, lastColon + 1)}${hi}:${lo}`;
	}
	const halves = s.split("::");
	if (halves.length > 2) return null;
	const left = halves[0] ? halves[0].split(":") : [];
	const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
	const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
	if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
	const parts = [...left, ...new Array<string>(missing).fill("0"), ...right];
	if (parts.length !== 8) return null;
	const groups: number[] = [];
	for (const p of parts) {
		if (!/^[0-9a-f]{1,4}$/.test(p)) return null;
		groups.push(Number.parseInt(p, 16));
	}
	return groups;
}

function isBlockedIpv4(a: number, b: number, c: number, d: number): boolean {
	if (a === 0) return true; // 0.0.0.0/8 unspecified
	if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
	if (a === 100 && b === 100 && c === 100 && d === 200) return true; // Alibaba IMDS
	return false;
}

/** Checks whether an IPv4 or IPv6 literal lies in a blocked SSRF range (metadata/link-local/unspecified/NAT64-mapped). */
export function isBlockedIpAddress(rawIp: string): boolean {
	const ip = rawIp
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, "");
	if (ip === "") return true;
	const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
	if (v4) {
		const octets = [Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4])];
		if (octets.some((n) => n > 255)) return true;
		return isBlockedIpv4(octets[0]!, octets[1]!, octets[2]!, octets[3]!);
	}
	const g = parseIpv6Groups(ip);
	if (g !== null) {
		// Unspecified `::` / `0:0:0:0:0:0:0:0`
		if (g.every((n) => n === 0)) return true;
		// Link-local `fe80::/10`
		if ((g[0]! & 0xffc0) === 0xfe80) return true;
		// AWS IPv6 IMDS `fd00:ec2::254`
		if (
			g[0] === 0xfd00 &&
			g[1] === 0x0ec2 &&
			g[2] === 0 &&
			g[3] === 0 &&
			g[4] === 0 &&
			g[5] === 0 &&
			g[6] === 0 &&
			g[7] === 0x0254
		) {
			return true;
		}
		// IPv4-mapped (`::ffff:0:0/96`), IPv4-translated (`::ffff:0:0:0/96`), IPv4-compatible (`::/96`), NAT64 (`64:ff9b::/96`, `64:ff9b:1::/48`)
		const isMapped = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff;
		const isTranslated = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0;
		const isCompat =
			g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && (g[6]! !== 0 || g[7]! > 1);
		const isNat64 = g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
		const isNat64Local = g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001;
		if (isMapped || isTranslated || isCompat || isNat64 || isNat64Local) {
			return isBlockedIpv4((g[6]! >> 8) & 0xff, g[6]! & 0xff, (g[7]! >> 8) & 0xff, g[7]! & 0xff);
		}
		// 6to4 (`2002::/16`) embeds IPv4 in groups 1 and 2
		if (g[0] === 0x2002) {
			return isBlockedIpv4((g[1]! >> 8) & 0xff, g[1]! & 0xff, (g[2]! >> 8) & 0xff, g[2]! & 0xff);
		}
	}
	return false;
}

/** Validates an outbound HTTP(S) service URL (speech service / external asset API), blocking SSRF targets. */
export function validateOutboundServiceUrl(
	raw: string,
	options: { readonly allowQuery?: boolean } = {},
): string | null {
	const trimmed = raw.trim().replace(/\/+$/, "");
	if (trimmed === "") return "";
	if (hasControlChar(trimmed)) return null;
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return null;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
	if (parsed.username !== "" || parsed.password !== "") return null;
	if ((!options.allowQuery && parsed.search !== "") || parsed.hash !== "") return null;
	const host = parsed.hostname
		.toLowerCase()
		.replace(/^\[|\]$/g, "")
		.replace(/\.+$/, "");
	if (host === "" || isBlockedIpAddress(host) || host === "metadata.google.internal" || host === "metadata.goog") {
		return null;
	}
	return parsed.search ? parsed.href : parsed.href.replace(/\/+$/, "");
}

/** Validates a browser-facing asset base URL (empty, safe origin-relative path, or valid http(s) URL without CSP breakers). */
export function isSafeAssetBaseUrl(raw: string): boolean {
	const trimmed = raw.trim();
	if (trimmed === "") return true;
	if (/[\s,;'"<>\\`*]/.test(trimmed) || hasControlChar(trimmed) || trimmed.includes("..")) return false;
	if (trimmed.startsWith("/")) {
		return !trimmed.startsWith("//") && /^\/[A-Za-z0-9._/-]*$/.test(trimmed);
	}
	return validateOutboundServiceUrl(trimmed) !== null;
}

/** Validates a local relative asset path (`packs/...` or `gen/...`), blocking traversal, backslashes & script breakout. */
export function safeLocalAssetRel(rawRel: string): string | null {
	if (rawRel.includes("?") || rawRel.includes("#") || rawRel.includes("\\")) return null;
	let decoded: string;
	try {
		decoded = decodeURIComponent(rawRel);
	} catch {
		return null;
	}
	const clean = decoded.replace(/^\/+/, "");
	if (
		clean === "" ||
		clean.includes("..") ||
		clean.includes("\\") ||
		hasControlChar(clean) ||
		/[<>'"`?#]/.test(clean) ||
		!/^(?:packs|gen)\/.+\.(?:png|jpg|jpeg|webp|svg|mp3|ogg|wav|js)$/i.test(clean)
	) {
		return null;
	}
	return clean;
}

/** Builds a clean ASCII filename slug from any Unicode title (supports German umlauts & general NFD diacritics). */
export function slugifyGameTitle(title: string): string {
	const cleaned = title
		.toLowerCase()
		.replaceAll("ä", "ae")
		.replaceAll("ö", "oe")
		.replaceAll("ü", "ue")
		.replaceAll("ß", "ss")
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 64);
	return cleaned || "arcade-game";
}

export const SANDBOX_TRAPS: readonly {
	readonly re: RegExp;
	readonly msg: string;
	readonly check?: (match: string) => boolean;
}[] = [
	{
		re: /\blocalStorage\b|\bsessionStorage\b/,
		msg: "Uses localStorage/sessionStorage (blocked in sandboxed iframe). Keep scores in memory.",
	},
	{ re: /\bdocument\.cookie\b/, msg: "References document.cookie (blocked in sandboxed iframe)." },
	{ re: /\beval\s*\(|\bnew\s+Function\s*\(/, msg: "Uses eval() or new Function() (blocked by CSP)." },
	{
		re: /\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bEventSource\b/,
		msg: "Attempts outbound network calls (fetch/XMLHttpRequest/WebSocket are blocked by connect-src 'none').",
	},
	{
		re: /<meta\b[^>]{0,2048}>/gi,
		msg: "Uses <meta http-equiv='refresh'> (disallowed in sandboxed game pages).",
		check: (tag: string) => /\bhttp-equiv\s*=\s*["']?refresh\b/i.test(tag),
	},
	{
		re: /<\s*(?:iframe|object|embed)\b/i,
		msg: "Embeds <iframe>/<object>/<embed> inside a game page (disallowed).",
	},
];

/** Linear O(N) `<meta ...>` scanner immune to quadratic regex backtracking on unclosed `<meta ` sequences. */
function forEachMetaTag(html: string, cb: (tag: string, start: number, end: number) => boolean | undefined): void {
	const lower = html.toLowerCase();
	let pos = 0;
	while (pos < lower.length) {
		const idx = lower.indexOf("<meta", pos);
		if (idx < 0) break;
		const after = lower.charCodeAt(idx + 5);
		const boundary = Number.isNaN(after) || after <= 32 || after === 47 || after === 62;
		if (!boundary) {
			pos = idx + 5;
			continue;
		}
		const gt = html.indexOf(">", idx + 5);
		if (gt < 0) break;
		if (cb(html.slice(idx, gt + 1), idx, gt + 1) === true) return;
		pos = gt + 1;
	}
}

/** Evaluates a `SANDBOX_TRAPS` rule safely in O(N) time without mutating global `RegExp.lastIndex`. */
export function matchesSandboxTrap(trap: (typeof SANDBOX_TRAPS)[number], html: string): boolean {
	if (trap.check === undefined) return trap.re.test(html);
	let hit = false;
	forEachMetaTag(html, (tag) => {
		if (trap.check!(tag)) {
			hit = true;
			return true;
		}
		return false;
	});
	return hit;
}

export const PERF_TRAPS: readonly { readonly re: RegExp; readonly msg: string }[] = [
	{
		re: /ctx\.filter\s*=\s*["'][^"']{0,120}blur/i,
		msg: "Uses ctx.filter blur() which causes frame drops on Chromebooks.",
	},
	{
		re: /setInterval\s*\([^,]{1,128},\s*(?:[0-9]|1[0-5])\s*\)/,
		msg: "Uses tight setInterval(<=15ms); prefer requestAnimationFrame with delta-time.",
	},
];

const ASSET_FILE_TLDS = new Set([
	"png",
	"jpg",
	"jpeg",
	"webp",
	"gif",
	"svg",
	"ico",
	"bmp",
	"mp3",
	"ogg",
	"wav",
	"m4a",
	"js",
	"mjs",
	"cjs",
	"ts",
	"tsx",
	"css",
	"json",
	"wasm",
	"bin",
	"html",
	"rc",
	"beta",
	"alpha",
]);

/** O(N) linear email detector (zero regex backtracking even on 512 KB adversarial inputs; ignores `@2x.png`/`@1.0.0-rc`). */
function containsEmailAddress(text: string): boolean {
	const isLocal = (c: number) =>
		(c >= 48 && c <= 57) ||
		(c >= 65 && c <= 90) ||
		(c >= 97 && c <= 122) ||
		c === 46 ||
		c === 95 ||
		c === 37 ||
		c === 43 ||
		c === 45;
	const isDomain = (c: number) =>
		(c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 46 || c === 45;
	let at = text.indexOf("@");
	while (at >= 0) {
		let l = at - 1;
		while (l >= 0 && at - l <= 64 && isLocal(text.charCodeAt(l))) l--;
		const localLen = at - 1 - l;
		if (localLen >= 1) {
			let r = at + 1;
			while (r < text.length && r - at <= 253 && isDomain(text.charCodeAt(r))) r++;
			const domain = text.slice(at + 1, r);
			if (
				/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z]{2,}$/i.test(domain)
			) {
				const tld = domain.slice(domain.lastIndexOf(".") + 1).toLowerCase();
				if (!ASSET_FILE_TLDS.has(tld)) return true;
			}
		}
		at = text.indexOf("@", at + 1);
	}
	return false;
}

const PRIVACY_PATTERNS: readonly { readonly re: RegExp; readonly msg: string }[] = [
	{
		re: /(?:(?:\+|00)\d{1,3}[\s.-]?)?(?:\(0?\d{2,4}\)[\s.-]?|0\d{2,4}[\s./-])\d{3,4}[\s.-]?\d{3,5}\b/,
		msg: "Phone number pattern detected.",
	},
	{ re: /\b[a-z0-9-]{1,63}\.tail[a-z0-9-]{0,63}\.ts\.net\b/i, msg: "Private Tailscale hostname detected." },
	{ re: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/, msg: "Private Tailscale CGNAT IP detected." },
	{
		re: /\b(?:192\.168|10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/,
		msg: "Private LAN IP address detected.",
	},
	{ re: /\/(?:Users|home)\/[A-Za-z0-9._-]{1,64}\//, msg: "Local workstation/server filesystem path detected." },
	{
		re: /https?:\/\/(?:www\.)?(?:google-analytics|googletagmanager|facebook|doubleclick|mixpanel|posthog|sentry)\./i,
		msg: "External analytics/tracker URL detected.",
	},
];

// Only redact genuinely binary media base64 blobs whose decoded magic header matches real image/audio/font bytes.
const SAFE_BINARY_DATA_URI_RE =
	/data:(?:image\/(?:png|jpeg|jpg|webp|gif|bmp|x-icon)|audio\/[a-z0-9.+-]{1,32}|font\/[a-z0-9.+-]{1,32}|application\/octet-stream);base64,([A-Za-z0-9+/=]+)/gi;
const TEXTUAL_DATA_URI_RE =
	/data:(?:image\/svg\+xml|text\/[a-z0-9.+-]{1,32})(?:;[a-z0-9=+-]{1,32}){0,4};base64,([A-Za-z0-9+/=]+)/gi;
const URLENC_TEXTUAL_DATA_URI_RE =
	/data:(?:image\/svg\+xml|text\/[a-z0-9.+-]{1,32})(?:;[a-z0-9=+-]{1,32}){0,4},([^"'`\s<>]+)/gi;

function hasValidBinaryMediaMagic(bytes: Uint8Array): boolean {
	if (bytes.length < 4) return false;
	const b0 = bytes[0]!;
	const b1 = bytes[1]!;
	const b2 = bytes[2]!;
	const b3 = bytes[3]!;
	// PNG
	if (b0 === 0x89 && b1 === 0x50 && b2 === 0x4e && b3 === 0x47) return true;
	// JPEG
	if (b0 === 0xff && b1 === 0xd8 && b2 === 0xff) return true;
	// GIF
	if (b0 === 0x47 && b1 === 0x49 && b2 === 0x46 && b3 === 0x38) return true;
	// RIFF (WebP / WAV)
	if (b0 === 0x52 && b1 === 0x49 && b2 === 0x46 && b3 === 0x46) return true;
	// OGG
	if (b0 === 0x4f && b1 === 0x67 && b2 === 0x67 && b3 === 0x53) return true;
	// MP3 (ID3 or MPEG frame sync)
	if ((b0 === 0x49 && b1 === 0x44 && b2 === 0x33) || (b0 === 0xff && (b1 & 0xe0) === 0xe0)) return true;
	// BMP / ICO
	if ((b0 === 0x42 && b1 === 0x4d) || (b0 === 0x00 && b1 === 0x00 && b2 === 0x01 && b3 === 0x00)) return true;
	// WOFF / WOFF2 / TTF / OTF / FLAC
	if (
		(b0 === 0x77 && b1 === 0x4f && b2 === 0x46 && (b3 === 0x46 || b3 === 0x32)) ||
		(b0 === 0x00 && b1 === 0x01 && b2 === 0x00 && b3 === 0x00) ||
		(b0 === 0x4f && b1 === 0x54 && b2 === 0x54 && b3 === 0x4f) ||
		(b0 === 0x66 && b1 === 0x4c && b2 === 0x61 && b3 === 0x43)
	) {
		return true;
	}
	return false;
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
	auml: "ä",
	Auml: "Ä",
	ouml: "ö",
	Ouml: "Ö",
	uuml: "ü",
	Uuml: "Ü",
	szlig: "ß",
	eacute: "é",
	egrave: "è",
	aacute: "á",
	iacute: "í",
	oacute: "ó",
	uacute: "ú",
	ntilde: "ñ",
	apos: "'",
	quot: '"',
	amp: "&",
	shy: "",
};

function decodeBasicHtmlEntities(input: string): string {
	return input.replace(/&(?:#0*(\d{1,7})|#x0*([0-9a-f]{1,6})|([a-zA-Z]{2,8}));?/g, (m, dec, hex, name) => {
		if (dec) {
			const cp = Number.parseInt(dec, 10);
			if (cp === 173) return "";
			return cp >= 32 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
		}
		if (hex) {
			const cp = Number.parseInt(hex, 16);
			if (cp === 0xad) return "";
			return cp >= 32 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
		}
		return name && Object.hasOwn(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name]! : m;
	});
}

function decodeJsAndCssEscapes(input: string): string {
	return input
		.replace(/\\u\{([0-9a-fA-F]{1,6})\}/g, (m, hex: string) => {
			const cp = Number.parseInt(hex, 16);
			return cp >= 32 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
		})
		.replace(/\\u([0-9a-fA-F]{4})/g, (m, hex: string) => {
			const cp = Number.parseInt(hex, 16);
			return cp >= 32 && cp <= 0xffff ? String.fromCodePoint(cp) : m;
		})
		.replace(/\\x([0-9a-fA-F]{2})/g, (m, hex: string) => {
			const cp = Number.parseInt(hex, 16);
			return cp >= 32 ? String.fromCodePoint(cp) : m;
		})
		.replace(/\\([0-9a-fA-F]{2,6})[ \t]?/g, (m, hex: string) => {
			const cp = Number.parseInt(hex, 16);
			return cp >= 32 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
		});
}

/** Scans HTML/text for personal/private terms and infra leaks (binary-safe, NFKC/HTML/JS/CSS-escape normalized, O(N) safe). */
export function scanPrivacyLeaks(html: string, blocklist: readonly string[]): readonly string[] {
	// Decode textual/SVG base64 and percent-encoded data URIs; only redact binary blobs with valid media magic headers.
	const decodedTextUris: string[] = [];
	const withDecodedSvg = html
		.replace(TEXTUAL_DATA_URI_RE, (_m, b64: string) => {
			try {
				decodedTextUris.push(Buffer.from(b64, "base64").toString("utf8"));
			} catch {}
			return "data:textual;base64,SCANNED";
		})
		.replace(URLENC_TEXTUAL_DATA_URI_RE, (_m, payload: string) => {
			try {
				decodedTextUris.push(decodeURIComponent(payload));
			} catch {
				decodedTextUris.push(payload);
			}
			return "data:textual,SCANNED";
		});
	const stripped = withDecodedSvg.replace(SAFE_BINARY_DATA_URI_RE, (_m, b64: string) => {
		try {
			const headBytes = Buffer.from(b64.slice(0, 16), "base64");
			if (hasValidBinaryMediaMagic(headBytes)) return "data:binary;base64,REDACTED";
			decodedTextUris.push(Buffer.from(b64, "base64").toString("utf8"));
		} catch {}
		return "data:binary;base64,SCANNED";
	});
	const combined = decodedTextUris.length > 0 ? `${stripped}\n${decodedTextUris.join("\n")}` : stripped;
	const text = decodeJsAndCssEscapes(decodeBasicHtmlEntities(combined))
		.replace(/[\u00ad\u200b-\u200f\u2060\ufeff]/g, "")
		.normalize("NFKC");
	const leaks: string[] = [];
	if (containsEmailAddress(text)) leaks.push("Email address detected in exported HTML.");
	for (const { re, msg } of PRIVACY_PATTERNS) {
		if (re.test(text)) leaks.push(msg);
	}
	// Expand multi-word / hyphenated personal names (never hyphen-split hostnames containing `.`!).
	const expanded: string[] = [];
	for (const raw of blocklist) {
		const trimmed = raw.trim().normalize("NFKC");
		if (trimmed.length >= 2) expanded.push(trimmed);
		if (!trimmed.includes(".")) {
			for (const part of trimmed.split(/[\s-]+/)) {
				if (part.length >= 3) expanded.push(part);
			}
		}
	}
	const uniqueTerms = [...new Set(expanded)];
	for (const term of uniqueTerms) {
		const escaped = escapeRegExp(term);
		// Match Unicode word boundaries + optional English/German possessive ('s / s)
		const re = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?:['’]?s)?(?![\\p{L}\\p{N}])`, "iu");
		if (re.test(text)) {
			leaks.push(`Blocked personal term detected ("${term}") — remove personal names before exporting.`);
		}
	}
	return leaks;
}

/** Strips HTML comments (linear O(N) including HTML5 `--!>` closers) and author/generator/creator/refresh meta tags. */
export function stripMetadataForExport(html: string): string {
	// Linear O(N) HTML comment strip (never quadratic on unclosed `<!--` sequences)
	const parts: string[] = [];
	let pos = 0;
	while (pos < html.length) {
		const start = html.indexOf("<!--", pos);
		if (start < 0) {
			parts.push(html.slice(pos));
			break;
		}
		parts.push(html.slice(pos, start));
		const endStandard = html.indexOf("-->", start + 4);
		const endBang = html.indexOf("--!>", start + 4);
		let end = -1;
		let closeLen = 0;
		if (endStandard >= 0 && (endBang < 0 || endStandard <= endBang)) {
			end = endStandard;
			closeLen = 3;
		} else if (endBang >= 0) {
			end = endBang;
			closeLen = 4;
		}
		if (end < 0) {
			parts.push(html.slice(start));
			break;
		}
		pos = end + closeLen;
	}
	const noComments = parts.join("");
	const out: string[] = [];
	let last = 0;
	forEachMetaTag(noComments, (tag, start, end) => {
		if (
			/\bname\s*=\s*["']?(?:author|generator|creator)\b/i.test(tag) ||
			/\bhttp-equiv\s*=\s*["']?refresh\b/i.test(tag)
		) {
			out.push(noComments.slice(last, start));
			last = end;
		}
		return false;
	});
	if (last === 0) return noComments;
	out.push(noComments.slice(last));
	return out.join("");
}

const DOWNLOAD_BTN_MARKER = "data-arcade-download-game";

const DOWNLOAD_LABELS: Readonly<Record<SupportedLocale, string>> = {
	en: "Download Game",
	de: "Spiel herunterladen",
	es: "Descargar juego",
	ja: "ゲームをダウンロード",
};

/** Injects a self-contained offline Download Game button into exported HTML (localized EN/DE/ES/JA). */
export function buildDownloadButtonSnippet(filename: string, language = "en"): string {
	const label = DOWNLOAD_LABELS[normalizeLocale(language)];
	const cleanStem = slugifyGameTitle(filename.replace(/\.html$/i, ""));
	const safeName = JSON.stringify(`${cleanStem}.html`).replaceAll("<", "\\u003c").replaceAll("-->", "--\\>");
	return (
		`<button ${DOWNLOAD_BTN_MARKER}="1" type="button" aria-label="${label}" ` +
		`style="position:fixed;right:12px;bottom:12px;z-index:2147483647;padding:8px 14px;border-radius:999px;` +
		`border:1px solid rgba(255,255,255,.35);background:rgba(15,23,42,.84);color:#f8fafc;` +
		`font:700 13px/1 system-ui,-apple-system,sans-serif;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.35)">` +
		`⬇ ${label}</button>` +
		`<script>(function(){var b=document.querySelector('[${DOWNLOAD_BTN_MARKER}]');if(!b)return;` +
		`b.addEventListener('click',function(){var s='<!DOCTYPE html>\\n'+document.documentElement.outerHTML;` +
		`var blob=new Blob([s],{type:'text/html;charset=utf-8'});var u=URL.createObjectURL(blob);` +
		`var a=document.createElement('a');a.href=u;a.download=${safeName};document.body.appendChild(a);a.click();` +
		`setTimeout(function(){URL.revokeObjectURL(u);a.remove();},1000);});})();</script>`
	);
}

/**
 * Static gameplay-fairness & anti-softlock checks for kid-friendly HTML5 arcade games:
 * - Flags finite ammo/projectile counters without auto-regeneration or dynamic respawn refills (prevents boss softlocks).
 * - Flags hardcoded deep floor constants (`const FLOOR_Y = 560`) that clip characters on 620px viewports.
 * - Flags combat player-damage logic without invulnerability frames (prevents instant stunlock deaths).
 */
export function detectGameplayFairnessFindings(html: string): readonly string[] {
	const findings: string[] = [];
	// 1. Finite ammo softlock check (decremented ammo counter with no regen/reload/refill/respawn loop)
	const ammoDecRe = /\b(shurikens|ammo|arrows|bombs|bullets|missiles|fireballs|kunai|bolts)\s*(?:--|-=\s*[1-9])/i;
	const ammoMatch = ammoDecRe.exec(html);
	if (ammoMatch) {
		const name = ammoMatch[1]!;
		const esc = escapeRegExp(name);
		const hasRefill = new RegExp(
			`(?:regen|recharge|reload|refill|respawn|ammoTimer|${esc}Timer|${esc}Regen|${esc}Cooldown|${esc}\\s*=\\s*Math\\.min\\s*\\()`,
			"i",
		).test(html);
		if (!hasRefill) {
			findings.push(
				`Potential ammo softlock: "${name}" is consumed without an auto-regeneration, reload, or arena-refill mechanism. Add steady regen or arena refills so players can never get stuck at 0.`,
			);
		}
	}
	// 2. Hardcoded deep floor Y constant (clips feet on ~627px tablet/Chromebook viewports)
	const floorMatch = /\b(?:const|let|var)\s+(FLOOR_Y|GROUND_Y)\s*=\s*(?:5[0-9]{2}|[6-9][0-9]{2})\b/.exec(html);
	if (floorMatch) {
		const floorName = escapeRegExp(floorMatch[1]!);
		const isResponsiveLater = new RegExp(
			`${floorName}\\s*=[^;\\n]{0,80}(?:innerHeight|height|canvas\\.height)`,
			"i",
		).test(html);
		if (!isResponsiveLater) {
			findings.push(
				"Hardcoded FLOOR_Y/GROUND_Y >= 500px risks clipping characters off-screen on 620-650px viewports. Compute floor Y responsively from canvas height (e.g. Math.round(height * 0.81)).",
			);
		}
	}
	// 3. Player combat damage without invulnerability frames (stunlock prevention)
	const hasPlayerDamage =
		/\b(?:player\.hp|hero\.hp|hearts|playerHp)\s*(?:--|-=)/i.test(html) && /\b(?:enemies|boss)\b/i.test(html);
	if (hasPlayerDamage && !/\b(?:invuln\w*|iFrames?|hurtCooldown|damageCooldown|hitCooldown|hurtTimer)\b/i.test(html)) {
		findings.push(
			"Player combat damage detected without invulnerability frames (invulnTimer/invulnerable). Add >= 1.0s I-frames and knockback to prevent instant stunlock.",
		);
	}
	// 4. Unbounded particle/projectile push without removal (Chromebook memory/FPS leak)
	const pushMatch = /\b(particles|projectiles)\s*\.push\s*\(/.exec(html);
	if (pushMatch) {
		const arrName = escapeRegExp(pushMatch[1]!);
		const hasCleanup = new RegExp(
			`\\b${arrName}\\s*(?:\\.splice\\s*\\(|\\.shift\\s*\\(|\\.pop\\s*\\(|=\\s*${arrName}\\.filter\\s*\\(|\\.length\\s*=)`,
		).test(html);
		if (!hasCleanup) {
			findings.push(
				`Unbounded "${pushMatch[1]}" array: items are pushed without splice/filter/shift cleanup, which leaks memory and degrades 60 FPS on Chromebooks.`,
			);
		}
	}
	return findings;
}

/** Static 60-FPS, sandbox, and privacy audit of an HTML5 game page. */
export function analyzeGameHtml(
	html: string,
	settings: PipelineSettings,
	extraBlocklist: readonly string[] = [],
): AuditResult {
	const findings: string[] = [];
	let score = 100;
	const sizeKb = Math.max(1, Math.round(html.length / 1024));
	if (html.length > 600_000) {
		return {
			grade: "D",
			score: 0,
			sizeKb,
			passed: false,
			findings: [`HTML size is ${sizeKb} KB (exceeds hard 512 KB audit safety limit).`],
			privacyLeaks: [],
		};
	}

	if (sizeKb > settings.maxHtmlKb) {
		findings.push(`HTML size is ${sizeKb} KB (budget: ${settings.maxHtmlKb} KB).`);
		score -= 15;
	}
	if (settings.strictSandboxGuard) {
		for (const trap of SANDBOX_TRAPS) {
			if (matchesSandboxTrap(trap, html)) {
				findings.push(trap.msg);
				score -= 25;
			}
		}
	}
	if (settings.enforcePerformanceBudget) {
		for (const trap of PERF_TRAPS) {
			if (trap.re.test(html)) {
				findings.push(trap.msg);
				score -= 15;
			}
		}
		if (!/requestAnimationFrame/i.test(html)) {
			findings.push("No requestAnimationFrame loop detected.");
			score -= 10;
		}
	}
	for (const defect of detectHtmlScriptDefects(html)) {
		findings.push(defect.message);
		score -= 25;
	}
	for (const logicFinding of detectGameplayFairnessFindings(html)) {
		findings.push(logicFinding);
		score -= 10;
	}
	const combinedBlocklist = settings.strictPrivacyFilter ? [...settings.privacyBlocklist, ...extraBlocklist] : [];
	const privacyLeaks = settings.strictPrivacyFilter ? [...scanPrivacyLeaks(html, combinedBlocklist)] : [];
	if (privacyLeaks.length > 0) {
		score -= 30 * privacyLeaks.length;
		findings.push(...privacyLeaks);
	}

	score = Math.max(0, Math.min(100, score));
	const grade: AuditGrade = score >= 85 ? "A" : score >= 70 ? "B" : score >= 50 ? "C" : "D";
	return { grade, score, sizeKb, passed: privacyLeaks.length === 0 && score >= 70, findings, privacyLeaks };
}

/** Injects the offline Download Game button before `</body>` if not already present. */
export function injectDownloadButton(
	html: string,
	filename: string,
	language = "en",
): { readonly html: string; readonly injected: boolean } {
	if (html.includes(DOWNLOAD_BTN_MARKER)) return { html, injected: false };
	const snippet = buildDownloadButtonSnippet(filename, language);
	const closeBodyIdx = html.toLowerCase().lastIndexOf("</body>");
	const out =
		closeBodyIdx >= 0
			? `${html.slice(0, closeBodyIdx)}${snippet}\n${html.slice(closeBodyIdx)}`
			: `${html}\n${snippet}`;
	return { html: out, injected: true };
}

/** Sanitizes HTML for standalone sharing, runs privacy checks, and injects the offline Download button. */
export function prepareExportHtml(
	html: string,
	slug: string,
	settings: PipelineSettings,
	extraBlocklist: readonly string[] = [],
	language = "en",
): ExportPrepResult {
	const filename = `${slugifyGameTitle(slug)}.html`;
	const cleaned = stripMetadataForExport(html);
	const audit = analyzeGameHtml(cleaned, settings, extraBlocklist);
	const combinedBlocklist = settings.strictPrivacyFilter ? [...settings.privacyBlocklist, ...extraBlocklist] : [];
	const titleLeaks = settings.strictPrivacyFilter ? scanPrivacyLeaks(`${slug} ${filename}`, combinedBlocklist) : [];
	const allLeaks = [...new Set([...audit.privacyLeaks, ...titleLeaks])];
	if (allLeaks.length > 0) {
		return {
			ok: false,
			filename,
			html: "",
			privacyLeaks: allLeaks,
			findings: [...new Set([...audit.findings, ...titleLeaks])],
			injectedDownloadButton: false,
		};
	}
	const { html: out, injected } = settings.includeDownloadButton
		? injectDownloadButton(cleaned, filename, language)
		: { html: cleaned, injected: false };
	return {
		ok: true,
		filename,
		html: out,
		privacyLeaks: [],
		findings: audit.findings,
		injectedDownloadButton: injected,
	};
}

/** Builds an original, non-repetitive Surprise Me! brief tailored to the child's age band & learned preferences. */
export function buildSurpriseBrief({
	ageBand,
	language,
	preferences,
	existingTitles,
	twist,
}: {
	readonly ageBand: AgeBand;
	readonly language: string;
	readonly preferences: readonly PreferenceRow[];
	readonly existingTitles: readonly string[];
	readonly twist?: string;
}): string {
	const { likes, dislikes } = summarizePreferences(preferences, 5, 4);

	const ageGuidance =
		ageBand === "young"
			? "Target a younger player (age <= 9): joyful, forgiving hitboxes, big touch controls (>= 64px), bright visual feedback, instant fun in 5 seconds, minimal text."
			: ageBand === "tween"
				? "Target a tween player (age 10-12): tight responsive controls, meaningful upgrades or power-ups, combo multipliers, escalating waves or mini-bosses, strong replayability."
				: "Target a teen player (age 13+): crisp arcade skill ceiling, tactical depth, clean HUD, distinct risk/reward mechanics, and tight game feel.";

	const parts: string[] = [
		`Invent ONE completely original HTML5 arcade game (spoken & UI language: ${language}).`,
		ageGuidance,
		"Do NOT clone or repeat any existing game concept — invent a fresh core mechanic and theme.",
	];
	if (likes.length > 0) parts.push(`Observed favorite tags/mechanics: ${likes.join(", ")}.`);
	if (dislikes.length > 0) parts.push(`Avoid previously disliked elements: ${dislikes.join(", ")}.`);
	if (existingTitles.length > 0) {
		const safeTitles = existingTitles
			.slice(0, 12)
			.map((t) => sanitizePromptText(t, 80))
			.filter(Boolean);
		if (safeTitles.length > 0) parts.push(`Already built titles (must be distinct): ${safeTitles.join(", ")}.`);
	}
	const cleanTwist = sanitizePromptText(twist ?? "", 200);
	if (cleanTwist) parts.push(`Requested player twist: <twist>${cleanTwist}</twist>.`);
	return parts.join(" ");
}
