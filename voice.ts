// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Optional WebSocket voice room bridge (`WS <ROOM_PATH>/<workspace>/<robot>` -> `sts-server /room`).
// Only active when a speech service URL + token are configured for the lab; otherwise closes cleanly with 1013.

import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import type { Socket } from "node:net";
import {
	type Ctx,
	checkValue,
	contribute,
	type PersonId,
	type PiRoamPrincipal,
	WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { abortWhenLost, Http, type HttpRequest, People } from "@earendil-works/pi-roam/v1/server";
import { ROOM_PATH, RobotId, RobotKind } from "./contract.ts";
import { arcadePlugin } from "./plugin.ts";
import { resolveSafeOutboundUrl, safeLookup } from "./server/http-utils.ts";
import { speechAt, withToken } from "./speech.ts";

const OWNER_COMMANDS = new Set(["reset", "vad", "config", "speak", "cancel"]);
const GUEST_COMMANDS = new Set<string>();
const PERMANENT_UPSTREAM_CODES = new Set([1008, 4401, 4403]);
const MAX_PAYLOAD = 64 * 1024;
const MAX_UPSTREAM_FRAME = 512 * 1024;
const MAX_BUFFERED_BYTES = 256 * 1024;
const MAX_EARLY_MSGS = 16;
const MAX_EARLY_BYTES = 64 * 1024;
const MAX_CONNS_PER_PERSON = 4;
const MAX_CONNS_PER_ROBOT = 6;
const MAX_GUEST_CONNS_PER_ROBOT = 4;
const CONNECT_TIMEOUT_MS = 10_000;
const PING_INTERVAL_MS = 30_000;
const MAX_CLOSE_REASON_BYTES = 123;

const activeByPerson = new Map<string, number>();
const activeByRobotOwner = new Map<string, number>();
const activeByRobotGuest = new Map<string, number>();

function bumpCount(map: Map<string, number>, key: string, delta: number): number {
	const next = (map.get(key) ?? 0) + delta;
	if (next <= 0) map.delete(key);
	else map.set(key, next);
	return Math.max(0, next);
}

/** Truncates a WebSocket close reason to <= 123 UTF-8 bytes without splitting multi-byte code points. */
export function truncateCloseReason(reason: string, maxBytes = MAX_CLOSE_REASON_BYTES): string {
	if (!reason) return "";
	const buf = Buffer.from(reason, "utf8");
	if (buf.byteLength <= maxBytes) return reason;
	let end = maxBytes;
	while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
	return buf.subarray(0, end).toString("utf8");
}

function safeCloseClient(socket: BridgeSocket, code = 1000, reason = ""): void {
	const safeCode =
		Number.isInteger(code) &&
		(code === 1000 ||
			code === 1001 ||
			code === 1008 ||
			code === 1011 ||
			code === 1013 ||
			(code >= 3000 && code <= 4999))
			? code
			: 1011;
	const safeReason = truncateCloseReason(reason);
	try {
		socket.close(safeCode, safeReason);
	} catch {
		try {
			socket.close(safeCode);
		} catch {}
	}
}

type WsDispatchOptions = {
	readonly path: string;
	readonly origin: string | URL;
	readonly method?: string;
	readonly headers?: Record<string, string | string[] | undefined>;
	readonly upgrade?: string;
};

type WsDispatchController = {
	readonly aborted: boolean;
	paused: boolean;
	rawHeaders: Buffer[];
	pause(): void;
	resume(): void;
	abort(reason?: unknown): void;
};

type WsDispatchHandler = {
	onRequestStart?(controller: WsDispatchController): void;
	onRequestUpgrade?(
		controller: WsDispatchController,
		statusCode: number,
		headers: IncomingMessage["headers"],
		socket: Socket,
	): boolean | undefined;
	onResponseError?(controller: WsDispatchController, error: Error): void;
	// Undici v6 fallback methods
	onUpgrade?(statusCode: number, rawHeaders: Buffer[], socket: Socket): void;
	onError?(error: Error): void;
};

/**
 * Pure-Node WebSocket dispatcher binding socket-level SSRF DNS validation (`safeLookup`),
 * non-pooled connections (`agent: false`), and zero redirects (`maxRedirections: 0`).
 */
export function createSafeWsDispatcher(lookupFn = safeLookup): {
	dispatch(opts: WsDispatchOptions, handler: WsDispatchHandler): boolean;
} {
	return {
		dispatch(opts: WsDispatchOptions, handler: WsDispatchHandler): boolean {
			let aborted = false;
			let reqRef: http.ClientRequest | null = null;
			const controller: WsDispatchController = {
				get aborted() {
					return aborted;
				},
				paused: false,
				rawHeaders: [],
				pause() {},
				resume() {},
				abort(reason?: unknown) {
					aborted = true;
					reqRef?.destroy(reason instanceof Error ? reason : new Error("WebSocket upgrade aborted"));
				},
			};
			handler.onRequestStart?.(controller);

			let settled = false;
			const fail = (err: Error) => {
				if (settled) return;
				settled = true;
				if (handler.onResponseError) handler.onResponseError(controller, err);
				else handler.onError?.(err);
			};

			let target: URL;
			try {
				target = new URL(opts.path, opts.origin);
			} catch {
				fail(new Error("Invalid WebSocket upstream URL"));
				return false;
			}
			if (target.protocol !== "http:" && target.protocol !== "https:") {
				fail(new Error("Unsupported WebSocket upstream protocol"));
				return false;
			}
			const mod = target.protocol === "https:" ? https : http;
			const reqHeaders: Record<string, string | string[] | undefined> = {};
			for (const [k, v] of Object.entries(opts.headers ?? {})) {
				const lower = k.toLowerCase();
				if (lower === "connection" || lower === "upgrade") continue;
				reqHeaders[k] = v;
			}
			reqHeaders.Connection = "Upgrade";
			reqHeaders.Upgrade = opts.upgrade ?? "websocket";
			const req = mod.request(target, {
				method: opts.method ?? "GET",
				headers: reqHeaders,
				agent: false,
				lookup: lookupFn,
			});
			reqRef = req;

			req.on("upgrade", (res: IncomingMessage, sock: Socket, head: Buffer) => {
				if (settled) {
					sock.destroy();
					return;
				}
				settled = true;
				if (head.length > 0) sock.unshift(head);
				controller.rawHeaders = res.rawHeaders.map((h) => Buffer.from(h));
				if (handler.onRequestUpgrade) {
					handler.onRequestUpgrade(controller, res.statusCode ?? 101, res.headers, sock);
				} else {
					handler.onUpgrade?.(res.statusCode ?? 101, controller.rawHeaders, sock);
				}
			});
			// Reject all non-upgrade responses (including 3xx redirects -> strict maxRedirections: 0).
			req.on("response", (res: IncomingMessage) => {
				res.destroy();
				fail(new Error(`Unexpected HTTP status ${res.statusCode ?? 0}`));
			});
			req.on("error", (err: Error) => fail(err));
			req.end();
			return true;
		},
	};
}

export function serveVoice(host: Parameters<typeof contribute>[0]): void {
	contribute(host, arcadePlugin.id("voice"), (self) => {
		self.contribute(Http, {
			sockets: {
				[`${ROOM_PATH}/:workspace/:robot`]: { handler: (socket, request, ctx) => bridge(socket, request, ctx) },
			},
			maxPayload: MAX_PAYLOAD,
		});
	});
}

/** Room name required by sts-server (`^p2-[A-Za-z0-9_-]{3,160}$`). */
function roomOf(robot: string): string {
	return `p2-arcade-${robot.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 140)}`;
}

function normalizeFrame(data: Buffer | ArrayBuffer | Buffer[]): Buffer {
	if (Buffer.isBuffer(data)) return data;
	if (Array.isArray(data)) return Buffer.concat(data);
	return Buffer.from(data);
}

type BridgeSocket = {
	readonly readyState: number;
	readonly OPEN: number;
	readonly bufferedAmount?: number;
	readonly ping?: () => void;
	readonly terminate?: () => void;
	send(data: string | Uint8Array, options?: { readonly binary?: boolean }): void;
	close(code?: number, reason?: string): void;
	on(event: "message", cb: (data: Buffer | ArrayBuffer | Buffer[], binary: boolean) => void): void;
	on(event: "close" | "error", cb: () => void): void;
};

type EarlyFrame =
	| { readonly binary: true; readonly data: Uint8Array<ArrayBuffer> }
	| { readonly binary: false; readonly data: string; readonly type: string };

export type BridgeDeps = {
	readonly authorize?: (
		workspace: string,
		robot: string,
		ctx: Ctx,
	) => Promise<{
		readonly ref: Awaited<ReturnType<typeof ctx.get<typeof RobotKind.contract>>>;
		readonly canParticipate: boolean;
	} | null>;
	readonly speechAt?: typeof speechAt;
	readonly withToken?: typeof withToken;
	readonly resolveSafeOutboundUrl?: typeof resolveSafeOutboundUrl;
	readonly personName?: typeof personName;
	readonly abortWhenLost?: typeof abortWhenLost;
};

export async function bridge(
	socket: BridgeSocket,
	request: HttpRequest,
	ctx: Ctx,
	deps: BridgeDeps = {},
): Promise<void> {
	if (socket.readyState !== socket.OPEN) return;
	const findSpeech = deps.speechAt ?? speechAt;
	const runWithToken = deps.withToken ?? withToken;
	const resolveOutbound = deps.resolveSafeOutboundUrl ?? resolveSafeOutboundUrl;
	const readPersonName = deps.personName ?? personName;
	const watchLost = deps.abortWhenLost ?? abortWhenLost;
	const { workspace, robot } = request.params;
	const principal = ctx.principal as PiRoamPrincipal | undefined;
	if (
		typeof workspace !== "string" ||
		typeof robot !== "string" ||
		(!deps.authorize &&
			(checkValue(WorkspaceId, workspace) !== undefined || checkValue(RobotId, robot) !== undefined)) ||
		principal?.kind !== "person"
	) {
		safeCloseClient(socket, 1008, "Not a robot");
		return;
	}
	const personKey = principal.person;
	const robotKey = robot as string;

	// Track premature disconnects and buffer early messages until auth + upstream connect complete.
	let clientClosedEarly = false;
	let alive = true;
	let roleResolved = false;
	let canParticipate = false;
	let allowedCommands: ReadonlySet<string> = OWNER_COMMANDS;
	const early: EarlyFrame[] = [];
	let earlyBytes = 0;
	let upstream: WebSocket | null = null;
	let safeSendUpstream: ((payload: string | Uint8Array<ArrayBuffer>) => void) | null = null;
	let quotaAcquired = false;
	let releasedQuota = false;
	let quotaRobotMap: Map<string, number> = activeByRobotOwner;

	const releaseQuota = () => {
		if (!quotaAcquired || releasedQuota) return;
		releasedQuota = true;
		bumpCount(activeByPerson, personKey, -1);
		bumpCount(quotaRobotMap, robotKey, -1);
	};

	socket.on("close", () => {
		clientClosedEarly = true;
		releaseQuota();
	});
	socket.on("error", () => {
		clientClosedEarly = true;
		releaseQuota();
	});
	if (typeof socket.ping === "function") {
		(socket as unknown as { on(event: string, cb: () => void): void }).on("pong", () => {
			alive = true;
		});
	}
	socket.on("message", (data: Buffer | ArrayBuffer | Buffer[], binary: boolean) => {
		alive = true;
		if (roleResolved && !canParticipate) return;
		const buf = normalizeFrame(data);
		if (binary) {
			const frame = new Uint8Array(buf);
			if (
				roleResolved &&
				canParticipate &&
				upstream !== null &&
				upstream.readyState === WebSocket.OPEN &&
				safeSendUpstream !== null
			) {
				safeSendUpstream(frame);
			} else if (early.length < MAX_EARLY_MSGS && earlyBytes + frame.byteLength <= MAX_EARLY_BYTES) {
				early.push({ binary: true, data: frame });
				earlyBytes += frame.byteLength;
			}
			return;
		}
		const text = buf.toString("utf8");
		let type: unknown;
		try {
			type = (JSON.parse(text) as { type?: unknown }).type;
		} catch {
			return;
		}
		if (typeof type !== "string" || !allowedCommands.has(type)) return;
		if (roleResolved && upstream !== null && upstream.readyState === WebSocket.OPEN && safeSendUpstream !== null) {
			safeSendUpstream(text);
		} else if (early.length < MAX_EARLY_MSGS && earlyBytes + text.length <= MAX_EARLY_BYTES) {
			early.push({ binary: false, data: text, type });
			earlyBytes += text.length;
		}
	});

	// Verify `play` ticks BEFORE incrementing connection quotas so unauthorized callers cannot exhaust slots.
	let ref: Awaited<ReturnType<typeof ctx.get<typeof RobotKind.contract>>>;
	let speech: Awaited<ReturnType<typeof speechAt>>;
	let safeSpeechUrl: string | null;
	let name: string;
	try {
		if (deps.authorize) {
			const auth = await deps.authorize(workspace, robot, ctx);
			if (!auth) {
				safeCloseClient(socket, 1008, "Not available");
				return;
			}
			ref = auth.ref;
			canParticipate = auth.canParticipate;
		} else {
			ref = await ctx.get(RobotKind.contract, { workspace: workspace as WorkspaceId, thing: robot as RobotId });
			if (withTicks(ref, "play") === undefined) {
				safeCloseClient(socket, 1008, "Not available");
				return;
			}
			canParticipate = withTicks(ref, "participate") !== undefined;
		}
		roleResolved = true;
		allowedCommands = canParticipate ? OWNER_COMMANDS : GUEST_COMMANDS;
		if (!canParticipate) {
			early.length = 0;
			earlyBytes = 0;
		}
		if (clientClosedEarly || socket.readyState !== socket.OPEN) return;

		quotaRobotMap = canParticipate ? activeByRobotOwner : activeByRobotGuest;
		const maxForRole = canParticipate ? MAX_CONNS_PER_ROBOT : MAX_GUEST_CONNS_PER_ROBOT;
		if (
			(activeByPerson.get(personKey) ?? 0) >= MAX_CONNS_PER_PERSON ||
			(quotaRobotMap.get(robotKey) ?? 0) >= maxForRole
		) {
			// Return transient 1013 (not permanent 1008) so clients recover cleanly after brief reconnect overlaps.
			safeCloseClient(socket, 1013, "Too many active voice connections");
			return;
		}
		bumpCount(activeByPerson, personKey, 1);
		bumpCount(quotaRobotMap, robotKey, 1);
		quotaAcquired = true;

		speech = await findSpeech(workspace as WorkspaceId, ctx);
		if (speech === undefined) {
			releaseQuota();
			safeCloseClient(socket, 1013, "Speech service not configured");
			return;
		}
		safeSpeechUrl = await resolveOutbound(speech.url);
		if (!safeSpeechUrl) {
			releaseQuota();
			safeCloseClient(socket, 4403, "Invalid speech service URL");
			return;
		}
		name = await readPersonName(ctx, principal.person);
	} catch {
		releaseQuota();
		safeCloseClient(socket, 1011, "Speech setup failed");
		return;
	}
	if (clientClosedEarly) {
		releaseQuota();
		return;
	}

	const role = canParticipate ? "owner" : "guest";
	const safeHeaderName = encodeURIComponent(Array.from(name).slice(0, 64).join(""));
	const upstreamUrl = `${safeSpeechUrl.replace(/^http/, "ws")}/room`;
	const roomHeader = roomOf(robotKey);

	let closed = false;
	let earlyFlushed = false;
	const lost = new AbortController();
	let connectTimer: ReturnType<typeof setTimeout> | undefined;
	let pingTimer: ReturnType<typeof setInterval> | undefined;

	const close = (code = 1000, reason = "") => {
		if (closed) return;
		closed = true;
		clearTimeout(connectTimer);
		clearInterval(pingTimer);
		lost.abort();
		releaseQuota();
		safeCloseClient(socket, code, reason);
		try {
			upstream?.close();
		} catch {}
	};

	const flushEarly = () => {
		if (earlyFlushed || !canParticipate) {
			early.length = 0;
			earlyBytes = 0;
			return;
		}
		earlyFlushed = true;
		for (const item of early.splice(0)) {
			if (item.binary) {
				safeSendUpstream?.(item.data);
			} else if (allowedCommands.has(item.type)) {
				safeSendUpstream?.(item.data);
			}
		}
		earlyBytes = 0;
	};

	const attachUpstream = (ws: WebSocket) => {
		upstream = ws;
		ws.binaryType = "arraybuffer";
		safeSendUpstream = (payload: string | Uint8Array<ArrayBuffer>) => {
			if (ws.readyState !== WebSocket.OPEN) return;
			// Backpressure guard: drop binary audio frames if upstream send buffer exceeds 256 KB.
			if (typeof payload !== "string" && ws.bufferedAmount > MAX_BUFFERED_BYTES) return;
			try {
				ws.send(payload);
			} catch {
				close(1011, "Speech service write failed");
			}
		};
		ws.addEventListener("open", () => {
			clearTimeout(connectTimer);
			flushEarly();
		});
		ws.addEventListener("message", (event) => {
			if (socket.readyState !== socket.OPEN) return;
			try {
				if (typeof event.data === "string") {
					// Never drop JSON control events (transcript, speaking_done, error) on audio backpressure!
					if (event.data.length > MAX_UPSTREAM_FRAME) return;
					socket.send(event.data);
				} else {
					if ((socket.bufferedAmount ?? 0) > MAX_BUFFERED_BYTES) return;
					const raw = event.data as ArrayBuffer;
					if (raw.byteLength > MAX_UPSTREAM_FRAME) return;
					socket.send(new Uint8Array(raw), { binary: true });
				}
			} catch {
				close();
			}
		});
		ws.addEventListener("close", (event) => {
			const code = PERMANENT_UPSTREAM_CODES.has(event.code) ? event.code : 1011;
			close(code, event.reason || "Speech service closed");
		});
		ws.addEventListener("error", () => close(1011, "Speech service failed"));
	};

	connectTimer = setTimeout(() => {
		if (upstream === null || upstream.readyState === WebSocket.CONNECTING) {
			close(1011, "Speech service timeout");
		}
	}, CONNECT_TIMEOUT_MS);
	connectTimer.unref?.();

	if (typeof socket.ping === "function") {
		pingTimer = setInterval(() => {
			if (closed) return;
			if (!alive) {
				close(1001, "Client ping timeout");
				try {
					socket.terminate?.();
				} catch {}
				return;
			}
			alive = false;
			try {
				socket.ping?.();
			} catch {
				close(1011, "Client ping failed");
			}
		}, PING_INTERVAL_MS);
		pingTimer.unref?.();
	}

	socket.on("close", () => close());
	socket.on("error", () => close());
	lost.signal.addEventListener("abort", () => close(1008, "Access ended"), { once: true });

	let liveUpstream: WebSocket;
	try {
		liveUpstream = await runWithToken(speech, ctx, async (token) => {
			if (clientClosedEarly || closed) {
				throw new Error("Voice client closed before upstream connect");
			}
			// Attach binaryType and all listeners synchronously immediately after `new WebSocket(...)`
			// so localhost `open`/`welcome`/`close`/`error` events during `withSecret` cleanup are never lost.
			const ws = new WebSocket(upstreamUrl, {
				headers: {
					Authorization: `Bearer ${token}`,
					"X-Room": roomHeader,
					"X-Participant-Id": principal.person.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64) || "person",
					"X-Participant-Name": safeHeaderName,
					"X-Participant-Role": role,
				},
				dispatcher: createSafeWsDispatcher(safeLookup),
			} as unknown as string[]);
			attachUpstream(ws);
			return ws;
		});
	} catch {
		close(1011, "Speech service unavailable");
		return;
	}

	// Reconcile readyState & client disconnects that raced during `withToken` cleanup.
	if (clientClosedEarly || closed) {
		close();
		try {
			liveUpstream.close();
		} catch {}
		return;
	}
	if (liveUpstream.readyState === WebSocket.OPEN) {
		clearTimeout(connectTimer);
		flushEarly();
	} else if (liveUpstream.readyState === WebSocket.CLOSING || liveUpstream.readyState === WebSocket.CLOSED) {
		close(1011, "Speech service closed");
		return;
	}
	watchLost(ref, canParticipate ? "show" : "voiceUrl", lost, ctx);
}

async function personName(ctx: Ctx, person: PersonId): Promise<string> {
	try {
		const people = await ctx.get(People, {});
		const found = await people.persons.ofIds.page({ persons: [person] }, 1, ctx);
		return (found.items[0] as { name?: string } | undefined)?.name ?? "player";
	} catch {
		return "player";
	}
}
