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
	if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved / 255.255.255.255 broadcast
	return false;
}

/** Checks whether an IPv4 or IPv6 literal lies in a blocked SSRF range (metadata/link-local/unspecified/multicast/NAT64). */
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
		// Deprecated IPv6 site-local `fec0::/10`
		if ((g[0]! & 0xffc0) === 0xfec0) return true;
		// Multicast `ff00::/8`
		if ((g[0]! & 0xff00) === 0xff00) return true;
		// RFC 6052 local-use NAT64 `64:ff9b:1::/48` (blocked broadly across all prefix lengths)
		if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return true;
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
		// IPv4-mapped (`::ffff:0:0/96`), IPv4-translated (`::ffff:0:0:0/96`), IPv4-compatible (`::/96`), NAT64 (`64:ff9b::/96`)
		const isMapped = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff;
		const isTranslated = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0;
		const isCompat =
			g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && (g[6]! !== 0 || g[7]! > 1);
		const isNat64 = g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
		if (isMapped || isTranslated || isCompat || isNat64) {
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
	if (
		host === "" ||
		isBlockedIpAddress(host) ||
		host === "metadata.google.internal" ||
		host.endsWith(".metadata.google.internal") ||
		host === "metadata.goog" ||
		host.endsWith(".metadata.goog") ||
		host === "instance-data.ec2.internal" ||
		host.endsWith(".instance-data.ec2.internal")
	) {
		return null;
	}
	return parsed.search ? parsed.href : parsed.href.replace(/\/+$/, "");
}

/** Validates a browser-facing asset base URL (empty, safe origin-relative path with >=1 segment, or valid http(s) URL). */
export function isSafeAssetBaseUrl(raw: string): boolean {
	const trimmed = raw.trim();
	if (trimmed === "") return true;
	if (/[\s,;'"<>\\`*]/.test(trimmed) || hasControlChar(trimmed) || trimmed.includes("..")) return false;
	if (trimmed.startsWith("/")) {
		return !trimmed.startsWith("//") && /^\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(trimmed);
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

export const OFFLINE_CSP_META =
	"<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval' blob:; style-src 'unsafe-inline' data:; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none';\">";

const HTML_RAW_SKIP_TAGS = ["script", "style", "textarea", "title", "xmp", "noembed", "noframes", "noscript"] as const;

const JS_SCRIPT_MIME_TYPES = new Set([
	"",
	"text/javascript",
	"application/javascript",
	"module",
	"text/ecmascript",
	"application/ecmascript",
	"text/x-javascript",
	"application/x-javascript",
	"text/x-ecmascript",
	"application/x-ecmascript",
	"text/jscript",
	"text/livescript",
	"text/javascript1.0",
	"text/javascript1.1",
	"text/javascript1.2",
	"text/javascript1.3",
	"text/javascript1.4",
	"text/javascript1.5",
]);

export function isHtmlAsciiSpace(code: number): boolean {
	return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d;
}

/** O(N) 1:1 ASCII-only lowercaser (maps `65..90 -> 97..122`, guaranteeing `out.length === s.length` even with `İ` U+0130). */
export function toAsciiLower(s: string): string {
	const n = s.length;
	let first = -1;
	for (let i = 0; i < n; i++) {
		const c = s.charCodeAt(i);
		if (c >= 65 && c <= 90) {
			first = i;
			break;
		}
	}
	if (first < 0) return s;
	const parts: string[] = [s.slice(0, first)];
	const buf = new Uint16Array(Math.min(4096, n - first));
	let bufLen = 0;
	for (let i = first; i < n; i++) {
		const c = s.charCodeAt(i);
		buf[bufLen++] = c >= 65 && c <= 90 ? c + 32 : c;
		if (bufLen === buf.length) {
			parts.push(String.fromCharCode(...buf));
			bufLen = 0;
		}
	}
	if (bufLen > 0) parts.push(String.fromCharCode(...buf.subarray(0, bufLen)));
	return parts.join("");
}

export function isTagNameBoundary(code: number): boolean {
	return Number.isNaN(code) || isHtmlAsciiSpace(code) || code === 47 || code === 62;
}

function isAsciiAlpha(code: number): boolean {
	return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isScriptStateBoundary(code: number): boolean {
	return isHtmlAsciiSpace(code) || code === 47 || code === 62;
}

const HTML_VOID_ELEMENTS = new Set([
	"area",
	"base",
	"br",
	"col",
	"embed",
	"hr",
	"img",
	"input",
	"link",
	"meta",
	"param",
	"source",
	"track",
	"wbr",
]);

const HTML_SPECIAL_ELEMENTS = new Set([
	"address",
	"applet",
	"area",
	"article",
	"aside",
	"base",
	"basefont",
	"bgsound",
	"blockquote",
	"body",
	"br",
	"button",
	"caption",
	"center",
	"col",
	"colgroup",
	"dd",
	"details",
	"dir",
	"div",
	"dl",
	"dt",
	"embed",
	"fieldset",
	"figcaption",
	"figure",
	"footer",
	"form",
	"frame",
	"frameset",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"head",
	"header",
	"hgroup",
	"hr",
	"html",
	"iframe",
	"img",
	"input",
	"keygen",
	"li",
	"link",
	"listing",
	"main",
	"marquee",
	"menu",
	"meta",
	"nav",
	"noembed",
	"noframes",
	"noscript",
	"object",
	"ol",
	"p",
	"param",
	"plaintext",
	"pre",
	"script",
	"search",
	"section",
	"select",
	"source",
	"style",
	"summary",
	"table",
	"tbody",
	"td",
	"template",
	"textarea",
	"tfoot",
	"th",
	"thead",
	"title",
	"tr",
	"track",
	"ul",
	"wbr",
	"xmp",
]);

const SVG_HTML_INTEGRATION_POINTS = new Set(["foreignobject", "desc", "title"]);
const MATH_TEXT_INTEGRATION_POINTS = new Set(["mi", "mo", "mn", "ms", "mtext"]);

// HTML5 §13.2.6.5 foreign-content breakout start tags (plus `<font>` with `color`/`face`/`size`).
const FOREIGN_BREAKOUT_START_TAGS = new Set([
	"b",
	"big",
	"blockquote",
	"body",
	"br",
	"center",
	"code",
	"dd",
	"div",
	"dl",
	"dt",
	"em",
	"embed",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"head",
	"hr",
	"i",
	"img",
	"li",
	"listing",
	"menu",
	"meta",
	"nobr",
	"ol",
	"p",
	"pre",
	"ruby",
	"s",
	"small",
	"span",
	"strong",
	"strike",
	"sub",
	"sup",
	"table",
	"tt",
	"u",
	"ul",
	"var",
]);

const MAX_FOREIGN_STACK_DEPTH = 512;

type ForeignFrame = {
	readonly ns: "html" | "svg" | "math";
	readonly tag: string;
	readonly isHtmlIp: boolean;
	readonly isMathTextIp: boolean;
};

/** Returns true if an HTML opening tag ends with an HTML5 self-closing `/>` outside attribute values. */
export function isSelfClosingTag(openTag: string): boolean {
	const n = openTag.length;
	let i = n > 0 && openTag.charCodeAt(0) === 60 ? 1 : 0;
	// 0 = TAG_NAME, 1 = BEFORE_ATTR, 2 = ATTR_NAME, 3 = AFTER_ATTR_NAME, 4 = BEFORE_VAL
	let state = 0;
	while (i < n) {
		const c = openTag.charCodeAt(i);
		if (state === 0) {
			if (c === 62) return false;
			if (c === 47) {
				if (i + 1 < n && openTag.charCodeAt(i + 1) === 62) return true;
				state = 1;
			} else if (isHtmlAsciiSpace(c)) {
				state = 1;
			}
			i++;
		} else if (state === 1) {
			if (c === 62) return false;
			if (c === 47) {
				if (i + 1 < n && openTag.charCodeAt(i + 1) === 62) return true;
				i++;
			} else if (isHtmlAsciiSpace(c)) {
				i++;
			} else {
				state = 2;
				i++;
			}
		} else if (state === 2) {
			if (c === 62) return false;
			if (c === 61) {
				state = 4;
			} else if (isHtmlAsciiSpace(c)) {
				state = 3;
			} else if (c === 47) {
				if (i + 1 < n && openTag.charCodeAt(i + 1) === 62) return true;
				state = 1;
			}
			i++;
		} else if (state === 3) {
			if (c === 62) return false;
			if (isHtmlAsciiSpace(c)) {
				i++;
			} else if (c === 61) {
				state = 4;
				i++;
			} else if (c === 47) {
				if (i + 1 < n && openTag.charCodeAt(i + 1) === 62) return true;
				state = 1;
				i++;
			} else {
				state = 2;
			}
		} else {
			if (c === 62) return false;
			if (isHtmlAsciiSpace(c)) {
				i++;
			} else if (c === 34 || c === 39) {
				const qEnd = openTag.indexOf(c === 34 ? '"' : "'", i + 1);
				if (qEnd < 0) return false;
				i = qEnd + 1;
				state = 1;
			} else {
				while (i < n) {
					const vc = openTag.charCodeAt(i);
					if (vc === 62) return false;
					if (isHtmlAsciiSpace(vc)) {
						i++;
						break;
					}
					i++;
				}
				state = 1;
			}
		}
	}
	return false;
}

function extractTagNameLower(tagToken: string, startOffset: number): string {
	let j = startOffset;
	while (j < tagToken.length && !isTagNameBoundary(tagToken.charCodeAt(j))) j++;
	return toAsciiLower(tagToken.slice(startOffset, j));
}

/**
 * HTML5 §13.2.6 foreign-content context tracker for `<svg>` and `<math>` elements:
 * - Tracks SVG HTML integration points (`<foreignObject>`, `<desc>`, `<title>`) and MathML integration points
 *   (`<annotation-xml encoding="text/html|application/xhtml+xml">`, `<mi>`, `<mo>`, `<mn>`, `<ms>`, `<mtext>`).
 * - Handles HTML5 §13.2.6.5 foreign-content breakout tags so `<![CDATA[...]]>` and raw/RCDATA rules stay synchronized.
 */
export class HtmlForeignContext {
	readonly #stack: ForeignFrame[] = [];

	/** True when the adjusted current node is in SVG or MathML namespace (`<![CDATA[...]]>` active per HTML5 §13.2.5.42). */
	get inForeignNamespace(): boolean {
		const top = this.#stack.at(-1);
		return top !== undefined && top.ns !== "html";
	}

	/**
	 * True when the current node is in SVG/MathML foreign content and NOT an HTML/MathML-text integration point:
	 * start tags like `<title>`, `<style>`, `<textarea>`, `<xmp>`, `<noembed>`, `<noframes>`, `<noscript>`, `<plaintext>`
	 * are tokenized in Data state rather than HTML RCDATA/RAWTEXT/PLAINTEXT.
	 */
	get suppressHtmlRawTags(): boolean {
		const top = this.#stack.at(-1);
		return top !== undefined && top.ns !== "html" && !top.isHtmlIp && !top.isMathTextIp;
	}

	#shouldProcessStartTagInHtml(tagName: string): boolean {
		const top = this.#stack.at(-1);
		if (top === undefined || top.ns === "html") return true;
		if (top.isMathTextIp && tagName !== "mglyph" && tagName !== "malignmark") return true;
		if (top.ns === "math" && top.tag === "annotation-xml" && tagName === "svg") return true;
		if (top.isHtmlIp) return true;
		return false;
	}

	#pushFrame(frame: ForeignFrame): void {
		if (this.#stack.length < MAX_FOREIGN_STACK_DEPTH) {
			this.#stack.push(frame);
		}
	}

	#popToHtmlOrIntegrationPoint(): void {
		while (this.#stack.length > 0) {
			const top = this.#stack.at(-1)!;
			if (top.ns === "html" || top.isHtmlIp || top.isMathTextIp) break;
			this.#stack.pop();
		}
	}

	#closeHtmlTagFrom(tagName: string, startIdx: number): void {
		for (let idx = startIdx; idx >= 0; idx--) {
			const frame = this.#stack[idx]!;
			if (frame.ns === "html" && frame.tag === tagName) {
				this.#stack.length = idx;
				return;
			}
			if (frame.ns !== "html" || HTML_SPECIAL_ELEMENTS.has(frame.tag)) {
				return;
			}
		}
	}

	onOpenTag(openTag: string): void {
		const tagName = extractTagNameLower(openTag, 1);
		if (tagName === "") return;
		const selfClosing = isSelfClosingTag(openTag);
		if (this.#shouldProcessStartTagInHtml(tagName)) {
			if (tagName === "svg" || tagName === "math") {
				if (!selfClosing) {
					this.#pushFrame({ ns: tagName, tag: tagName, isHtmlIp: false, isMathTextIp: false });
				}
			} else if (this.#stack.length > 0 && !HTML_VOID_ELEMENTS.has(tagName)) {
				this.#pushFrame({ ns: "html", tag: tagName, isHtmlIp: false, isMathTextIp: false });
			}
			return;
		}
		const isBreakout =
			FOREIGN_BREAKOUT_START_TAGS.has(tagName) ||
			(tagName === "font" &&
				(readTagAttr(openTag, "color") !== null ||
					readTagAttr(openTag, "face") !== null ||
					readTagAttr(openTag, "size") !== null));
		if (isBreakout) {
			this.#popToHtmlOrIntegrationPoint();
			if (this.#stack.length > 0 && !HTML_VOID_ELEMENTS.has(tagName)) {
				this.#pushFrame({ ns: "html", tag: tagName, isHtmlIp: false, isMathTextIp: false });
			}
			return;
		}
		if (selfClosing) return;
		const ns = this.#stack.at(-1)!.ns;
		if (ns === "svg") {
			this.#pushFrame({
				ns: "svg",
				tag: tagName,
				isHtmlIp: SVG_HTML_INTEGRATION_POINTS.has(tagName),
				isMathTextIp: false,
			});
		} else if (ns === "math") {
			const isMathTextIp = MATH_TEXT_INTEGRATION_POINTS.has(tagName);
			let isHtmlIp = false;
			if (tagName === "annotation-xml") {
				const enc = toAsciiLower(decodeBasicHtmlEntities(readTagAttr(openTag, "encoding") ?? "").trim());
				isHtmlIp = enc === "text/html" || enc === "application/xhtml+xml";
			}
			this.#pushFrame({ ns: "math", tag: tagName, isHtmlIp, isMathTextIp });
		}
	}

	onCloseTag(closeTag: string): void {
		if (this.#stack.length === 0) return;
		const tagName = extractTagNameLower(closeTag, 2);
		if (tagName === "") return;
		const top = this.#stack.at(-1)!;
		if (top.ns === "html") {
			this.#closeHtmlTagFrom(tagName, this.#stack.length - 1);
			return;
		}
		if (tagName === "br" || tagName === "p") {
			this.#popToHtmlOrIntegrationPoint();
			return;
		}
		for (let idx = this.#stack.length - 1; idx >= 0; idx--) {
			const frame = this.#stack[idx]!;
			if (frame.ns === "html") {
				this.#closeHtmlTagFrom(tagName, idx);
				return;
			}
			if (frame.tag === tagName) {
				this.#stack.length = idx;
				return;
			}
		}
	}
}

