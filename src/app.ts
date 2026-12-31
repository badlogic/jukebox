// The HTTP side: who may ask for what, the pages, the JSON calls and the live updates.
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import qrcode from "qrcode-generator";
import { Jukebox, type Answer } from "./jukebox.ts";
import { Limit } from "./limit.ts";
import { adminPage, claimPage, guestPage, joinPage, refusedPage } from "./pages.ts";
import { Spotify, SpotifyError } from "./spotify.ts";
import { DEVICE_LINK_TTL, hash, newToken, type Admin, type Guest, type Store } from "./store.ts";
import type { PlayerReport, SearchHit } from "./types.ts";

const GUEST_COOKIE = "__Host-guest";
const ADMIN_COOKIE = "__Host-admin";
const COOKIE_AGE = 180 * 24 * 60 * 60;
const SDK_URL = "https://sdk.scdn.co/spotify-player.js";
const MINUTE = 60_000;

export interface AppOptions {
	origin: string;
	store: Store;
	spotify: Spotify;
	retryDelay?: number;
	log?: (text: string) => void;
	/** Only the tests pass these: a stand-in for Spotify that answers before anything else. */
	fake?: { sdkUrl: string; handle: (request: IncomingMessage, response: ServerResponse) => boolean };
}

export interface App {
	server: Server;
	jukebox: Jukebox;
	close: () => void;
}

class HttpError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

interface Stream {
	response: ServerResponse;
	guest?: Guest;
	admin?: Admin;
	cookie: string;
	/** The guest cookie an admin device may have as well. */
	guestCookie?: string;
	last: string;
}

function cookies(request: IncomingMessage): Record<string, string> {
	const result: Record<string, string> = {};
	for (const part of (request.headers.cookie ?? "").split(";")) {
		const at = part.indexOf("=");
		if (at > 0) result[part.slice(0, at).trim()] = part.slice(at + 1).trim();
	}
	return result;
}

/** Behind our proxy the last address in the header is the one the proxy saw itself; anything before it is hearsay. */
function address(request: IncomingMessage): string {
	const forwarded = request.headers["x-forwarded-for"];
	return (Array.isArray(forwarded) ? forwarded.at(-1) : forwarded)?.split(",").at(-1)?.trim() || request.socket.remoteAddress || "";
}

function setCookie(name: string, value: string): string {
	return `${name}=${value}; Path=/; Max-Age=${COOKIE_AGE}; HttpOnly; Secure; SameSite=Lax`;
}

function deviceLabel(agent = ""): string {
	const browser = /Edg\//.test(agent) ? "Edge" : /Firefox|FxiOS/.test(agent) ? "Firefox" : /Chrome|CriOS/.test(agent) ? "Chrome" : /Safari/.test(agent) ? "Safari" : "Browser";
	const system = /iPhone|iPad/.test(agent) ? "iOS" : /Android/.test(agent) ? "Android" : /Mac OS/.test(agent) ? "macOS" : /Windows/.test(agent) ? "Windows" : /Linux/.test(agent) ? "Linux" : "unknown system";
	return `${browser} on ${system}`;
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
	let text = "";
	for await (const chunk of request) {
		text += chunk;
		if (text.length > 4096) throw new HttpError(413, "Too much data");
	}
	try {
		const value: unknown = text ? JSON.parse(text) : {};
		if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
	} catch {}
	throw new HttpError(400, "Bad request");
}

const text = (value: unknown, max: number): string => (typeof value === "string" ? value.slice(0, max) : "");
const number = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0);

function cleanName(value: unknown): string | null {
	const name = text(value, 200).replace(/[\p{C}\s]+/gu, " ").trim();
	return [...name].slice(0, 24).join("").trim() || null;
}

function waitText(seconds: number): string {
	if (seconds <= 90) return "Spotify needs a short break. Try again in a minute.";
	return `Spotify needs a break. Search works again in about ${seconds < 5400 ? `${Math.ceil(seconds / 60)} minutes` : `${Math.ceil(seconds / 3600)} hours`}. You can still vote.`;
}

