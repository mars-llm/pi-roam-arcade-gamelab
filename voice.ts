// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>
// Optional WebSocket voice room bridge (`WS <ROOM_PATH>/<workspace>/<robot>` -> `sts-server /room`).
// Only active when a speech service URL + token are configured for the lab; otherwise closes cleanly with 1013.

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
import { resolveSafeOutboundUrl } from "./server/http-utils.ts";
import { speechAt, withToken } from "./speech.ts";

const OWNER_COMMANDS = new Set(["reset", "vad", "config", "speak", "cancel"]);
const GUEST_COMMANDS = new Set(["reset", "vad"]);
const PERMANENT_UPSTREAM_CODES = new Set([1008, 4401, 4403]);
const MAX_PAYLOAD = 64 * 1024;
const MAX_UPSTREAM_FRAME = 512 * 1024;
const MAX_BUFFERED_BYTES = 256 * 1024;
const MAX_EARLY_MSGS = 16;
const MAX_EARLY_BYTES = 64 * 1024;
const MAX_CONNS_PER_PERSON = 4;
const MAX_CONNS_PER_ROBOT = 6;
const CONNECT_TIMEOUT_MS = 10_000;

const activeByPerson = new Map<string, number>();
const activeByRobot = new Map<string, number>();

function bumpCount(map: Map<string, number>, key: string, delta: number): number {
	const next = (map.get(key) ?? 0) + delta;
	if (next <= 0) map.delete(key);
	else map.set(key, next);
	return Math.max(0, next);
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
	send(data: string | Uint8Array, options?: { readonly binary?: boolean }): void;
	close(code?: number, reason?: string): void;
	on(event: "message", cb: (data: Buffer | ArrayBuffer | Buffer[], binary: boolean) => void): void;
	on(event: "close" | "error", cb: () => void): void;
};