/**
 * Linear O(N) HTML5 `<script>` end-tag scanner implementing HTML5 §13.2.5.15–31
 * (script data, script data escaped, and script data double-escaped states) plus SVG/MathML foreign CDATA/comment handling.
 * `start` must point immediately after the opening `<script ...>` tag's closing `>`.
 */
export function findScriptEnd(
	html: string,
	lower: string,
	start: number,
	inForeignContent = false,
): { readonly closeStart: number; readonly closeEnd: number } | null {
	const n = html.length;
	if (inForeignContent) {
		let i = start;
		while (i < n) {
			const lt = html.indexOf("<", i);
			if (lt < 0) return null;
			if (html.startsWith("<![CDATA[", lt)) {
				const cdataEnd = html.indexOf("]]>", lt + 9);
				if (cdataEnd < 0) return null;
				i = cdataEnd + 3;
				continue;
			}
			if (lower.startsWith("<!--", lt)) {
				const commentEnd = skipHtmlComment(html, lt);
				if (commentEnd < 0) return null;
				i = commentEnd;
				continue;
			}
			if (lower.startsWith("</script", lt) && isScriptStateBoundary(lower.charCodeAt(lt + 8))) {
				const closeGt = findTagEnd(html, lt);
				if (closeGt < 0) return null;
				return { closeStart: lt, closeEnd: closeGt + 1 };
			}
			if (isAsciiAlpha(lower.charCodeAt(lt + 1))) {
				const tagEnd = findTagEnd(html, lt);
				const tagName = extractTagNameLower(lower.slice(lt, tagEnd >= 0 ? tagEnd + 1 : n), 1);
				if (
					FOREIGN_BREAKOUT_START_TAGS.has(tagName) ||
					(tagName === "font" &&
						tagEnd >= 0 &&
						(readTagAttr(html.slice(lt, tagEnd + 1), "color") !== null ||
							readTagAttr(html.slice(lt, tagEnd + 1), "face") !== null ||
							readTagAttr(html.slice(lt, tagEnd + 1), "size") !== null))
				) {
					return { closeStart: lt, closeEnd: lt };
				}
			}
			i = lt + 1;
		}
		return null;
	}
	// 0 = script data, 1 = script data escaped, 2 = script data double escaped
	let state = 0;
	let dashes = 0;
	let i = start;

	while (i < n) {
		const c = lower.charCodeAt(i);
		if (state === 0) {
			if (c === 60) {
				if (lower.startsWith("<!--", i)) {
					state = 1;
					dashes = 2;
					i += 4;
					continue;
				}
				if (lower.startsWith("</script", i) && isScriptStateBoundary(lower.charCodeAt(i + 8))) {
					const closeGt = findTagEnd(html, i);
					if (closeGt < 0) return null;
					return { closeStart: i, closeEnd: closeGt + 1 };
				}
			}
			i++;
			continue;
		}
		if (c === 45) {
			dashes = dashes < 2 ? dashes + 1 : 2;
			i++;
			continue;
		}
		if (c === 62) {
			if (dashes === 2) {
				state = 0;
			}
			dashes = 0;
			i++;
			continue;
		}
		if (c === 60) {
			dashes = 0;
			if (state === 1) {
				if (lower.startsWith("</script", i) && isScriptStateBoundary(lower.charCodeAt(i + 8))) {
					const closeGt = findTagEnd(html, i);
					if (closeGt < 0) return null;
					return { closeStart: i, closeEnd: closeGt + 1 };
				}
				if (lower.startsWith("<script", i) && isScriptStateBoundary(lower.charCodeAt(i + 7))) {
					state = 2;
					i += 8;
					continue;
				}
			} else if (lower.startsWith("</script", i) && isScriptStateBoundary(lower.charCodeAt(i + 8))) {
				state = 1;
				i += 9;
				continue;
			}
			i++;
			continue;
		}
		dashes = 0;
		i++;
	}
	return null;
}

/**
 * Skips a single HTML start tag (`<tag ...>`), ASCII-alpha end tag (`</tag ...>`), foreign `<![CDATA[...]]>`,
 * or HTML5 bogus comment / DOCTYPE (`<!...>`, `<?...>`, non-alpha `</...>`) starting at `lt`.
 * Restricts quote-aware `findTagEnd` strictly to ASCII-alpha start/end tags per HTML5 §13.2.5 and updates `foreign`.
 */
export function skipHtmlTagOrMarkup(
	html: string,
	lt: number,
	foreign?: HtmlForeignContext,
): { readonly end: number; readonly isStartTag: boolean; readonly closed: boolean } | null {
	if (foreign?.inForeignNamespace && html.startsWith("<![CDATA[", lt)) {
		const cdataEnd = html.indexOf("]]>", lt + 9);
		return { end: cdataEnd >= 0 ? cdataEnd + 3 : html.length, isStartTag: false, closed: cdataEnd >= 0 };
	}
	const nextCode = html.charCodeAt(lt + 1);
	if (isAsciiAlpha(nextCode)) {
		const tagEnd = findTagEnd(html, lt);
		const end = tagEnd >= 0 ? tagEnd + 1 : html.length;
		if (tagEnd >= 0 && foreign !== undefined) {
			foreign.onOpenTag(html.slice(lt, end));
		}
		return { end, isStartTag: true, closed: tagEnd >= 0 };
	}
	if (nextCode === 47) {
		const afterSlash = html.charCodeAt(lt + 2);
		if (isAsciiAlpha(afterSlash)) {
			const tagEnd = findTagEnd(html, lt);
			const end = tagEnd >= 0 ? tagEnd + 1 : html.length;
			if (tagEnd >= 0 && foreign !== undefined) {
				foreign.onCloseTag(html.slice(lt, end));
			}
			return { end, isStartTag: false, closed: tagEnd >= 0 };
		}
		const gt = html.indexOf(">", lt + 2);
		return { end: gt >= 0 ? gt + 1 : html.length, isStartTag: false, closed: gt >= 0 };
	}
	if (nextCode === 33 || nextCode === 63) {
		const gt = html.indexOf(">", lt + 2);
		return { end: gt >= 0 ? gt + 1 : html.length, isStartTag: false, closed: gt >= 0 };
	}
	return null;
}

/** Normalizes a `<script type="...">` attribute value (decoding HTML entities and stripping MIME parameters). */
export function parseScriptType(rawAttrValue: string | null): string {
	if (rawAttrValue === null) return "";
	return decodeBasicHtmlEntities(rawAttrValue).split(";", 1)[0]!.trim().toLowerCase();
}

/** Returns whether a normalized `<script type>` MIME essence is executed as JavaScript by browsers. */
export function isExecutableScriptType(normalizedType: string): boolean {
	return JS_SCRIPT_MIME_TYPES.has(normalizedType);
}