function script(name: string): string {
	return stripTypeScriptTypes(readFileSync(new URL(`web/${name}.ts`, import.meta.url), "utf8")).replaceAll('.ts"', '.js"');
}

export function createApp(options: AppOptions): App {
	const { origin, store, spotify, fake } = options;
	const log = options.log ?? (() => {});
	const jukebox = new Jukebox({ store, spotify, retryDelay: options.retryDelay, log });
	const assets: Record<string, { type: string; body: string }> = {
		"style.css": { type: "text/css", body: readFileSync(new URL("web/style.css", import.meta.url), "utf8") },
		"shared.js": { type: "text/javascript", body: script("shared") },
		"search.js": { type: "text/javascript", body: script("search") },
		"guest.js": { type: "text/javascript", body: script("guest") },
		"admin.js": { type: "text/javascript", body: script("admin") },
	};
	/** Changes when the pages do; a page that doesn't play loads itself again then. */
	const version = hash(JSON.stringify(assets) + guestPage + adminPage("")).slice(0, 12);
	const sdkUrl = fake?.sdkUrl ?? SDK_URL;

	// Only wrong tokens count. A whole party shares one address, so the right guest code always gets in, however many
	// people there scanned an old one; joins have a wide limit of their own.
	const badClaims = new Limit(20, 10 * MINUTE);
	const badJoins = new Limit(60, 10 * MINUTE);
	const joins = new Limit(300, 10 * MINUTE);
	const actions = new Limit(60, MINUTE);
	const links = new Limit(10, 10 * MINUTE);
	const searches = new Limit(40, MINUTE);
	const allSearches = new Limit(240, MINUTE);

	const guestCsp = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' https://*.scdn.co https://*.spotifycdn.com; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
	const adminCsp =
		"default-src 'none'; script-src 'self' https://sdk.scdn.co; style-src 'self'; img-src 'self' https://*.scdn.co https://*.spotifycdn.com; connect-src 'self' https://*.spotify.com wss://*.spotify.com https://*.scdn.co; media-src https://*.scdn.co https://*.spotifycdn.com blob:; frame-src https://sdk.scdn.co; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

	// Live updates: every open page has a stream; a change sends each the whole state again, if it differs.
	const streams = new Set<Stream>();
	let sending: NodeJS.Timeout | null = null;

	function send(stream: Stream, state: unknown): void {
		const data = JSON.stringify(state);
		if (data === stream.last) return;
		stream.last = data;
		stream.response.write(`data: ${data}\n\n`);
	}

	/** Sends the state to every page whose cookie still counts, and closes the others. */
	function sendAll(): void {
		sending = null;
		const guestState = jukebox.guestStates();
		for (const stream of [...streams]) {
			if (stream.admin) {
				const admin = store.admin(stream.cookie);
				if (admin) send(stream, jukebox.adminState(store.voter(admin, stream.guestCookie)));
				else stream.response.end();
			} else {
				const guest = store.guest(stream.cookie);
				if (guest) send(stream, guestState(guest));
				else stream.response.end();
			}
		}
	}

	jukebox.onChange = () => {
		sending ??= setTimeout(sendAll, 30);
	};

	function openStream(request: IncomingMessage, response: ServerResponse, who: { guest?: Guest; admin?: Admin; guestCookie?: string }, cookie: string, tab: string): void {
		const id = (stream: Stream) => (stream.admin ? `a${stream.admin.id}` : `g${stream.guest!.id}`);
		const stream: Stream = { response, ...who, cookie, last: "" };
		const others = [...streams].filter((other) => id(other) === id(stream));
		if (others.length >= 6) others[0]!.response.end();
		response.writeHead(200, { "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" });
		response.write(`retry: 2000\nevent: version\ndata: ${version}\n\n`);
		streams.add(stream);
		if (tab) jukebox.tabOpened(tab);
		response.on("close", () => {
			streams.delete(stream);
			if (tab) jukebox.tabClosed(tab);
		});
		request.socket.setKeepAlive(true, 15_000);
		send(stream, who.admin ? jukebox.adminState(store.voter(who.admin, who.guestCookie)) : jukebox.guestStates()(who.guest!));
	}

	const ticking = setInterval(() => jukebox.tick(), 1000);
	// Also notices what the command line changed: a revoked device loses its page and, if it was the player, that role.
	const checking = setInterval(() => {
		const admins = new Set(store.admins().map((admin) => admin.id));
		jukebox.adminRevoked((id) => admins.has(id));
		sendAll();
		for (const stream of streams) stream.response.write("event: ping\ndata: 1\n\n");
	}, 10_000);

	function json(response: ServerResponse, status: number, body: unknown): void {
		response.writeHead(status, { "Content-Type": "application/json" });
		response.end(JSON.stringify(body));
	}

	function html(response: ServerResponse, status: number, body: string): void {
		response.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
		response.end(body);
	}

	function bare(response: ServerResponse, status: number, page: (nonce: string) => string): void {
		const nonce = newToken(16);
		response.setHeader("Content-Security-Policy", `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`);
		html(response, status, page(nonce));
	}

	function redirect(response: ServerResponse, to: string): void {
		response.writeHead(303, { Location: to });
		response.end();
	}

	const answer = (response: ServerResponse, result: Answer) => json(response, result.ok ? 200 : 409, result.message ? { message: result.message } : {});

	async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const url = new URL(request.url ?? "/", origin);
		const path = url.pathname;
		const method = request.method ?? "GET";
		const headers: Record<string, string> = {
			"Cache-Control": "no-store",
			"Content-Security-Policy": guestCsp,
			"Cross-Origin-Opener-Policy": "same-origin",
			"Cross-Origin-Resource-Policy": "same-origin",
			"Permissions-Policy": 'camera=(), geolocation=(), microphone=(), autoplay=(self "https://sdk.scdn.co"), encrypted-media=(self "https://sdk.scdn.co"), screen-wake-lock=(self)',
			"Referrer-Policy": "no-referrer",
			"Strict-Transport-Security": "max-age=31536000",
			"X-Content-Type-Options": "nosniff",
			"X-Frame-Options": "DENY",
			"X-Robots-Tag": "noindex, nofollow",
		};
		for (const [name, value] of Object.entries(headers)) response.setHeader(name, value);
		if (fake?.handle(request, response)) return;

		const post = method === "POST";
		if (!post && method !== "GET") throw new HttpError(405, "Not allowed");
		if (post && request.headers.origin !== origin) throw new HttpError(403, "Not allowed");

		const jar = cookies(request);
		const from = address(request);

		// For someone without a cookie: the two ways in.
		if (!post && path === "/join") return bare(response, 200, joinPage);
		if (!post && path === "/admin/claim") return bare(response, 200, claimPage);
		if (post && (path === "/api/join" || path === "/api/claim")) {
			const token = text((await readBody(request)).token, 200);
			const admin = path === "/api/claim";
			if (admin ? badClaims.full(from) : !joins.take(from)) throw new HttpError(429, "Too many tries. Wait a few minutes.");
			const entered = admin ? store.claimAdmin(token, deviceLabel(request.headers["user-agent"])) : store.join(token, jar[GUEST_COOKIE], store.admin(jar[ADMIN_COOKIE]));
			if (!entered) {
				if (!(admin ? badClaims : badJoins).take(from)) throw new HttpError(429, "Too many tries. Wait a few minutes.");
				throw new HttpError(403, "This link doesn't work");
			}
			if (admin) log("a new admin device was registered");
			response.setHeader("Set-Cookie", setCookie(admin ? ADMIN_COOKIE : GUEST_COOKIE, entered.cookie));
			return json(response, 200, {});
		}

		const admin = store.admin(jar[ADMIN_COOKIE]);
		const guest = store.guest(jar[GUEST_COOKIE]);

		if (path === "/admin" || path.startsWith("/api/admin/") || path === "/spotify/callback" || path === "/app/admin.js") {
			if (!admin) {
				if (path.startsWith("/api/")) throw new HttpError(401, "Not allowed");
				return bare(response, 403, refusedPage);
			}
			return handleAdmin(request, response, url, admin, jar, post);
		}
		if (!guest) {
			if (path === "/" && admin) return redirect(response, "/admin");
			// The admin page shares the style sheet, the helpers and the search.
			if (!(admin && ["/app/style.css", "/app/shared.js", "/app/search.js"].includes(path))) {
				if (path.startsWith("/api/")) throw new HttpError(401, "Scan the QR code to join");
				return bare(response, 403, refusedPage);
			}
		}

		const asset = path.startsWith("/app/") ? assets[path.slice(5)] : undefined;
		if (!post && asset) {
			response.writeHead(200, { "Content-Type": `${asset.type}; charset=utf-8` });
			response.end(asset.body);
			return;
		}
		if (!guest) throw new HttpError(404, "Not found");
		if (!post) {
			if (path === "/") return html(response, 200, guestPage);
			if (path === "/api/events") return openStream(request, response, { guest }, jar[GUEST_COOKIE]!, "");
			if (path === "/api/search") return search(response, guest, url.searchParams.get("q") ?? "");
			throw new HttpError(404, "Not found");
		}

		if (await takePart(response, path.slice(5), guest, await readBody(request))) return;
		throw new HttpError(404, "Not found");
	}

	/** What guests and admin devices do alike, below /api/ and /api/admin/: give a name, vote, add. False: none of these. */
	async function takePart(response: ServerResponse, action: string, voter: Guest, body: Record<string, unknown>): Promise<boolean> {
		if (action !== "name" && action !== "vote" && action !== "add") return false;
		if (!actions.take(`g${voter.id}`)) throw new HttpError(429, "That was a lot at once. Wait a minute.");
		if (action === "name") {
			store.nameGuest(voter.id, cleanName(body.name));
			jukebox.changed();
			json(response, 200, {});
		} else if (action === "vote") {
			answer(response, jukebox.vote(voter, number(body.id), body.on === true));
		} else {
			const track = await spotify.track(text(body.track, 40)).catch((error: unknown) => {
				throw new HttpError(503, error instanceof SpotifyError && error.status === 429 ? waitText(error.retryAfter) : "Spotify doesn't answer. Try again.");
			});
			if (!track) throw new HttpError(404, "Spotify can't play that song here");
			answer(response, jukebox.add(voter, track));
		}
		return true;
	}

	async function search(response: ServerResponse, guest: Guest, query: string): Promise<void> {
		if (!spotify.connected) throw new HttpError(503, "The music isn't set up yet. Try again soon.");
		if (query.trim().length < 2 || query.length > 100) return json(response, 200, { hits: [] });
		if (!searches.take(`g${guest.id}`) || !allSearches.take("all")) throw new HttpError(429, "That was a lot of searching. Wait a minute.");
		try {
			const tracks = await spotify.search(query);
			const hits: SearchHit[] = tracks.map(({ id, title, artist, art }) => ({ id, title, artist, art }));
			return json(response, 200, { hits });
		} catch (error) {
			log(`search failed: ${String(error)}`);
			if (error instanceof SpotifyError && error.status === 429) {
				response.setHeader("Retry-After", String(error.retryAfter));
				throw new HttpError(503, waitText(error.retryAfter));
			}
			throw new HttpError(503, "Spotify doesn't answer. Try again.");
		}
	}

	async function handleAdmin(request: IncomingMessage, response: ServerResponse, url: URL, admin: Admin, jar: Record<string, string>, post: boolean): Promise<void> {
		const path = url.pathname;
		if (!post) {
			if (path === "/admin") {
				response.setHeader("Content-Security-Policy", adminCsp);
				return html(response, 200, adminPage(sdkUrl));
			}
			if (path === "/app/admin.js") {
				response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
				response.end(assets["admin.js"]!.body);
				return;
			}
			if (path === "/api/admin/events") return openStream(request, response, { admin, guestCookie: jar[GUEST_COOKIE] }, jar[ADMIN_COOKIE]!, text(url.searchParams.get("tab"), 40));
			if (path === "/api/admin/search") return search(response, store.voter(admin, jar[GUEST_COOKIE]), url.searchParams.get("q") ?? "");
			if (path === "/api/admin/qr") {
				const code = qrcode(0, "M");
				code.addData(`${origin}/join#${store.guestCode().token}`);
				code.make();
				const size = code.getModuleCount();
				let d = "";
				for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (code.isDark(y, x)) d += `M${x} ${y}h1v1h-1z`;
				return json(response, 200, { size, d });
			}
			if (path === "/spotify/callback") {
				const done = await spotify.callback(url.searchParams.get("code") ?? "", url.searchParams.get("state") ?? "", admin.id).catch((error: unknown) => {
					log(`Spotify login failed: ${String(error)}`);
					return false;
				});
				if (done) jukebox.loggedIn();
				return redirect(response, done ? "/admin" : "/admin#login-failed");
			}
			throw new HttpError(404, "Not found");
		}

		const body = await readBody(request);
		if (await takePart(response, path.slice("/api/admin/".length), store.voter(admin, jar[GUEST_COOKIE]), body)) return;
		const tab = text(body.tab, 40);
		switch (path) {
			case "/api/admin/login":
				if (!spotify.clientId) throw new HttpError(409, "The Spotify client ID is missing");
				return json(response, 200, { url: spotify.authorizeUrl(admin.id) });
			case "/api/admin/link":
				if (!links.take(`a${admin.id}`)) throw new HttpError(429, "That was a lot of links. Wait a few minutes.");
				return json(response, 200, { url: `${origin}/admin/claim#${store.newAdminLink(DEVICE_LINK_TTL)}` });
			case "/api/admin/token":
				return json(response, 200, {
					token: await spotify.accessToken().catch((error: unknown) => {
						log(`no access token: ${String(error)}`);
						throw new HttpError(503, "Spotify doesn't answer. Try again.");
					}),
				});
			case "/api/admin/pause":
				return answer(response, jukebox.setPaused(body.paused === true));
			case "/api/admin/skip":
				return answer(response, jukebox.skip(text(body.playId, 40)));
			case "/api/admin/remove":
				return answer(response, jukebox.remove(number(body.id)));
			case "/api/admin/new-code":
				store.rotateGuestCode();
				log("new guest code; everyone has to scan again");
				jukebox.changed();
				return json(response, 200, {});
			case "/api/admin/player": {
				const device = text(body.deviceId, 100);
				if (!tab || !device) throw new HttpError(400, "Bad request");
				return answer(response, jukebox.setPlayer(admin, tab, device, body.clicked === true, body.playing === true));
			}
			case "/api/admin/player/gone":
				jukebox.playerGone(tab, body.silent === true ? "The browser blocked the sound. Press the button to try again." : null);
				return json(response, 200, {});
			case "/api/admin/player/report": {
				const report: PlayerReport = {
					tab,
					playId: text(body.playId, 40),
					ids: Array.isArray(body.ids) ? body.ids.slice(0, 4).map((id) => text(id, 40)) : [],
					paused: body.paused === true,
					positionMs: number(body.positionMs),
					durationMs: number(body.durationMs),
					past: body.past === true,
				};
				jukebox.report(report);
				return json(response, 200, {});
			}
		}
		throw new HttpError(404, "Not found");
	}

	const server = createServer((request, response) => {
		handle(request, response).catch((error: unknown) => {
			if (!(error instanceof HttpError)) log(`error in ${request.method} ${(request.url ?? "").split("?")[0]}: ${error instanceof Error ? error.stack : String(error)}`);
			if (response.headersSent) return response.destroy();
			json(response, error instanceof HttpError ? error.status : 500, { message: error instanceof HttpError ? error.message : "Something went wrong. Try again." });
		});
	});

	return {
		server,
		jukebox,
		close: () => {
			clearInterval(ticking);
			clearInterval(checking);
			if (sending) clearTimeout(sending);
			for (const stream of streams) stream.response.end();
			server.close();
			server.closeAllConnections();
		},
	};
}
