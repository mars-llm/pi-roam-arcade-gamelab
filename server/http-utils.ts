// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Shared server HTTP & authorization utilities for Arcade GameLab (`arcade.gamelab`).
// Consolidates bounded fetch streaming (cancelling non-OK bodies to prevent Undici socket leaks),
// MIME guessing, signed URL issuance, and robot HTTP route authorization.

import { lookup as dnsLookupCallback } from "node:dns";
import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import {
	type Ctx,
	checkValue,
	forbidden,
	type PiRoamPrincipal,
	type Reference,
	WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import type { HttpRequest } from "@earendil-works/pi-roam/v1/server";
import type { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { isBlockedIpAddress, validateOutboundServiceUrl } from "../audit.ts";
import { RobotId, RobotKind } from "../contract.ts";

/** Matches safe external relative asset paths (`packs/...` or `gen/...`, bounded to prevent ReDoS). */
export const SAFE_EXTERNAL_ASSET_RE =
	/(?<![a-zA-Z0-9_-])(?:packs|gen)\/[^"'`\s<>?#\\]{1,256}?\.(?:png|jpg|jpeg|webp|svg|mp3|ogg|wav|js)/gi;

/** Matches forged Pixel Forge PNG references (either bare `pf-<16hex>.png` or template-built `${FORGE}/pf-<16hex>.png`). */
export const FORGED_PNG_NAME_RE = /^pf-([0-9a-f]{16})\.png$/i;

export const FORGE_PNG_REF_RE = /(?<![A-Za-z0-9_-])pf-([0-9a-f]{16})\.png/gi;

/**
 * Validates an outbound URL AND performs a DNS resolution check (`dns.lookup`) to block DNS rebinding
 * to cloud metadata / link-local / unspecified IP addresses (`169.254.0.0/16`, `0.0.0.0/8`, `fe80::/10`, `fd00:ec2::254`, etc.).
 */
export async function resolveSafeOutboundUrl(rawUrl: string): Promise<string | null> {
	const safe = validateOutboundServiceUrl(rawUrl);
	if (!safe) return null;
	let host: string;
	try {
		host = new URL(safe).hostname
			.toLowerCase()
			.replace(/^\[|\]$/g, "")
			.replace(/\.+$/, "");
	} catch {
		return null;
	}
	if (isBlockedIpAddress(host)) return null;
	// Pure IP literal already checked; for hostnames, verify every resolved A/AAAA address is non-blocked.
	if (!/^[0-9.]+$/.test(host) && !host.includes(":")) {
		try {
			const addrs = await lookup(host, { all: true });
			if (addrs.length === 0) return null;
			for (const entry of addrs) {
				if (isBlockedIpAddress(entry.address)) return null;
			}
		} catch {
			return null;
		}
	}
	return safe;
}

export interface SafeOutboundResponse {
	readonly ok: boolean;
	readonly status: number;
	readonly contentType: string;
	readonly body: Buffer;
}

/**
 * Socket-level DNS lookup hook that validates every resolved A/AAAA address against `isBlockedIpAddress`
 * right before TCP connect, eliminating DNS-rebinding TOCTOU windows for both `http.request` and Undici `Agent`.
 */
export const safeLookup: typeof dnsLookupCallback = ((hostname: string, opts: unknown, cb: unknown) => {
	const callback = (typeof opts === "function" ? opts : cb) as (
		err: NodeJS.ErrnoException | null,
		address?: string | { address: string; family: number }[],
		family?: number,
	) => void;
	const lookupOpts = typeof opts === "object" && opts !== null ? (opts as Record<string, unknown>) : {};
	dnsLookupCallback(hostname, { ...lookupOpts, all: true }, (err, addresses) => {
		if (err || !Array.isArray(addresses) || addresses.length === 0) {
			callback(err ?? Object.assign(new Error("DNS lookup failed"), { code: "ENOTFOUND" }));
			return;
		}
		for (const entry of addresses) {
			if (isBlockedIpAddress(entry.address)) {
				callback(Object.assign(new Error("Blocked outbound IP address"), { code: "ERR_SSRF_BLOCKED" }));
				return;
			}
		}
		if (lookupOpts.all) {
			callback(null, addresses);
		} else {
			callback(null, addresses[0]!.address, addresses[0]!.family);
		}
	});
}) as typeof dnsLookupCallback;

/**
 * Performs an SSRF-hardened HTTP(S) request using a socket-level DNS `lookup` hook that validates
 * every resolved address right before connecting (eliminates DNS-rebinding TOCTOU windows),
 * disables connection pooling (`agent: false`) and HTTP redirects, enforces a timeout, and caps buffered bytes.
 */
export async function safeOutboundRequest(
	rawUrl: string,
	options: {
		readonly method?: "GET" | "POST" | "HEAD";
		readonly headers?: Readonly<Record<string, string>>;
		readonly body?: string | Uint8Array;
		readonly timeoutMs?: number;
		readonly maxBytes?: number;
		readonly prefixOnly?: boolean;
		readonly allowQuery?: boolean;
		readonly signal?: AbortSignal;
	} = {},
): Promise<SafeOutboundResponse | null> {
	const safe = validateOutboundServiceUrl(rawUrl, { allowQuery: options.allowQuery === true });
	if (!safe) return null;
	if (options.signal?.aborted) return null;
	let parsed: URL;
	try {
		parsed = new URL(safe);
	} catch {
		return null;
	}
	const isHttps = parsed.protocol === "https:";
	const timeoutMs = options.timeoutMs ?? 5000;
	const maxBytes = options.maxBytes ?? 4 * 1024 * 1024;
	const prefixOnly = options.prefixOnly === true;

	return new Promise<SafeOutboundResponse | null>((resolve) => {
		let settled = false;
		let reqRef: http.ClientRequest | null = null;
		const onAbort = () => {
			reqRef?.destroy();
			finish(null);
		};
		const deadline = setTimeout(() => {
			reqRef?.destroy();
			finish(null);
		}, timeoutMs);
		deadline.unref?.();
		const finish = (val: SafeOutboundResponse | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(deadline);
			options.signal?.removeEventListener("abort", onAbort);
			resolve(val);
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });

		const mod = isHttps ? https : http;
		const req = mod.request(
			parsed,
			{
				method: options.method ?? "GET",
				headers: options.headers,
				timeout: timeoutMs,
				agent: false,
				lookup: safeLookup,
			},
			(res) => {
				const status = res.statusCode ?? 0;
				// Reject 3xx redirects (equivalent to fetch `redirect: "error"`).
				if (status >= 300 && status < 400) {
					res.destroy();
					finish(null);
					return;
				}
				const contentType = String(res.headers["content-type"] ?? "");
				const chunks: Buffer[] = [];
				let total = 0;
				res.on("data", (chunk: Buffer) => {
					total += chunk.byteLength;
					if (total > maxBytes) {
						if (prefixOnly) {
							const keep = maxBytes - (total - chunk.byteLength);
							if (keep > 0) chunks.push(chunk.subarray(0, keep));
							res.destroy();
							finish({ ok: status >= 200 && status < 300, status, contentType, body: Buffer.concat(chunks) });
							return;
						}
						res.destroy();
						finish(null);
						return;
					}
					chunks.push(chunk);
				});
				res.on("end", () => {
					finish({ ok: status >= 200 && status < 300, status, contentType, body: Buffer.concat(chunks, total) });
				});
				res.on("error", () => finish(null));
			},
		);
		reqRef = req;
		req.on("timeout", () => {
			req.destroy();
			finish(null);
		});
		req.on("error", () => finish(null));
		if (options.body !== undefined) req.write(options.body);
		req.end();
	});
}

/** Fetches JSON with socket-level SSRF DNS validation and strict response byte cap. */
export async function fetchBoundedJson<T>(
	url: string,
	init: RequestInit & { readonly allowQuery?: boolean },
	maxBytes: number,
): Promise<T | null> {
	const headers: Record<string, string> = {};
	if (init.headers) {
		for (const [k, v] of new Headers(init.headers).entries()) headers[k] = v;
	}
	const res = await safeOutboundRequest(url, {
		method: init.method === "POST" ? "POST" : "GET",
		headers,
		body: typeof init.body === "string" ? init.body : undefined,
		timeoutMs: 10_000,
		maxBytes,
		allowQuery: init.allowQuery === true,
		signal: init.signal ?? undefined,
	});
	if (!res || !res.ok) return null;
	return JSON.parse(res.body.toString("utf8")) as T;
}

export function guessMime(path: string): string {
	const ext = path.split(".").pop()?.toLowerCase() ?? "";
	switch (ext) {
		case "png":
			return "image/png";
		case "jpg":
		case "jpeg":
			return "image/jpeg";
		case "webp":
			return "image/webp";
		case "svg":
			return "image/svg+xml";
		case "mp3":
			return "audio/mpeg";
		case "ogg":
			return "audio/ogg";
		case "wav":
			return "audio/wav";
		case "js":
			return "application/javascript; charset=utf-8";
		default:
			return "application/octet-stream";
	}
}

export function defined<T extends object>(changes: T): Partial<T> {
	return Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined)) as Partial<T>;
}