/** Skips an HTML comment starting at `start` (`<!--`), handling HTML5 `<!-->`, `<!--->`, `-->`, and `--!>`. Returns exclusive end or -1. */
export function skipHtmlComment(html: string, start: number): number {
	if (!html.startsWith("<!--", start)) return -1;
	if (html.startsWith("<!-->", start)) return start + 5;
	if (html.startsWith("<!--->", start)) return start + 6;
	const endStd = html.indexOf("-->", start + 4);
	const endBang = html.indexOf("--!>", start + 4);
	if (endStd >= 0 && (endBang < 0 || endStd <= endBang)) return endStd + 3;
	if (endBang >= 0) return endBang + 4;
	return -1;
}

/**
 * Quote-aware linear O(N) HTML tag-end finder: locates the closing `>` of a tag starting at `start`,
 * ignoring `>` inside single- or double-quoted attribute values per HTML5 tokenization rules.
 */
export function findTagEnd(html: string, start: number): number {
	const n = html.length;
	let i = start < n && html.charCodeAt(start) === 60 ? start + 1 : start;
	// 0 = TAG_NAME, 1 = BEFORE_ATTR, 2 = ATTR_NAME, 3 = AFTER_ATTR_NAME, 4 = BEFORE_VAL
	let state = 0;
	while (i < n) {
		const c = html.charCodeAt(i);
		if (state === 0) {
			if (c === 62) return i;
			if (isHtmlAsciiSpace(c) || c === 47) state = 1;
			i++;
		} else if (state === 1) {
			if (c === 62) return i;
			if (isHtmlAsciiSpace(c) || c === 47) {
				i++;
			} else {
				state = 2;
				i++;
			}
		} else if (state === 2) {
			if (c === 62) return i;
			if (c === 61) {
				state = 4;
			} else if (isHtmlAsciiSpace(c)) {
				state = 3;
			} else if (c === 47) {
				state = 1;
			}
			i++;
		} else if (state === 3) {
			if (c === 62) return i;
			if (isHtmlAsciiSpace(c)) {
				i++;
			} else if (c === 61) {
				state = 4;
				i++;
			} else if (c === 47) {
				state = 1;
				i++;
			} else {
				state = 2;
			}
		} else {
			if (c === 62) return i;
			if (isHtmlAsciiSpace(c)) {
				i++;
			} else if (c === 34 || c === 39) {
				const qEnd = html.indexOf(c === 34 ? '"' : "'", i + 1);
				if (qEnd < 0) return -1;
				i = qEnd + 1;
				state = 1;
			} else {
				while (i < n) {
					const vc = html.charCodeAt(i);
					if (vc === 62) return i;
					if (isHtmlAsciiSpace(vc)) {
						i++;
						break;
					}
					i++;
				}
				state = 1;
			}
		}
	}
	return -1;
}

/**
 * Quote-aware linear O(N) HTML opening-tag attribute iterator (HTML5 tokenization rules):
 * handles double-quoted, single-quoted, unquoted (including embedded quotes/slashes/equals), and boolean attributes.
 * Return `true` from `cb` to stop early.
 */
export function forEachTagAttr(openTag: string, cb: (name: string, value: string) => boolean | undefined): void {
	const n = openTag.length;
	let i = n > 0 && openTag.charCodeAt(0) === 60 ? 1 : 0;
	// Skip tag name
	while (
		i < n &&
		!isHtmlAsciiSpace(openTag.charCodeAt(i)) &&
		openTag.charCodeAt(i) !== 47 &&
		openTag.charCodeAt(i) !== 62
	) {
		i++;
	}
	while (i < n) {
		while (i < n && (isHtmlAsciiSpace(openTag.charCodeAt(i)) || openTag.charCodeAt(i) === 47)) i++;
		if (i >= n || openTag.charCodeAt(i) === 62) break;
		const nameStart = i;
		// Per HTML5 before-attribute-name state, a leading `=` starts the attribute name rather than a value.
		if (openTag.charCodeAt(i) === 61) i++;
		while (
			i < n &&
			!isHtmlAsciiSpace(openTag.charCodeAt(i)) &&
			openTag.charCodeAt(i) !== 61 &&
			openTag.charCodeAt(i) !== 47 &&
			openTag.charCodeAt(i) !== 62
		) {
			i++;
		}
		const attrName = toAsciiLower(openTag.slice(nameStart, i));
		while (i < n && isHtmlAsciiSpace(openTag.charCodeAt(i))) i++;
		let value = "";
		if (i < n && openTag.charCodeAt(i) === 61) {
			i++;
			while (i < n && isHtmlAsciiSpace(openTag.charCodeAt(i))) i++;
			if (i < n) {
				const q = openTag.charCodeAt(i);
				if (q === 34 || q === 39) {
					const endQ = openTag.indexOf(q === 34 ? '"' : "'", i + 1);
					if (endQ < 0) {
						value = openTag.slice(i + 1);
						if (cb(attrName, value) === true) return;
						break;
					}
					value = openTag.slice(i + 1, endQ);
					i = endQ + 1;
				} else if (q !== 62) {
					const valStart = i;
					while (i < n && !isHtmlAsciiSpace(openTag.charCodeAt(i)) && openTag.charCodeAt(i) !== 62) i++;
					value = openTag.slice(valStart, i);
				}
			}
		}
		if (cb(attrName, value) === true) return;
	}
}

/** Quote-aware O(N) attribute reader on a single opening HTML tag (returns first match per HTML5; ignores `data-src` for `src`). */
export function readTagAttr(openTag: string, targetName: string): string | null {
	const target = toAsciiLower(targetName);
	let found: string | null = null;
	forEachTagAttr(openTag, (name, value) => {
		if (name === target) {
			found = value;
			return true;
		}
		return false;
	});
	return found;
}

/** Finds the end (exclusive) of a raw/RCDATA/PLAINTEXT HTML element (`<script>`, `<style>`, `<textarea>`, `<title>`, `<xmp>`, `<noembed>`, `<noframes>`, `<noscript>`, `<plaintext>`) starting at `lt`. Returns -1 if not matched or inside foreign `<svg>`/`<math>` content. */
export function skipRawHtmlElement(
	html: string,
	lower: string,
	lt: number,
	exceptTag?: string,
	foreign?: HtmlForeignContext,
): number {
	if (foreign?.suppressHtmlRawTags) return -1;
	const n = html.length;
	if (
		exceptTag !== "plaintext" &&
		lower.startsWith("<plaintext", lt) &&
		isTagNameBoundary(lower.charCodeAt(lt + 10))
	) {
		return n;
	}
	for (const tag of HTML_RAW_SKIP_TAGS) {
		if (tag === exceptTag) continue;
		if (!lower.startsWith(`<${tag}`, lt)) continue;
		const after = lower.charCodeAt(lt + 1 + tag.length);
		if (!isTagNameBoundary(after)) continue;
		const openEnd = findTagEnd(html, lt);
		if (openEnd < 0) return n;
		if (tag === "script") {
			const scriptEnd = findScriptEnd(html, lower, openEnd + 1);
			return scriptEnd !== null ? scriptEnd.closeEnd : n;
		}
		const closeNeedle = `</${tag}`;
		let search = openEnd + 1;
		while (search < n) {
			const closeIdx = lower.indexOf(closeNeedle, search);
			if (closeIdx < 0) return n;
			const closeAfter = lower.charCodeAt(closeIdx + closeNeedle.length);
			if (isTagNameBoundary(closeAfter)) {
				const closeGt = findTagEnd(html, closeIdx);
				return closeGt >= 0 ? closeGt + 1 : n;
			}
			search = closeIdx + closeNeedle.length;
		}
		return n;
	}
	return -1;
}

/**
 * Prologue-anchored O(N) `<head>` injector: skips ONLY an optional leading UTF-8 BOM, HTML5 ASCII whitespace,
 * HTML comments, `<!doctype ...>`, and `<html ...>` (with quote-aware `findTagEnd`).
 * If the immediate next token is `<head>`, inserts `snippet` right after `<head ...>`; otherwise inserts
 * `<head>\n${snippet}\n</head>` immediately BEFORE that token so `<div>`/`<script>`/`<textarea>` before `<head>`
 * can NEVER bypass `OFFLINE_CSP_META` or `STORAGE_SHIM_SCRIPT`.
 */
export function injectIntoHead(html: string, snippet: string): string {
	const n = html.length;
	const lower = toAsciiLower(html);
	const bomEnd = n > 0 && html.charCodeAt(0) === 0xfeff ? 1 : 0;
	let pos = bomEnd;
	let seenDoctype = false;
	let seenHtml = false;

	while (pos < n) {
		while (pos < n && isHtmlAsciiSpace(html.charCodeAt(pos))) pos++;
		if (pos >= n) break;
		if (lower.startsWith("<!--", pos)) {
			const commentEnd = skipHtmlComment(html, pos);
			if (commentEnd < 0) break;
			pos = commentEnd;
			continue;
		}
		if (!seenDoctype && !seenHtml && lower.startsWith("<!doctype", pos)) {
			const after = lower.charCodeAt(pos + 9);
			if (Number.isNaN(after) || isHtmlAsciiSpace(after) || after === 62) {
				const gt = html.indexOf(">", pos + 9);
				if (gt < 0) break;
				seenDoctype = true;
				pos = gt + 1;
				continue;
			}
		}
		if (!seenHtml && lower.startsWith("<html", pos)) {
			const after = lower.charCodeAt(pos + 5);
			if (isTagNameBoundary(after)) {
				const gt = findTagEnd(html, pos);
				if (gt < 0) break;
				seenHtml = true;
				pos = gt + 1;
				continue;
			}
		}
		break;
	}

	if (pos < n && lower.startsWith("<head", pos) && isTagNameBoundary(lower.charCodeAt(pos + 5))) {
		const gt = findTagEnd(html, pos);
		if (gt >= 0) {
			return `${html.slice(0, gt + 1)}\n${snippet}${html.slice(gt + 1)}`;
		}
	}

	if (seenDoctype || seenHtml) {
		return `${html.slice(0, pos)}\n<head>\n${snippet}\n</head>\n${html.slice(pos)}`;
	}
	return `${html.slice(0, bomEnd)}<!DOCTYPE html>\n<head>\n${snippet}\n</head>\n${html.slice(bomEnd)}`;
}

/** Strips HTML comments and raw/RCDATA/PLAINTEXT element spans in linear O(N) time, skipping normal tags quote-aware. */
function stripHtmlRawSpans(html: string): string {
	const n = html.length;
	const lower = toAsciiLower(html);
	const foreign = new HtmlForeignContext();
	const parts: string[] = [];
	let pos = 0;
	let last = 0;
	while (pos < n) {
		const lt = html.indexOf("<", pos);
		if (lt < 0) break;
		if (lower.startsWith("<!--", lt)) {
			const commentEnd = skipHtmlComment(html, lt);
			parts.push(html.slice(last, lt), " ");
			if (commentEnd < 0) return parts.join("");
			pos = commentEnd;
			last = commentEnd;
			continue;
		}
		const rawEnd = skipRawHtmlElement(html, lower, lt, undefined, foreign);
		if (rawEnd >= 0) {
			parts.push(html.slice(last, lt), " ");
			pos = rawEnd;
			last = rawEnd;
			continue;
		}
		const tag = skipHtmlTagOrMarkup(html, lt, foreign);
		if (tag !== null) {
			pos = tag.end;
			continue;
		}
		pos = lt + 1;
	}
	if (last === 0) return html;
	parts.push(html.slice(last));
	return parts.join("");
}