async function bridge(socket: BridgeSocket, request: HttpRequest, ctx: Ctx): Promise<void> {
	const { workspace, robot } = request.params;
	const principal = ctx.principal as PiRoamPrincipal | undefined;
	if (
		checkValue(WorkspaceId, workspace) !== undefined ||
		checkValue(RobotId, robot) !== undefined ||
		principal?.kind !== "person"
	) {
		socket.close(1008, "Not a robot");
		return;
	}
	const personKey = principal.person;
	const robotKey = robot as string;
	if (
		(activeByPerson.get(personKey) ?? 0) >= MAX_CONNS_PER_PERSON ||
		(activeByRobot.get(robotKey) ?? 0) >= MAX_CONNS_PER_ROBOT
	) {
		socket.close(1008, "Too many active voice connections");
		return;
	}
	bumpCount(activeByPerson, personKey, 1);
	bumpCount(activeByRobot, robotKey, 1);
	let releasedQuota = false;
	const releaseQuota = () => {
		if (releasedQuota) return;
		releasedQuota = true;
		bumpCount(activeByPerson, personKey, -1);
		bumpCount(activeByRobot, robotKey, -1);
	};

	// Track premature disconnects AND buffer early commands/audio during async setup awaits so nothing drops or leaks.
	let clientClosedEarly = false;
	const early: (string | Uint8Array<ArrayBuffer>)[] = [];
	let earlyBytes = 0;
	let allowedCommands: ReadonlySet<string> = OWNER_COMMANDS;
	let upstream: WebSocket | null = null;
	let safeSendUpstream: ((payload: string | Uint8Array<ArrayBuffer>) => void) | null = null;
	socket.on("close", () => {
		clientClosedEarly = true;
		releaseQuota();
	});
	socket.on("error", () => {
		clientClosedEarly = true;
		releaseQuota();
	});
	socket.on("message", (data: Buffer | ArrayBuffer | Buffer[], binary: boolean) => {
		const buf = normalizeFrame(data);
		if (binary) {
			const frame = Uint8Array.from(buf);
			if (upstream !== null && upstream.readyState === WebSocket.OPEN && safeSendUpstream !== null) {
				safeSendUpstream(frame);
			} else if (early.length < MAX_EARLY_MSGS && earlyBytes + frame.byteLength <= MAX_EARLY_BYTES) {
				early.push(frame);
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
		if (upstream !== null && upstream.readyState === WebSocket.OPEN && safeSendUpstream !== null) {
			safeSendUpstream(text);
		} else if (early.length < MAX_EARLY_MSGS && earlyBytes + text.length <= MAX_EARLY_BYTES) {
			early.push(text);
			earlyBytes += text.length;
		}
	});

	let ref: Awaited<ReturnType<typeof ctx.get<typeof RobotKind.contract>>>;
	let speech: Awaited<ReturnType<typeof speechAt>>;
	let safeSpeechUrl: string | null;
	let name: string;
	try {
		ref = await ctx.get(RobotKind.contract, { workspace: workspace as WorkspaceId, thing: robot as RobotId });
		if (withTicks(ref, "play") === undefined) {
			releaseQuota();
			socket.close(1008, "Not available");
			return;
		}
		speech = await speechAt(workspace as WorkspaceId, ctx);
		if (speech === undefined) {
			releaseQuota();
			socket.close(1013, "Speech service not configured");
			return;
		}
		safeSpeechUrl = await resolveSafeOutboundUrl(speech.url);
		if (!safeSpeechUrl) {
			releaseQuota();
			socket.close(4403, "Invalid speech service URL");
			return;
		}
		name = await personName(ctx, principal.person);
	} catch {
		releaseQuota();
		try {
			socket.close(1011, "Speech setup failed");
		} catch {}
		return;
	}
	if (clientClosedEarly) return;

	// Derive room role strictly from actual ticks (`participate` -> owner so kids can speak/cancel in their own lab; read-only viewers -> guest).
	const canParticipate = withTicks(ref, "participate") !== undefined;
	const role = canParticipate ? "owner" : "guest";
	allowedCommands = canParticipate ? OWNER_COMMANDS : GUEST_COMMANDS;
	const safeHeaderName = encodeURIComponent(Array.from(name).slice(0, 64).join(""));
	try {
		upstream = await withToken(
			speech,
			ctx,
			async (token) =>
				new WebSocket(`${safeSpeechUrl!.replace(/^http/, "ws")}/room`, {
					headers: {
						Authorization: `Bearer ${token}`,
						"X-Room": roomOf(robot!),
						"X-Participant-Id": principal.person.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64) || "person",
						"X-Participant-Name": safeHeaderName,
						"X-Participant-Role": role,
					},
				} as unknown as string[]),
		);
	} catch {
		releaseQuota();
		socket.close(1011, "Speech service unavailable");
		return;
	}
	if (clientClosedEarly) {
		try {
			upstream.close();
		} catch {}
		releaseQuota();
		return;
	}

	const liveUpstream = upstream;
	liveUpstream.binaryType = "arraybuffer";
	let closed = false;
	const lost = new AbortController();
	const connectTimer = setTimeout(() => {
		if (liveUpstream.readyState === WebSocket.CONNECTING) close(1011, "Speech service timeout");
	}, CONNECT_TIMEOUT_MS);
	connectTimer.unref?.();

	const close = (code = 1000, reason = "") => {
		if (closed) return;
		closed = true;
		clearTimeout(connectTimer);
		lost.abort();
		releaseQuota();
		try {
			socket.close(code, reason);
		} catch {}
		try {
			liveUpstream.close();
		} catch {}
	};
	safeSendUpstream = (payload: string | Uint8Array<ArrayBuffer>) => {
		if (liveUpstream.readyState !== WebSocket.OPEN) return;
		// Backpressure guard: drop binary audio frames if upstream send buffer exceeds 256 KB
		if (typeof payload !== "string" && liveUpstream.bufferedAmount > MAX_BUFFERED_BYTES) return;
		try {
			liveUpstream.send(payload);
		} catch {
			close(1011, "Speech service write failed");
		}
	};
	liveUpstream.addEventListener("open", () => {
		clearTimeout(connectTimer);
		for (const item of early.splice(0)) {
			if (typeof item === "string") {
				try {
					const t = (JSON.parse(item) as { type?: unknown }).type;
					if (typeof t !== "string" || !allowedCommands.has(t)) continue;
				} catch {
					continue;
				}
			}
			safeSendUpstream?.(item);
		}
		earlyBytes = 0;
	});
	liveUpstream.addEventListener("message", (event) => {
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
	liveUpstream.addEventListener("close", (event) => {
		const code = PERMANENT_UPSTREAM_CODES.has(event.code) ? event.code : 1011;
		close(code, event.reason || "Speech service closed");
	});
	liveUpstream.addEventListener("error", () => close(1011, "Speech service failed"));
	socket.on("close", () => close());
	socket.on("error", () => close());
	lost.signal.addEventListener("abort", () => close(1008, "Access ended"), { once: true });
	abortWhenLost(ref, "voiceUrl", lost, ctx);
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