export async function signedUrl(signIns: Reference<typeof SignIns>, ctx: Ctx, path: string): Promise<string> {
	const principal = ctx.principal as PiRoamPrincipal | undefined;
	if (principal?.kind !== "person" || principal.signIn === undefined) {
		throw forbidden("arcade.gamelab: requires a person's sign-in");
	}
	return (await signIns.urlToken({ signIn: principal.signIn, path }, ctx)).url;
}

async function holdRobot(ctx: Ctx, workspace: WorkspaceId, robot: RobotId) {
	return ctx.get(RobotKind.contract, { workspace, thing: robot });
}

type RobotRouteAuth =
	| {
			readonly ok: true;
			readonly workspace: WorkspaceId;
			readonly robot: RobotId;
			readonly ref: Awaited<ReturnType<typeof holdRobot>>;
	  }
	| { readonly ok: false; readonly status: 400 | 403 };

/** Validates `:workspace` + `:robot` HTTP params and enforces the caller's required tick on `RobotKind`. */
export async function authorizeRobotRoute(
	request: HttpRequest,
	ctx: Ctx,
	tick: "play" | "configure",
): Promise<RobotRouteAuth> {
	const { workspace, robot } = request.params;
	if (checkValue(WorkspaceId, workspace) !== undefined || checkValue(RobotId, robot) !== undefined) {
		return { ok: false, status: 400 };
	}
	let ref: Awaited<ReturnType<typeof holdRobot>>;
	try {
		ref = await holdRobot(ctx, workspace as WorkspaceId, robot as RobotId);
	} catch {
		return { ok: false, status: 403 };
	}
	if (withTicks(ref, tick) === undefined) return { ok: false, status: 403 };
	return { ok: true, workspace: workspace as WorkspaceId, robot: robot as RobotId, ref };
}