const JS_REGEX_PREV_KEYWORDS = new Set([
	"return",
	"throw",
	"case",
	"in",
	"of",
	"typeof",
	"void",
	"delete",
	"new",
	"else",
	"yield",
	"await",
	"do",
	"instanceof",
]);

const JS_EXPR_OPEN_KEYWORDS = new Set([
	"return",
	"throw",
	"yield",
	"await",
	"of",
	"in",
	"typeof",
	"void",
	"delete",
	"new",
	"instanceof",
	"default",
]);

const JS_EXPR_OPEN_PUNCT = new Set([
	"=",
	"(",
	"[",
	",",
	"?",
	"!",
	"~",
	"+",
	"-",
	"*",
	"/",
	"%",
	"&",
	"|",
	"^",
	"<",
	">",
	"${",
]);

function isJsLineTerminator(code: number): boolean {
	return code === 10 || code === 13 || code === 0x2028 || code === 0x2029;
}

/**
 * Single-pass O(N) JS comment (and optional string/regex) stripper that preserves `${...}` template expressions,
 * terminates line comments & regexes on all ECMAScript LineTerminators (`\n`, `\r`, `\u2028`, `\u2029`),
 * handles Annex B `<!--` / line-start `-->` comments, and tracks block vs expression `{}` so block-closing `}`
 * properly allows regex literals (`{} /"/`).
 */
function stripJsComments(code: string, stripStrings: boolean): string {
	const n = code.length;
	const out: string[] = [];
	const braceStack: { readonly isBlock: boolean; readonly isTemplate: boolean; readonly savedTernary: number }[] = [];
	const parenStack: {
		readonly isCtrl: boolean;
		readonly fnExpr: boolean;
		readonly savedTernary: number;
	}[] = [];
	let i = 0;
	let canRegex = true;
	let lastWord = "";
	let lastTok = "";
	let atLineStart = true;
	let sawNewline = false;
	let ternaryDepth = 0;
	let prevWasTernaryColon = false;
	let awaitingFnParen: "expr" | "decl" | null = null;
	let awaitingClassBrace: { readonly isExpr: boolean; readonly parenDepth: number } | null = null;
	let lastClosedParenFnExpr = false;
	let wasExprBeforeAsync = false;

	const isExpressionStart = (tok: string, word: string, newlineSince: boolean): boolean => {
		if (tok === ":") {
			return prevWasTernaryColon || braceStack.at(-1)?.isBlock === false;
		}
		if (JS_EXPR_OPEN_PUNCT.has(tok)) return true;
		if (word !== "" && JS_EXPR_OPEN_KEYWORDS.has(word)) {
			if ((word === "return" || word === "yield") && newlineSince) return false;
			return true;
		}
		return false;
	};

	const skipLineComment = (startAt: number) => {
		let j = startAt;
		while (j < n && !isJsLineTerminator(code.charCodeAt(j))) j++;
		if (j >= n) {
			out.push(" ");
			i = n;
			return;
		}
		out.push(" \n");
		i = code.charCodeAt(j) === 13 && code.charCodeAt(j + 1) === 10 ? j + 2 : j + 1;
		atLineStart = true;
		sawNewline = true;
	};

	const scanTemplateChunk = () => {
		while (i < n) {
			const ch = code.charCodeAt(i);
			if (ch === 92 && i + 1 < n) {
				if (code.charCodeAt(i + 1) === 13 && code.charCodeAt(i + 2) === 10) {
					if (!stripStrings) out.push("\\\r\n");
					else out.push("\n");
					i += 3;
				} else {
					if (!stripStrings) out.push(code[i]!, code[i + 1]!);
					else if (isJsLineTerminator(code.charCodeAt(i + 1))) out.push("\n");
					i += 2;
				}
				continue;
			}
			if (ch === 96) {
				out.push(stripStrings ? '"' : "`");
				i++;
				canRegex = false;
				lastWord = "";
				lastTok = "str";
				atLineStart = false;
				sawNewline = false;
				prevWasTernaryColon = false;
				return;
			}
			if (ch === 36 && i + 1 < n && code.charCodeAt(i + 1) === 123) {
				out.push(stripStrings ? " " : "${");
				braceStack.push({ isBlock: false, isTemplate: true, savedTernary: ternaryDepth });
				ternaryDepth = 0;
				i += 2;
				canRegex = true;
				lastWord = "";
				lastTok = "${";
				atLineStart = false;
				sawNewline = false;
				prevWasTernaryColon = false;
				return;
			}
			if (isJsLineTerminator(ch)) {
				out.push("\n");
				i += ch === 13 && code.charCodeAt(i + 1) === 10 ? 2 : 1;
				continue;
			}
			if (!stripStrings) out.push(code[i]!);
			i++;
		}
	};

	while (i < n) {
		const c = code.charCodeAt(i);
		// Line comment `//`
		if (c === 47 && i + 1 < n && code.charCodeAt(i + 1) === 47) {
			skipLineComment(i + 2);
			continue;
		}
		// Annex B HTML-like open comment `<!--`
		if (c === 60 && code.startsWith("<!--", i)) {
			skipLineComment(i + 4);
			continue;
		}
		// Annex B HTML-like close comment `-->` at start of line
		if (atLineStart && c === 45 && code.startsWith("-->", i)) {
			skipLineComment(i + 3);
			continue;
		}
		// Block comment `/* ... */`
		if (c === 47 && i + 1 < n && code.charCodeAt(i + 1) === 42) {
			const end = code.indexOf("*/", i + 2);
			const stop = end >= 0 ? end + 2 : n;
			out.push(" ");
			for (let k = i + 2; k < stop; k++) {
				const kc = code.charCodeAt(k);
				if (isJsLineTerminator(kc)) {
					out.push("\n");
					atLineStart = true;
					sawNewline = true;
					if (kc === 13 && k + 1 < stop && code.charCodeAt(k + 1) === 10) k++;
				}
			}
			i = stop;
			continue;
		}
		// Whitespace (including Unicode LineTerminators `\u2028` / `\u2029`)
		if (c <= 32 || c === 0x2028 || c === 0x2029 || c === 0x00a0 || c === 0xfeff) {
			if (isJsLineTerminator(c)) {
				out.push("\n");
				atLineStart = true;
				sawNewline = true;
				i += c === 13 && code.charCodeAt(i + 1) === 10 ? 2 : 1;
			} else {
				out.push(code[i]!);
				i++;
			}
			continue;
		}
		// Single or double quoted string
		if (c === 34 || c === 39) {
			const start = i;
			i++;
			while (i < n) {
				const sc = code.charCodeAt(i);
				if (sc === 92 && i + 1 < n) {
					if (code.charCodeAt(i + 1) === 13 && code.charCodeAt(i + 2) === 10) i += 3;
					else i += 2;
					continue;
				}
				if (sc === c) {
					i++;
					break;
				}
				if (sc === 10 || sc === 13) break;
				i++;
			}
			out.push(stripStrings ? '""' : code.slice(start, i));
			canRegex = false;
			lastWord = "";
			lastTok = "str";
			atLineStart = false;
			sawNewline = false;
			prevWasTernaryColon = false;
			awaitingFnParen = null;
			lastClosedParenFnExpr = false;
			continue;
		}
		// Template literal
		if (c === 96) {
			out.push(stripStrings ? '"' : "`");
			i++;
			awaitingFnParen = null;
			lastClosedParenFnExpr = false;
			scanTemplateChunk();
			continue;
		}
		// Regex literal `/.../`
		if (c === 47 && canRegex) {
			const start = i;
			i++;
			let inClass = false;
			while (i < n) {
				const rc = code.charCodeAt(i);
				if (rc === 92 && i + 1 < n) {
					if (isJsLineTerminator(code.charCodeAt(i + 1))) break;
					i += 2;
					continue;
				}
				if (rc === 91) inClass = true;
				else if (rc === 93) inClass = false;
				else if (rc === 47 && !inClass) {
					i++;
					while (i < n && /[a-z]/i.test(code[i]!)) i++;
					break;
				} else if (isJsLineTerminator(rc)) {
					break;
				}
				i++;
			}
			out.push(stripStrings ? " / / " : code.slice(start, i));
			canRegex = false;
			lastWord = "";
			lastTok = "regex";
			atLineStart = false;
			sawNewline = false;
			prevWasTernaryColon = false;
			awaitingFnParen = null;
			lastClosedParenFnExpr = false;
			continue;
		}
		// Opening `{`: track block vs expression so block-closing `}` sets `canRegex = true`
		if (c === 123) {
			let isBlock = true;
			if (awaitingClassBrace !== null && parenStack.length === awaitingClassBrace.parenDepth) {
				isBlock = !awaitingClassBrace.isExpr;
				awaitingClassBrace = null;
			} else if (lastTok === ")" && lastClosedParenFnExpr) {
				isBlock = false;
			} else if (isExpressionStart(lastTok, lastWord, sawNewline)) {
				isBlock = false;
			}
			braceStack.push({ isBlock, isTemplate: false, savedTernary: ternaryDepth });
			ternaryDepth = 0;
			out.push("{");
			i++;
			canRegex = true;
			lastWord = "";
			lastTok = "{";
			atLineStart = false;
			sawNewline = false;
			prevWasTernaryColon = false;
			awaitingFnParen = null;
			lastClosedParenFnExpr = false;
			continue;
		}
		// Closing `}`: resume template literal if closing `${...}`, otherwise restore regex state from block vs expression
		if (c === 125) {
			const popped = braceStack.pop();
			if (popped !== undefined) ternaryDepth = popped.savedTernary;
			if (popped?.isTemplate) {
				out.push(stripStrings ? " " : "}");
				i++;
				awaitingFnParen = null;
				lastClosedParenFnExpr = false;
				scanTemplateChunk();
				continue;
			}
			out.push("}");
			i++;
			canRegex = popped === undefined ? true : popped.isBlock;
			lastWord = "";
			lastTok = "}";
			atLineStart = false;
			sawNewline = false;
			prevWasTernaryColon = false;
			awaitingFnParen = null;
			awaitingClassBrace = null;
			lastClosedParenFnExpr = false;
			continue;
		}
		// Identifier / keyword
		if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36) {
			const start = i;
			i++;
			while (i < n) {
				const ic = code.charCodeAt(i);
				if ((ic >= 65 && ic <= 90) || (ic >= 97 && ic <= 122) || (ic >= 48 && ic <= 57) || ic === 95 || ic === 36) {
					i++;
				} else {
					break;
				}
			}
			const word = code.slice(start, i);
			out.push(word);
			const isPropName = lastTok === "." || lastTok === "?." || lastTok === "#";
			if (isPropName) {
				awaitingFnParen = null;
				lastWord = "";
				canRegex = false;
			} else {
				if (word === "async") {
					wasExprBeforeAsync = isExpressionStart(lastTok, lastWord, sawNewline);
					awaitingFnParen = null;
				} else if (word === "function") {
					const isExpr =
						lastWord === "async" && !sawNewline
							? wasExprBeforeAsync
							: isExpressionStart(lastTok, lastWord, sawNewline);
					awaitingFnParen = isExpr ? "expr" : "decl";
				} else if (word === "class") {
					const isExpr = isExpressionStart(lastTok, lastWord, sawNewline);
					awaitingClassBrace = { isExpr, parenDepth: parenStack.length };
					awaitingFnParen = null;
				} else if (awaitingFnParen !== null) {
					// Keep awaitingFnParen across optional function name identifier (`function foo(...)`)
				} else {
					awaitingFnParen = null;
				}
				lastWord = word;
				canRegex = JS_REGEX_PREV_KEYWORDS.has(word);
			}
			lastTok = "id";
			atLineStart = false;
			sawNewline = false;
			prevWasTernaryColon = false;
			lastClosedParenFnExpr = false;
			continue;
		}
		// Number
		if (c >= 48 && c <= 57) {
			const start = i;
			i++;
			while (i < n) {
				const nc = code.charCodeAt(i);
				if ((nc >= 48 && nc <= 57) || (nc >= 65 && nc <= 90) || (nc >= 97 && nc <= 122) || nc === 46 || nc === 95) {
					i++;
				} else {
					break;
				}
			}
			out.push(code.slice(start, i));
			lastWord = "";
			lastTok = "num";
			canRegex = false;
			atLineStart = false;
			sawNewline = false;
			prevWasTernaryColon = false;
			awaitingFnParen = null;
			lastClosedParenFnExpr = false;
			continue;
		}
		// `++` / `--` do not permit a regex immediately after (e.g. `i++ / 2` is division)
		if ((c === 43 && code.charCodeAt(i + 1) === 43) || (c === 45 && code.charCodeAt(i + 1) === 45)) {
			out.push(code[i]!, code[i + 1]!);
			i += 2;
			lastWord = "";
			lastTok = c === 43 ? "++" : "--";
			canRegex = false;
			atLineStart = false;
			sawNewline = false;
			prevWasTernaryColon = false;
			awaitingFnParen = null;
			lastClosedParenFnExpr = false;
			continue;
		}
		// `=>` allows a regex immediately after (and `{` after `=>` is a function body block)
		if (c === 61 && code.charCodeAt(i + 1) === 62) {
			out.push("=>");
			i += 2;
			lastWord = "";
			lastTok = "=>";
			canRegex = true;
			atLineStart = false;
			sawNewline = false;
			prevWasTernaryColon = false;
			awaitingFnParen = null;
			lastClosedParenFnExpr = false;
			continue;
		}
		// `?.` and `??` are NOT ternary `?`
		if (c === 63 && (code.charCodeAt(i + 1) === 46 || code.charCodeAt(i + 1) === 63)) {
			const two = code.slice(i, i + 2);
			out.push(two);
			i += 2;
			lastWord = "";
			lastTok = two === "??" ? "?" : "?.";
			canRegex = two === "??";
			atLineStart = false;
			sawNewline = false;
			prevWasTernaryColon = false;
			awaitingFnParen = null;
			lastClosedParenFnExpr = false;
			continue;
		}
		if (c === 40) {
			parenStack.push({
				isCtrl: lastWord === "if" || lastWord === "while" || lastWord === "for" || lastWord === "with",
				fnExpr: awaitingFnParen === "expr",
				savedTernary: ternaryDepth,
			});
			ternaryDepth = 0;
			awaitingFnParen = null;
			out.push("(");
			lastWord = "";
			lastTok = "(";
			canRegex = true;
			atLineStart = false;
			sawNewline = false;
			prevWasTernaryColon = false;
			lastClosedParenFnExpr = false;
			i++;
			continue;
		}
		if (c === 41) {
			const popped = parenStack.pop();
			if (popped !== undefined) ternaryDepth = popped.savedTernary;
			out.push(")");
			lastWord = "";
			lastTok = ")";
			canRegex = popped?.isCtrl === true;
			lastClosedParenFnExpr = popped?.fnExpr === true;
			atLineStart = false;
			sawNewline = false;
			prevWasTernaryColon = false;
			awaitingFnParen = null;
			i++;
			continue;
		}
		const ch = code[i]!;
		out.push(ch);
		if (ch === "?") {
			ternaryDepth++;
			prevWasTernaryColon = false;
		} else if (ch === ":") {
			if (ternaryDepth > 0) {
				ternaryDepth--;
				prevWasTernaryColon = true;
			} else {
				prevWasTernaryColon = false;
			}
		} else {
			prevWasTernaryColon = false;
		}
		if (ch === ";") {
			awaitingClassBrace = null;
			ternaryDepth = 0;
		}
		if (ch !== "*") awaitingFnParen = null;
		lastWord = "";
		lastTok = ch;
		canRegex = c !== 93 && c !== 125;
		atLineStart = false;
		sawNewline = false;
		lastClosedParenFnExpr = false;
		i++;
	}
	return out.join("");
}

/** Extracts executable JS (inline `<script>` blocks + HTML `on*` handler attributes) in O(N) time and strips comments/strings. */
export function extractJsForAudit(html: string, stripStrings: boolean): string {
	const n = html.length;
	const lower = toAsciiLower(html);
	const foreign = new HtmlForeignContext();
	const chunks: string[] = [];
	let sawHtmlTag = false;
	let pos = 0;

	const extractEventHandlers = (openTag: string) => {
		forEachTagAttr(openTag, (name, value) => {
			if (name.length >= 4 && name.startsWith("on") && /^on[a-z]+$/.test(name) && value) {
				chunks.push(stripJsComments(decodeBasicHtmlEntities(value), stripStrings));
			}
			return false;
		});
	};

	while (pos < n) {
		const lt = html.indexOf("<", pos);
		if (lt < 0) break;
		if (lower.startsWith("<!--", lt)) {
			sawHtmlTag = true;
			const commentEnd = skipHtmlComment(html, lt);
			if (commentEnd < 0) break;
			pos = commentEnd;
			continue;
		}
		if (lower.startsWith("<script", lt) && isTagNameBoundary(lower.charCodeAt(lt + 7))) {
			sawHtmlTag = true;
			const openEnd = findTagEnd(html, lt);
			if (openEnd < 0) break;
			const openTag = html.slice(lt, openEnd + 1);
			extractEventHandlers(openTag);
			if (foreign.suppressHtmlRawTags && isSelfClosingTag(openTag)) {
				pos = openEnd + 1;
				continue;
			}
			const scriptEnd = findScriptEnd(html, lower, openEnd + 1, foreign.suppressHtmlRawTags);
			const srcAttr = readTagAttr(openTag, "src");
			const hasExternalSrc = srcAttr !== null && srcAttr.trim() !== "";
			const rawType = parseScriptType(readTagAttr(openTag, "type"));
			const isJsType = isExecutableScriptType(rawType);
			if (!hasExternalSrc && isJsType) {
				const body = scriptEnd !== null ? html.slice(openEnd + 1, scriptEnd.closeStart) : html.slice(openEnd + 1);
				chunks.push(stripJsComments(body, stripStrings));
			}
			if (scriptEnd === null) break;
			pos = scriptEnd.closeEnd;
			continue;
		}
		const rawEnd = skipRawHtmlElement(html, lower, lt, "script", foreign);
		if (rawEnd >= 0) {
			sawHtmlTag = true;
			const rawOpenEnd = findTagEnd(html, lt);
			if (rawOpenEnd >= 0) {
				extractEventHandlers(html.slice(lt, rawOpenEnd + 1));
			}
			pos = rawEnd;
			continue;
		}
		const tag = skipHtmlTagOrMarkup(html, lt, foreign);
		if (tag !== null) {
			sawHtmlTag = true;
			if (!tag.closed) break;
			if (tag.isStartTag) {
				extractEventHandlers(html.slice(lt, tag.end));
			}
			pos = tag.end;
			continue;
		}
		pos = lt + 1;
	}

	if (!sawHtmlTag) return stripJsComments(html, stripStrings);
	return chunks.join("\n");
}

export const SANDBOX_TRAPS: readonly {
	readonly re: RegExp;
	readonly msg: string;
	readonly scope?: "js" | "html" | "meta";
	readonly check?: (match: string) => boolean;
}[] = [
	{
		re: /\blocalStorage\b|\bsessionStorage\b/,
		msg: "Uses localStorage/sessionStorage (blocked in sandboxed iframe). Keep scores in memory.",
		scope: "js",
	},
	{ re: /\bdocument\.cookie\b/, msg: "References document.cookie (blocked in sandboxed iframe).", scope: "js" },
	{ re: /\beval\s*\(|\bnew\s+Function\s*\(/, msg: "Uses eval() or new Function() (blocked by CSP).", scope: "js" },
	{
		re: /\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bEventSource\b/,
		msg: "Attempts outbound network calls (fetch/XMLHttpRequest/WebSocket are blocked by connect-src 'none').",
		scope: "js",
	},
	{
		re: /<meta\b[^>]{0,2048}>/gi,
		msg: "Uses <meta http-equiv='refresh'> (disallowed in sandboxed game pages).",
		scope: "meta",
		check: (tag: string) =>
			decodeBasicHtmlEntities(readTagAttr(tag, "http-equiv") ?? "")
				.trim()
				.toLowerCase() === "refresh",
	},
	{
		re: /<\s*(?:iframe|object|embed)\b/i,
		msg: "Embeds <iframe>/<object>/<embed> inside a game page (disallowed).",
		scope: "html",
	},
];

/**
 * Quote-aware linear O(N) `<meta ...>` scanner immune to quadratic regex backtracking,
 * `>` inside quoted attributes, and `<meta>` strings inside `<script>`/`<style>`/`<textarea>` raw spans.
 */
export function forEachMetaTag(
	html: string,
	cb: (tag: string, start: number, end: number) => boolean | undefined,
): void {
	const lower = toAsciiLower(html);
	const foreign = new HtmlForeignContext();
	const n = html.length;
	let pos = 0;
	while (pos < n) {
		const lt = lower.indexOf("<", pos);
		if (lt < 0) break;
		if (lower.startsWith("<!--", lt)) {
			const commentEnd = skipHtmlComment(html, lt);
			if (commentEnd < 0) break;
			pos = commentEnd;
			continue;
		}
		const rawEnd = skipRawHtmlElement(html, lower, lt, undefined, foreign);
		if (rawEnd >= 0) {
			pos = rawEnd;
			continue;
		}
		if (lower.startsWith("<meta", lt) && isTagNameBoundary(lower.charCodeAt(lt + 5))) {
			const gt = findTagEnd(html, lt);
			if (gt < 0) break;
			const tag = html.slice(lt, gt + 1);
			foreign.onOpenTag(tag);
			if (cb(tag, lt, gt + 1) === true) return;
			pos = gt + 1;
			continue;
		}
		const tag = skipHtmlTagOrMarkup(html, lt, foreign);
		if (tag !== null) {
			if (!tag.closed) break;
			pos = tag.end;
			continue;
		}
		pos = lt + 1;
	}
}

/** Strips `<meta http-equiv="Content-Security-Policy|refresh">` tags using quote-aware O(N) tag parsing. */
export function stripCspAndRefreshMeta(html: string): string {
	const out: string[] = [];
	let last = 0;
	forEachMetaTag(html, (tag, start, end) => {
		const httpEquiv = decodeBasicHtmlEntities(readTagAttr(tag, "http-equiv") ?? "")
			.trim()
			.toLowerCase();
		if (httpEquiv === "content-security-policy" || httpEquiv === "refresh") {
			out.push(html.slice(last, start));
			last = end;
		}
		return false;
	});
	if (last === 0) return html;
	out.push(html.slice(last));
	return out.join("");
}

/** Evaluates a `SANDBOX_TRAPS` rule safely in O(N) time without mutating global `RegExp.lastIndex`. */
export function matchesSandboxTrap(
	trap: (typeof SANDBOX_TRAPS)[number],
	html: string,
	precomputed?: { readonly jsCode?: string; readonly nonRawHtml?: string },
): boolean {
	if (trap.check !== undefined || trap.scope === "meta") {
		let hit = false;
		forEachMetaTag(html, (tag) => {
			if (trap.check ? trap.check(tag) : trap.re.test(tag)) {
				hit = true;
				return true;
			}
			return false;
		});
		return hit;
	}
	if (trap.scope === "html") {
		const nonRaw = precomputed?.nonRawHtml ?? stripHtmlRawSpans(html);
		return trap.re.test(nonRaw);
	}
	const jsCode = precomputed?.jsCode ?? extractJsForAudit(html, true);
	return trap.re.test(jsCode);
}

export const PERF_TRAPS: readonly { readonly re: RegExp; readonly msg: string }[] = [
	{
		re: /ctx\.filter\s*=\s*["'`][^"'`]{0,120}blur/i,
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
	{ re: /[a-z0-9-]\.ts\.net\b/i, msg: "Private Tailscale hostname detected." },
	{ re: /\bfd7a[:]115c[:]a1e0:/i, msg: "Private Tailscale IPv6 address detected." },
	{ re: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/, msg: "Private Tailscale CGNAT IP detected." },
	{
		re: /\b(?:192\.168|10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/,
		msg: "Private LAN IP address detected.",
	},
	{
		re: /\b(?:127\.0\.0\.1|localhost)\b/i,
		msg: "Private localhost/loopback endpoint detected.",
	},
	{
		re: /\/(?:Users|home)\/[A-Za-z0-9._-]{1,64}\/|[A-Za-z]:\\{1,2}(?:Users)\\{1,2}[A-Za-z0-9._-]{1,64}/i,
		msg: "Local workstation/server filesystem path detected.",
	},
	{
		re: /https?:\/\/(?:www\.)?(?:google-analytics|googletagmanager|facebook|doubleclick|mixpanel|posthog|sentry)\./i,
		msg: "External analytics/tracker URL detected.",
	},
];

// Only redact genuinely binary media base64 blobs whose decoded magic header matches real image/audio/font bytes.
const DATA_URI_PARAMS = `(?:;\\s*[a-z0-9_-]{1,32}=(?:[a-z0-9._+-]{1,64}|"[^"\\\\]{0,64}"|'[^'\\\\]{0,64}')){0,4}`;
// Linear O(N) base64 capture allowing optional leading & bounded interior ASCII whitespace (incl. \f per WHATWG forgiving-base64).
const B64_LEADING_WS = `[\\t\\n\\f\\r ]{0,64}`;
const B64_WITH_WS_CAPTURE = `([A-Za-z0-9+/]+(?:[\\t\\n\\f\\r ]{1,64}[A-Za-z0-9+/]+)*(?:[\\t\\n\\f\\r ]{0,64}=){0,2})`;
const SAFE_BINARY_DATA_URI_RE = new RegExp(
	`data:(?:image\\/(?:png|jpeg|jpg|webp|gif|bmp|x-icon)|audio\\/[a-z0-9.+-]{1,32}|font\\/[a-z0-9.+-]{1,32}|application\\/octet-stream)${DATA_URI_PARAMS};\\s*base64,${B64_LEADING_WS}${B64_WITH_WS_CAPTURE}`,
	"gi",
);
const TEXTUAL_MIME =
	"(?:image\\/svg\\+xml|text\\/[a-z0-9.+-]{1,32}|application\\/(?:javascript|ecmascript|x-javascript|json|xml|xhtml\\+xml|[a-z0-9.+-]{1,24}\\+(?:xml|json)))";
const TEXTUAL_DATA_URI_RE = new RegExp(
	`data:${TEXTUAL_MIME}${DATA_URI_PARAMS};\\s*base64,${B64_LEADING_WS}${B64_WITH_WS_CAPTURE}`,
	"gi",
);
const URLENC_TEXTUAL_DATA_URI_RE = new RegExp(`data:${TEXTUAL_MIME}${DATA_URI_PARAMS},([^"'\`\\s<>]+)`, "gi");

function isPngSignature(bytes: Uint8Array): boolean {
	return (
		bytes.length >= 8 &&
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47 &&
		bytes[4] === 0x0d &&
		bytes[5] === 0x0a &&
		bytes[6] === 0x1a &&
		bytes[7] === 0x0a
	);
}

/** Extracts text metadata from PNG `tEXt` and `iTXt` chunks without external dependencies (browser-bundle safe). */
function extractPngTextChunks(pngBytes: Uint8Array): {
	readonly texts: string[];
	readonly endOffset: number;
	readonly hasIend: boolean;
} {
	if (!isPngSignature(pngBytes)) return { texts: [], endOffset: pngBytes.byteLength, hasIend: false };
	const texts: string[] = [];
	const view = new DataView(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength);
	const utf8 = new TextDecoder("utf-8", { fatal: false });
	const latin1 = new TextDecoder("iso-8859-1");
	let offset = 8;
	let endOffset = pngBytes.byteLength;
	let hasIend = false;
	while (offset + 12 <= pngBytes.byteLength) {
		const len = view.getUint32(offset, false);
		const t0 = pngBytes[offset + 4]!;
		const t1 = pngBytes[offset + 5]!;
		const t2 = pngBytes[offset + 6]!;
		const t3 = pngBytes[offset + 7]!;
		const dataStart = offset + 8;
		const dataEnd = dataStart + len;
		if (len > 10 * 1024 * 1024 || dataEnd + 4 > pngBytes.byteLength) break;
		// `tEXt` = 0x74 0x45 0x58 0x74
		if (t0 === 0x74 && t1 === 0x45 && t2 === 0x58 && t3 === 0x74) {
			texts.push(latin1.decode(pngBytes.subarray(dataStart, dataEnd)).replaceAll("\0", " "));
		} else if (t0 === 0x69 && t1 === 0x54 && t2 === 0x58 && t3 === 0x74) {
			// `iTXt` = 0x69 0x54 0x58 0x74
			const chunk = pngBytes.subarray(dataStart, dataEnd);
			const z1 = chunk.indexOf(0);
			if (z1 >= 0 && z1 + 3 <= chunk.length) {
				const keyword = utf8.decode(chunk.subarray(0, z1));
				const compFlag = chunk[z1 + 1]!;
				const z2 = chunk.indexOf(0, z1 + 3);
				const z3 = z2 >= 0 ? chunk.indexOf(0, z2 + 1) : -1;
				if (z2 >= 0 && z3 >= 0) {
					const lang = utf8.decode(chunk.subarray(z1 + 3, z2));
					const trans = utf8.decode(chunk.subarray(z2 + 1, z3));
					const body = compFlag === 0 ? utf8.decode(chunk.subarray(z3 + 1)) : "";
					texts.push(`${keyword} ${lang} ${trans} ${body}`);
				} else {
					texts.push(utf8.decode(chunk).replaceAll("\0", " "));
				}
			}
		} else if (t0 === 0x49 && t1 === 0x45 && t2 === 0x4e && t3 === 0x44) {
			// `IEND`
			endOffset = dataEnd + 4;
			hasIend = true;
			break;
		}
		offset = dataEnd + 4;
	}
	return { texts, endOffset, hasIend };
}

function hasValidBinaryMediaMagic(bytes: Uint8Array): boolean {
	if (bytes.length < 4) return false;
	const b0 = bytes[0]!;
	const b1 = bytes[1]!;
	const b2 = bytes[2]!;
	const b3 = bytes[3]!;
	// PNG (full 8-byte signature)
	if (isPngSignature(bytes)) return true;
	// JPEG
	if (b0 === 0xff && b1 === 0xd8 && b2 === 0xff) return true;
	// GIF
	if (b0 === 0x47 && b1 === 0x49 && b2 === 0x46 && b3 === 0x38) return true;
	// RIFF (WebP / WAV)
	if (b0 === 0x52 && b1 === 0x49 && b2 === 0x46 && b3 === 0x46) return true;
	// OGG
	if (b0 === 0x4f && b1 === 0x67 && b2 === 0x67 && b3 === 0x53) return true;
	// MP3 (ID3 or valid MPEG audio frame sync: version != 01 reserved, layer != 00 reserved)
	if (
		(b0 === 0x49 && b1 === 0x44 && b2 === 0x33) ||
		(b0 === 0xff && (b1 & 0xe0) === 0xe0 && (b1 & 0x18) !== 0x08 && (b1 & 0x06) !== 0x00)
	) {
		return true;
	}
	// BMP (require 14-byte header with zeroed reserved bytes 6..9) / ICO
	if (
		(b0 === 0x42 &&
			b1 === 0x4d &&
			bytes.length >= 14 &&
			bytes[6] === 0 &&
			bytes[7] === 0 &&
			bytes[8] === 0 &&
			bytes[9] === 0) ||
		(b0 === 0x00 && b1 === 0x00 && b2 === 0x01 && b3 === 0x00)
	) {
		return true;
	}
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
	Tab: "\t",
	NewLine: "\n",
	nbsp: "\u00a0",
	NonBreakingSpace: "\u00a0",
	excl: "!",
	quot: '"',
	QUOT: '"',
	num: "#",
	dollar: "$",
	percnt: "%",
	amp: "&",
	AMP: "&",
	apos: "'",
	lpar: "(",
	rpar: ")",
	ast: "*",
	plus: "+",
	comma: ",",
	period: ".",
	sol: "/",
	colon: ":",
	semi: ";",
	lt: "<",
	LT: "<",
	equals: "=",
	gt: ">",
	GT: ">",
	quest: "?",
	commat: "@",
	lsqb: "[",
	lbrack: "[",
	bsol: "\\",
	rsqb: "]",
	rbrack: "]",
	Hat: "^",
	lowbar: "_",
	grave: "`",
	DiacriticalGrave: "`",
	lcub: "{",
	lbrace: "{",
	verbar: "|",
	vert: "|",
	VerticalLine: "|",
	rcub: "}",
	rbrace: "}",
	shy: "",
	zwnj: "",
	zwj: "",
	lrm: "",
	rlm: "",
	ZeroWidthSpace: "",
	NegativeVeryThinSpace: "",
	NegativeThinSpace: "",
	NegativeMediumSpace: "",
	NegativeThickSpace: "",
	NoBreak: "",
};

function decodeBasicHtmlEntities(input: string): string {
	return input.replace(/&(?:#0*(\d{1,7})|#[xX]0*([0-9a-fA-F]{1,6})|([a-zA-Z]{2,22}));?/g, (m, dec, hex, name) => {
		if (dec) {
			const cp = Number.parseInt(dec, 10);
			if (cp === 173) return "";
			if (cp === 9 || cp === 10 || cp === 12 || cp === 13) return String.fromCodePoint(cp);
			return cp >= 32 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
		}
		if (hex) {
			const cp = Number.parseInt(hex, 16);
			if (cp === 0xad) return "";
			if (cp === 9 || cp === 10 || cp === 12 || cp === 13) return String.fromCodePoint(cp);
			return cp >= 32 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
		}
		return name && Object.hasOwn(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name]! : m;
	});
}

function decodePercentEscapes(input: string): string {
	if (!input.includes("%")) return input;
	return input.replace(/%(?:[0-9a-fA-F]{2})+/g, (m) => {
		try {
			return decodeURIComponent(m);
		} catch {
			return m;
		}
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

export type PrivacyScanOptions = {
	readonly redactTerms?: boolean;
};

/**
 * Scans HTML/text for personal/private terms and infra leaks (binary-safe with PNG tEXt/iTXt inspection,
 * iterative percent/HTML/JS/CSS-escape + Unicode Cf/NFKC normalization, compound/CamelCase matching, O(N) safe).
 */
export function scanPrivacyLeaks(
	html: string,
	blocklist: readonly string[],
	opts?: PrivacyScanOptions,
): readonly string[] {
	// Decode textual/SVG/JS/JSON/XML base64 and percent-encoded data URIs without erasing raw text;
	// only redact binary blobs with valid media magic headers and no prose whitespace.
	const decodedTextUris: string[] = [];
	for (const m of html.matchAll(TEXTUAL_DATA_URI_RE)) {
		const b64 = m[1]!;
		const cleanB64 = b64.replace(/[\t\n\f\r ]+/g, "");
		try {
			decodedTextUris.push(Buffer.from(cleanB64, "base64").toString("utf8"));
		} catch {}
	}
	for (const m of html.matchAll(URLENC_TEXTUAL_DATA_URI_RE)) {
		const payload = m[1]!;
		try {
			decodedTextUris.push(decodeURIComponent(payload));
		} catch {
			decodedTextUris.push(payload);
		}
	}
	const isCleanNewlineWrappedB64 = (raw: string): boolean => {
		if (/[ \t\f]/.test(raw)) return false;
		if (!raw.includes("\n") && !raw.includes("\r")) return true;
		const lines = raw.split(/\r\n|\r|\n/).filter((ln) => ln.length > 0);
		if (lines.length <= 1) return true;
		// Real MIME/PEM base64 wrapping uses long fixed-width lines (64/76 chars); refuse short prose lines.
		for (let idx = 0; idx < lines.length - 1; idx++) {
			if (lines[idx]!.length < 40) return false;
		}
		return true;
	};
	const sliceRawAfterB64Count = (raw: string, b64CharCount: number): string => {
		let seen = 0;
		for (let idx = 0; idx < raw.length; idx++) {
			const c = raw.charCodeAt(idx);
			if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d) continue;
			if (seen >= b64CharCount) return raw.slice(idx);
			seen++;
		}
		return "";
	};
	const stripped = html.replace(SAFE_BINARY_DATA_URI_RE, (fullMatch, b64: string, offset: number, src: string) => {
		const prev = offset > 0 ? src[offset - 1] : "";
		const isQuoted = prev === '"' || prev === "'" || prev === "`";
		const wsIdx = b64.search(/[\t\n\f\r ]/);
		// In unquoted HTML/prose, ASCII whitespace terminates the data URI; never redact trailing space-separated text!
		const activeB64 = !isQuoted && wsIdx >= 0 ? b64.slice(0, wsIdx) : b64;
		const unquotedTail = !isQuoted && wsIdx >= 0 ? b64.slice(wsIdx) : "";
		const cleanB64 = activeB64.replace(/[\t\n\f\r ]+/g, "");
		try {
			const headBytes = Buffer.from(cleanB64.slice(0, 24), "base64");
			if (hasValidBinaryMediaMagic(headBytes)) {
				if (isPngSignature(headBytes)) {
					const pngBytes = Buffer.from(cleanB64, "base64");
					const { texts, endOffset, hasIend } = extractPngTextChunks(pngBytes);
					for (const chunkText of texts) {
						if (chunkText.trim()) decodedTextUris.push(chunkText);
					}
					if (hasIend) {
						if (endOffset < pngBytes.byteLength) {
							const iendB64Chars = Math.floor((endOffset * 4) / 3);
							const trailingRaw = sliceRawAfterB64Count(activeB64, iendB64Chars);
							if (trailingRaw.trim()) decodedTextUris.push(trailingRaw);
							const trailingUtf8 = new TextDecoder("utf-8", { fatal: false }).decode(
								pngBytes.subarray(endOffset),
							);
							if (trailingUtf8.trim()) decodedTextUris.push(trailingUtf8);
						}
						return `data:binary;base64,REDACTED${unquotedTail}`;
					}
					return isCleanNewlineWrappedB64(activeB64) ? `data:binary;base64,REDACTED${unquotedTail}` : fullMatch;
				}
				return isCleanNewlineWrappedB64(activeB64) ? `data:binary;base64,REDACTED${unquotedTail}` : fullMatch;
			}
			decodedTextUris.push(Buffer.from(cleanB64, "base64").toString("utf8"));
		} catch {}
		return fullMatch;
	});
	const combined = decodedTextUris.length > 0 ? `${stripped}\n${decodedTextUris.join("\n")}` : stripped;
	let text = combined;
	for (let pass = 0; pass < 3; pass++) {
		const next = decodeJsAndCssEscapes(decodeBasicHtmlEntities(decodePercentEscapes(text)));
		if (next === text) break;
		text = next;
	}
	text = text
		.replace(/(?:\p{Cf}|\u00ad|\u034f)/gu, "")
		.normalize("NFKC")
		.replace(/(?:\p{Cf}|\u00ad|\u034f)/gu, "");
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
	const redact = opts?.redactTerms === true;
	let redactedReported = false;
	for (const term of uniqueTerms) {
		const escaped = escapeRegExp(term);
		let matched = false;
		if (term.length >= 6) {
			// Substring match for >=6-char distinctive terms catches all-lowercase compounds (`secrettownworld`, `namegame`).
			matched = new RegExp(escaped, "iu").test(text);
		} else {
			// Word/possessive/digit boundary + CamelCase boundary (`NameGame`, `NameWelt`, `SuperName`, `Name2026`)
			// without false-positiving on short English/HTML substrings like `<strong>`, `CHANGELOG`, or `metadata`.
			const wordRe = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?:['’]?s|\\d+)?(?![\\p{L}\\p{N}])`, "iu");
			matched = wordRe.test(text);
			if (!matched && term[0]!.toUpperCase() !== term[0]!.toLowerCase()) {
				const cap = `${term[0]!.toUpperCase()}${term.slice(1).toLowerCase()}`;
				const camelRe = new RegExp(
					`(?:(?<![\\p{L}])|(?<=[\\p{Ll}]))${escapeRegExp(cap)}(?:['’]?s|\\d+)?(?:(?![\\p{L}])|(?=[\\p{Lu}]))`,
					"u",
				);
				matched = camelRe.test(text);
			}
		}
		if (matched) {
			if (redact) {
				if (!redactedReported) {
					redactedReported = true;
					leaks.push("Blocked personal term detected (redacted) — remove personal names before exporting.");
				}
			} else {
				leaks.push(`Blocked personal term detected ("${term}") — remove personal names before exporting.`);
			}
		}
	}
	return leaks;
}

/** Strips HTML comments outside raw spans (linear O(N) incl. `<!-->`, `<!--->`, `--!>`) and author/generator/creator/refresh meta tags. */
export function stripMetadataForExport(html: string): string {
	// Linear O(N) HTML comment strip outside raw spans and normal HTML tags.
	const lower = toAsciiLower(html);
	const foreign = new HtmlForeignContext();
	const parts: string[] = [];
	let pos = 0;
	let last = 0;
	while (pos < html.length) {
		const lt = html.indexOf("<", pos);
		if (lt < 0) break;
		if (lower.startsWith("<!--", lt)) {
			const commentEnd = skipHtmlComment(html, lt);
			if (commentEnd < 0) break;
			parts.push(html.slice(last, lt));
			pos = commentEnd;
			last = commentEnd;
			continue;
		}
		const rawEnd = skipRawHtmlElement(html, lower, lt, undefined, foreign);
		if (rawEnd >= 0) {
			pos = rawEnd;
			continue;
		}
		const tag = skipHtmlTagOrMarkup(html, lt, foreign);
		if (tag !== null) {
			pos = tag.end;
			continue;
		}
		pos = lt + 1;
	}
	let noComments = html;
	if (last > 0) {
		parts.push(html.slice(last));
		noComments = parts.join("");
	}
	const out: string[] = [];
	let metaLast = 0;
	forEachMetaTag(noComments, (tag, start, end) => {
		const metaName = decodeBasicHtmlEntities(readTagAttr(tag, "name") ?? "")
			.trim()
			.toLowerCase();
		const httpEquiv = decodeBasicHtmlEntities(readTagAttr(tag, "http-equiv") ?? "")
			.trim()
			.toLowerCase();
		if (metaName === "author" || metaName === "generator" || metaName === "creator" || httpEquiv === "refresh") {
			out.push(noComments.slice(metaLast, start));
			metaLast = end;
		}
		return false;
	});
	if (metaLast === 0) return noComments;
	out.push(noComments.slice(metaLast));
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
 * - Runs on comment/string-stripped JS so comments/dialogue cannot hide softlocks or trigger false positives.
 * - Flags finite ammo/projectile counters without auto-regeneration or dynamic respawn refills (prevents boss softlocks).
 * - Flags hardcoded deep floor constants (`const FLOOR_Y = 560` / `let floorY = 560`) unless virtual-scaled or responsive.
 * - Flags combat player-damage logic without invulnerability frames (prevents instant stunlock deaths).
 * - Flags unbounded particle/projectile push without cleanup across all matching arrays.
 */
export function detectGameplayFairnessFindings(
	html: string,
	precomputed?: { readonly jsCode?: string; readonly nonRawHtml?: string },
): readonly string[] {
	const findings: string[] = [];
	const jsCode = precomputed?.jsCode ?? extractJsForAudit(html, true);
	const nonRawHtml = precomputed?.nonRawHtml ?? stripHtmlRawSpans(html);

	// 1. Finite ammo softlock check across ALL ammo variables (decremented ammo counter with no regen/reload/refill/respawn/+=)
	const ammoDecRe = /\b(shurikens|ammo|arrows|bombs|bullets|missiles|fireballs|kunai|bolts)\s*(?:--|-=\s*[1-9])/gi;
	const checkedAmmo = new Set<string>();
	for (const ammoMatch of jsCode.matchAll(ammoDecRe)) {
		const name = ammoMatch[1]!;
		const key = name.toLowerCase();
		if (checkedAmmo.has(key)) continue;
		checkedAmmo.add(key);
		const esc = escapeRegExp(name);
		const hasRefill = new RegExp(
			`(?:\\b(?:regen\\w*|recharge\\w*|reload\\w*|refill\\w*|respawn\\w*|ammoTimer|${esc}Timer|${esc}Regen|${esc}Cooldown)\\b|\\+\\+\\s*${esc}\\b|\\b${esc}\\s*(?:\\+\\+|\\+=|=\\s*Math\\.min\\s*\\())`,
			"i",
		).test(jsCode);
		if (!hasRefill) {
			findings.push(
				`Potential ammo softlock: "${name}" is consumed without an auto-regeneration, reload, or arena-refill mechanism. Add steady regen or arena refills so players can never get stuck at 0.`,
			);
		}
	}

	// 2. Hardcoded deep floor Y constant (clips feet on ~627px tablet/Chromebook viewports unless responsive or virtual-scaled)
	const hasVirtualScale =
		/\bMath\.min\s*\([^)]*(?:innerWidth|clientWidth)[^)]*(?:innerHeight|clientHeight)/i.test(jsCode) ||
		/\bMath\.min\s*\([^)]*(?:innerHeight|clientHeight)[^)]*(?:innerWidth|clientWidth)/i.test(jsCode) ||
		/canvas\.style\.(?:width|height|transform)\s*=/i.test(jsCode) ||
		(/<canvas\b[^>]*\bheight\s*=\s*["']?\d{3,4}["']?/i.test(nonRawHtml) &&
			/(?:canvas|#[a-z0-9_-]+)[^{]{0,60}\{[^}]*(?:width\s*:\s*100%|max-height\s*:\s*100|object-fit\s*:\s*contain|aspect-ratio)/i.test(
				html,
			));
	if (!hasVirtualScale) {
		const floorRe = /\b(?:const|let|var)\s+(FLOOR_Y|GROUND_Y|floorY|groundY)\s*=\s*(?:[5-9]\d{2}|[1-9]\d{3,})\b/g;
		for (const floorMatch of jsCode.matchAll(floorRe)) {
			const floorName = escapeRegExp(floorMatch[1]!);
			const isResponsiveLater = new RegExp(
				`${floorName}\\s*=[^;\\n]{0,80}(?:innerHeight|height|canvas\\.height)`,
				"i",
			).test(jsCode);
			if (!isResponsiveLater) {
				findings.push(
					"Hardcoded FLOOR_Y/GROUND_Y >= 500px risks clipping characters off-screen on 620-650px viewports. Compute floor Y responsively from canvas height (e.g. Math.round(height * 0.81)).",
				);
				break;
			}
		}
	}

	// 3. Player combat damage without invulnerability frames (stunlock prevention)
	const hasPlayerDamage =
		/\b(?:player\.hp|hero\.hp|hearts|playerHp|player\.health|hero\.health)\s*(?:--|-=)/i.test(jsCode) &&
		/\b(?:enemies|boss)\b/i.test(jsCode);
	if (
		hasPlayerDamage &&
		!/\b(?:invuln\w*|invincib\w*|iFrames?|hurtCooldown|damageCooldown|hitCooldown|hurtTimer|iframeTimer)\b/i.test(
			jsCode,
		)
	) {
		findings.push(
			"Player combat damage detected without invulnerability frames (invulnTimer/invulnerable). Add >= 1.0s I-frames and knockback to prevent instant stunlock.",
		);
	}

	// 4. Unbounded particle/projectile push without removal across ALL matching arrays (Chromebook memory/FPS leak)
	const pushRe = /\b(particles|projectiles)\s*\.push\s*\(/g;
	const checkedArrs = new Set<string>();
	for (const pushMatch of jsCode.matchAll(pushRe)) {
		const rawArr = pushMatch[1]!;
		if (checkedArrs.has(rawArr)) continue;
		checkedArrs.add(rawArr);
		const arrName = escapeRegExp(rawArr);
		const hasCleanup = new RegExp(
			`\\b${arrName}\\s*(?:\\.splice\\s*\\(|\\.shift\\s*\\(|\\.pop\\s*\\(|=\\s*[\\w$.]*${arrName}\\.filter\\s*\\(|\\.length\\s*=)`,
		).test(jsCode);
		if (!hasCleanup) {
			findings.push(
				`Unbounded "${rawArr}" array: items are pushed without splice/filter/shift cleanup, which leaks memory and degrades 60 FPS on Chromebooks.`,
			);
		}
	}
	return findings;
}

function utf8ByteLength(text: string): number {
	return typeof Buffer !== "undefined" ? Buffer.byteLength(text, "utf8") : new TextEncoder().encode(text).byteLength;
}

/** Static 60-FPS, sandbox, and privacy audit of an HTML5 game page. */
export function analyzeGameHtml(
	html: string,
	settings: PipelineSettings,
	extraBlocklist: readonly string[] = [],
	opts?: PrivacyScanOptions,
): AuditResult {
	const findings: string[] = [];
	let score = 100;
	const byteLen = utf8ByteLength(html);
	const sizeKb = Math.max(1, Math.round(byteLen / 1024));
	if (byteLen > 600_000) {
		return {
			grade: "D",
			score: 0,
			sizeKb,
			passed: false,
			findings: [`HTML size is ${sizeKb} KB (exceeds hard 512 KB audit safety limit).`],
			privacyLeaks: [],
		};
	}

	const jsCode = extractJsForAudit(html, true);
	const jsCommentsStripped = extractJsForAudit(html, false);
	const nonRawHtml = stripHtmlRawSpans(html);

	if (sizeKb > settings.maxHtmlKb) {
		findings.push(`HTML size is ${sizeKb} KB (budget: ${settings.maxHtmlKb} KB).`);
		score -= 15;
	}
	if (settings.strictSandboxGuard) {
		for (const trap of SANDBOX_TRAPS) {
			if (matchesSandboxTrap(trap, html, { jsCode, nonRawHtml })) {
				findings.push(trap.msg);
				score -= 25;
			}
		}
	}
	if (settings.enforcePerformanceBudget) {
		for (const trap of PERF_TRAPS) {
			if (trap.re.test(jsCommentsStripped)) {
				findings.push(trap.msg);
				score -= 15;
			}
		}
		if (!/\b(?:requestAnimationFrame|GameKit\s*\.\s*createLoop)\b/.test(jsCode)) {
			findings.push("No requestAnimationFrame loop detected.");
			score -= 10;
		}
	}
	for (const defect of detectHtmlScriptDefects(html)) {
		findings.push(defect.message);
		score -= 25;
	}
	for (const logicFinding of detectGameplayFairnessFindings(html, { jsCode, nonRawHtml })) {
		findings.push(logicFinding);
		score -= 10;
	}
	const combinedBlocklist = settings.strictPrivacyFilter ? [...settings.privacyBlocklist, ...extraBlocklist] : [];
	const privacyLeaks = settings.strictPrivacyFilter ? [...scanPrivacyLeaks(html, combinedBlocklist, opts)] : [];
	if (privacyLeaks.length > 0) {
		score -= 30 * privacyLeaks.length;
		findings.push(...privacyLeaks);
	}

	score = Math.max(0, Math.min(100, score));
	const grade: AuditGrade = score >= 85 ? "A" : score >= 70 ? "B" : score >= 50 ? "C" : "D";
	return { grade, score, sizeKb, passed: privacyLeaks.length === 0 && score >= 70, findings, privacyLeaks };
}

/** Finds the last `</body>` closing tag strictly outside `<script>`/`<style>`/`<textarea>`/`<title>`/`<xmp>` and comments. */
function findLastCloseBodyOutsideRaw(html: string): number {
	const n = html.length;
	const lower = toAsciiLower(html);
	const foreign = new HtmlForeignContext();
	let lastCloseBody = -1;
	let pos = 0;
	while (pos < n) {
		const lt = html.indexOf("<", pos);
		if (lt < 0) break;
		if (lower.startsWith("<!--", lt)) {
			const commentEnd = skipHtmlComment(html, lt);
			if (commentEnd < 0) break;
			pos = commentEnd;
			continue;
		}
		const rawEnd = skipRawHtmlElement(html, lower, lt, undefined, foreign);
		if (rawEnd >= 0) {
			pos = rawEnd;
			continue;
		}
		if (lower.startsWith("</body", lt)) {
			let j = lt + 6;
			while (j < n && isHtmlAsciiSpace(html.charCodeAt(j))) j++;
			if (j < n && html.charCodeAt(j) === 62) {
				lastCloseBody = lt;
				foreign.onCloseTag(html.slice(lt, j + 1));
				pos = j + 1;
				continue;
			}
		}
		const tag = skipHtmlTagOrMarkup(html, lt, foreign);
		if (tag !== null) {
			if (!tag.closed) break;
			pos = tag.end;
			continue;
		}
		pos = lt + 1;
	}
	return lastCloseBody;
}

/** Injects the offline Download Game button before `</body>` (outside raw `<script>`/`<style>`/`<textarea>` spans) if not already present. */
export function injectDownloadButton(
	html: string,
	filename: string,
	language = "en",
): { readonly html: string; readonly injected: boolean } {
	if (html.includes(DOWNLOAD_BTN_MARKER)) return { html, injected: false };
	const snippet = buildDownloadButtonSnippet(filename, language);
	const closeBodyIdx = findLastCloseBodyOutsideRaw(html);
	const out =
		closeBodyIdx >= 0
			? `${html.slice(0, closeBodyIdx)}${snippet}\n${html.slice(closeBodyIdx)}`
			: `${html}\n${snippet}`;
	return { html: out, injected: true };
}

/** Sanitizes HTML for standalone sharing, runs privacy & sandbox checks, injects offline CSP into `<head>`, and adds Download button. */
export function prepareExportHtml(
	html: string,
	slug: string,
	settings: PipelineSettings,
	extraBlocklist: readonly string[] = [],
	language = "en",
	opts?: PrivacyScanOptions,
): ExportPrepResult {
	const filename = `${slugifyGameTitle(slug)}.html`;
	const cleaned = stripMetadataForExport(html);
	const audit = analyzeGameHtml(cleaned, settings, extraBlocklist, opts);
	const combinedBlocklist = settings.strictPrivacyFilter ? [...settings.privacyBlocklist, ...extraBlocklist] : [];
	const titleLeaks = settings.strictPrivacyFilter
		? scanPrivacyLeaks(`${slug} ${filename}`, combinedBlocklist, opts)
		: [];
	const allLeaks = [...new Set([...audit.privacyLeaks, ...titleLeaks])];
	const hasSandboxTrap =
		settings.strictSandboxGuard && SANDBOX_TRAPS.some((trap) => matchesSandboxTrap(trap, cleaned));
	if (allLeaks.length > 0 || hasSandboxTrap) {
		return {
			ok: false,
			filename,
			html: "",
			privacyLeaks: allLeaks,
			findings: [...new Set([...audit.findings, ...titleLeaks])],
			injectedDownloadButton: false,
		};
	}
	const hardened = injectIntoHead(stripCspAndRefreshMeta(cleaned), OFFLINE_CSP_META);
	const { html: out, injected } = settings.includeDownloadButton
		? injectDownloadButton(hardened, filename, language)
		: { html: hardened, injected: false };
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
