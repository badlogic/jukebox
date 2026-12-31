// A stand-in for Spotify: login, token, search, tracks, playback, and a player script with the real SDK's shape.
// It lives in test/, which is not in the image, and src/main.ts has no way to reach it.
import type { IncomingMessage, ServerResponse } from "node:http";
import { hash } from "../src/store.ts";

const SONGS: [string, string, number][] = [["Dancing Queen", "ABBA", 231], ["September", "Earth, Wind & Fire", 215], ["Mr. Brightside", "The Killers", 222], ["I Wanna Dance with Somebody", "Whitney Houston", 291], ["Hey Ya!", "OutKast", 235], ["Rock Me Amadeus", "Falco", 202], ["Billie Jean", "Michael Jackson", 294], ["Don't Stop Me Now", "Queen", 209], ["Superstition", "Stevie Wonder", 245], ["Crazy in Love", "Beyonc\u00e9", 236], ["Blue Monday", "New Order", 449], ["Take On Me", "a-ha", 225], ["Live Is Life", "Opus", 255], ["Get Lucky", "Daft Punk", 369], ["Africa", "Toto", 295], ["Valerie", "Mark Ronson, Amy Winehouse", 219], ["Under Pressure", "Queen, David Bowie", 248], ["Lady (Hear Me Tonight)", "Modjo", 307], ["Levels", "Avicii", 203], ["Shout", "The Isley Brothers", 267]];
const COLORS = [["#d9583b", "#f7c873"], ["#23688a", "#f2e3bc"], ["#e0a526", "#8c2f39"], ["#3d7f5c", "#f3b5a0"], ["#80354f", "#f0a35e"], ["#c9d3b0", "#2f5d50"]];

export const trackId = (index: number): string => `fakeTrack${String(index).padStart(13, "0")}`;

function song(index: number) {
	const [name, artists, seconds] = SONGS[index]!;
	const images = [640, 300, 64].map((width) => ({ url: `/fake/cover/${index}.svg`, width, height: width }));
	const id = trackId(index);
	return { id, uri: `spotify:track:${id}`, name, duration_ms: seconds * 1000, artists: artists.split(", ").map((artist) => ({ name: artist })), album: { images } };
}

const SDK = `(() => {
class Player {
	constructor(options) { this.options = options; this.on = {}; this.id = null; this.last = ""; this.state = null; addEventListener("pagehide", () => this.disconnect()) }
	addListener(name, work) { (this.on[name] ??= []).push(work); return true }
	emit(name, data) { for (const work of this.on[name] ?? []) work(data) }
	async activateElement() {}
	async connect() {
		const token = await new Promise((give) => this.options.getOAuthToken(give));
		if (!token.startsWith("access-")) { this.emit("authentication_error", { message: "bad token" }); return false }
		this.id = "device-" + Math.random().toString(36).slice(2);
		await fetch("/fake/connect?device=" + this.id, { method: "POST" });
		this.timer = setInterval(() => this.poll(), 150);
		this.emit("ready", { device_id: this.id });
		return true;
	}
	async poll() {
		const id = this.id, state = await fetch("/fake/state?device=" + id).then((r) => r.json()).catch(() => undefined);
		if (state === undefined || id !== this.id) return;
		this.state = state;
		const sign = JSON.stringify(state && [state.track_window.current_track.id, state.paused]);
		if (sign !== this.last) { this.last = sign; this.emit("player_state_changed", state) }
	}
	async getCurrentState() { if (this.id) await this.poll(); return this.state }
	async pause() { await fetch("/fake/pause?device=" + this.id, { method: "POST" }) }
	async resume() { await fetch("/fake/resume?device=" + this.id, { method: "POST" }) }
	disconnect() { clearInterval(this.timer); if (this.id) fetch("/fake/disconnect?device=" + this.id, { method: "POST", keepalive: true }); this.id = null; this.state = null }
}
window.Spotify = { Player };
window.onSpotifyWebPlaybackSDKReady?.();
})()`;

export class FakeSpotify {
	readonly sdkUrl = "/fake/sdk.js";
	/** Songs started, in order. */
	readonly plays: { device: string; index: number; positionMs: number }[] = [];
	searches = 0;
	refreshes = 0;
	/** The next answers to player or search calls, instead of the normal one. */
	readonly failures: { path: string; status: number; reason?: string; retryAfter?: number }[] = [];
	refreshFails = "";
	playing: { device: string; index: number; positionMs: number; at: number; paused: boolean; over: boolean } | null = null;
	/** The players that are connected, and so could make sound. */
	readonly devices = new Set<string>();
	/** Spotify's own apps and speakers, by id. */
	readonly connect = new Map<string, { name: string; type: string; restricted: boolean }>();
	/** What Spotify's apps do after a single song: go on with something similar. */
	autoplay = true;
	looks = 0;
	private readonly codes = new Map<string, string>();
	private access = "";
	private refresh = "";
	private count = 0;

	private position(): number {
		const { playing } = this;
		if (!playing) return 0;
		if (playing.paused) return playing.positionMs;
		const position = playing.positionMs + Date.now() - playing.at;
		if (position < SONGS[playing.index]![2] * 1000) return position;
		if (this.autoplay && this.connect.has(playing.device)) {
			Object.assign(playing, { index: 19, positionMs: 0, at: Date.now() });
			return 0;
		}
		// The way the real one ends a single song: back at the start, paused, the song itself in the list before it.
		playing.paused = playing.over = true;
		playing.positionMs = 0;
		return 0;
	}

	/** Moves the song that plays to `leftMs` before its end. */
	jump(leftMs: number): void {
		this.playing!.positionMs = SONGS[this.playing!.index]![2] * 1000 - leftMs;
		this.playing!.at = Date.now();
	}

	addDevice(name: string, type = "Computer", restricted = false): string {
		const id = `connect-${++this.count}`;
		this.connect.set(id, { name, type, restricted });
		return id;
	}

	/** Someone closes the app; what it played stops. */
	removeDevice(id: string): void {
		this.connect.delete(id);
		if (this.playing?.device === id) this.playing = null;
	}

	/** Someone uses the Spotify app itself. */
	person(change: { index?: number; positionMs?: number; paused?: boolean; device?: string }): void {
		const positionMs = change.positionMs ?? (change.index === undefined ? this.position() : 0);
		this.playing = { ...this.playing!, ...change, positionMs, at: Date.now(), over: false };
	}

	handle = (request: IncomingMessage, response: ServerResponse): boolean => {
		const url = new URL(request.url ?? "/", "http://fake");
		if (!url.pathname.startsWith("/fake/")) return false;
		let body = "";
		request.on("data", (chunk) => {
			body += chunk;
		});
		request.on("end", () => this.answer(request, response, url, body));
		return true;
	};

	private answer(request: IncomingMessage, response: ServerResponse, url: URL, body: string): void {
		const path = url.pathname.slice(5);
		const json = (status: number, value?: unknown, headers: Record<string, string> = {}) => {
			response.writeHead(status, { "Content-Type": "application/json", ...headers });
			response.end(value === undefined ? undefined : JSON.stringify(value));
		};
		const device = url.searchParams.get("device") ?? "";
		const mine = this.playing?.device === device ? this.playing : null;
		if (path === "/sdk.js") {
			response.writeHead(200, { "Content-Type": "text/javascript" });
			return void response.end(SDK);
		}
		if (path.startsWith("/cover/")) {
			const index = Number.parseInt(path.slice(7), 10);
			const [a, b] = COLORS[index % 6]!;
			response.writeHead(200, { "Content-Type": "image/svg+xml" });
			return void response.end(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path fill="${a}" d="M0 0h100v100H0z"/><circle fill="${b}" r="45" cx="${((index * 37) % 70) - 20 + 45}" cy="${((index * 53) % 70) - 10 + 45}"/></svg>`);
		}
		if (path === "/authorize") {
			const code = `code-${++this.count}`;
			this.codes.set(code, url.searchParams.get("code_challenge")!);
			response.writeHead(302, { Location: `${url.searchParams.get("redirect_uri")}?${new URLSearchParams({ code, state: url.searchParams.get("state")! })}` });
			return void response.end();
		}
		if (path === "/api/token") {
			const form = new URLSearchParams(body);
			if (form.get("grant_type") === "refresh_token") {
				this.refreshes++;
				if (this.refreshFails) return json(this.refreshFails === "invalid_grant" ? 400 : 503, { error: this.refreshFails });
				if (form.get("refresh_token") !== this.refresh) return json(400, { error: "invalid_grant" });
			} else {
				const challenge = this.codes.get(form.get("code") ?? "");
				if (!challenge || Buffer.from(hash(form.get("code_verifier") ?? ""), "hex").toString("base64url") !== challenge) return json(400, { error: "invalid_grant" });
				this.codes.delete(form.get("code")!);
			}
			this.access = `access-${++this.count}`;
			this.refresh = `refresh-${this.count}`;
			return json(200, { access_token: this.access, refresh_token: this.refresh, expires_in: 3600 });
		}
		if (path === "/connect") this.devices.add(device);
		if (path === "/disconnect") {
			this.devices.delete(device);
			if (mine) this.playing = null;
		}
		if (mine && (path === "/pause" || path === "/resume")) {
			mine.positionMs = this.position();
			mine.at = Date.now();
			mine.paused = path === "/pause";
		}
		if (path === "/state" && mine) {
			const position = this.position();
			const track = { id: trackId(mine.index), linked_from: { id: null } };
			return json(200, { paused: mine.paused, position, duration: SONGS[mine.index]![2] * 1000, track_window: { current_track: track, previous_tracks: mine.over ? [track] : [], next_tracks: [] } });
		}
		if (!path.startsWith("/v1/")) return json(200, null);

		// The Web API
		if (request.headers.authorization !== `Bearer ${this.access}`) return json(401, { error: { status: 401, message: "The access token expired" } });
		const failure = this.failures.findIndex((entry) => path.startsWith(entry.path));
		if (failure >= 0) {
			const { status, reason, retryAfter } = this.failures.splice(failure, 1)[0]!;
			return json(status, { error: { status, message: "fake failure", reason } }, retryAfter ? { "Retry-After": String(retryAfter) } : {});
		}
		if (path === "/v1/search") {
			this.searches++;
			if (Number(url.searchParams.get("limit")) > 10) return json(400, { error: { status: 400, message: "Invalid limit" } });
			const query = url.searchParams.get("q")!;
			const items = SONGS.map((_, index) => song(index)).filter((item) => `${item.name} ${item.artists.map((artist) => artist.name).join(" ")}`.toLowerCase().includes(query));
			return json(200, { tracks: { items: items.slice(0, 10) } });
		}
		if (path.startsWith("/v1/tracks/")) {
			const index = SONGS.findIndex((_, other) => trackId(other) === path.slice(11));
			return index < 0 ? json(404, { error: { status: 404, message: "Resource not found" } }) : json(200, song(index));
		}
		const about = (id: string) => {
			const app = this.connect.get(id);
			return { id, is_active: this.playing?.device === id, is_restricted: app?.restricted ?? false, name: app?.name ?? "Party jukebox", type: app?.type ?? "Computer" };
		};
		if (path === "/v1/me/player/devices") return json(200, { devices: [...this.devices, ...this.connect.keys()].map(about) });
		if (path === "/v1/me/player") {
			this.looks++;
			const positionMs = this.position();
			if (!this.playing) {
				response.writeHead(204);
				return void response.end();
			}
			return json(200, { device: about(this.playing.device), is_playing: !this.playing.paused, progress_ms: positionMs, item: song(this.playing.index) });
		}
		if (path === "/v1/me/player/pause") {
			const target = url.searchParams.get("device_id") ?? "";
			if (this.playing?.device !== target || this.playing.paused) return json(403, { error: { status: 403, message: "Player command failed: Restriction violated" } });
			this.playing.positionMs = this.position();
			this.playing.paused = true;
			response.writeHead(204);
			return void response.end();
		}
		if (path === "/v1/me/player/play") {
			const target = url.searchParams.get("device_id") ?? "";
			if (!this.devices.has(target) && !this.connect.has(target)) return json(404, { error: { status: 404, message: "Device not found" } });
			const { uris, position_ms: positionMs } = JSON.parse(body) as { uris: string[]; position_ms: number };
			const index = SONGS.findIndex((_, other) => `spotify:track:${trackId(other)}` === uris[0]);
			this.playing = { device: target, index, positionMs, at: Date.now(), paused: false, over: false };
			this.plays.push({ device: target, index, positionMs });
			response.writeHead(204);
			return void response.end();
		}
		json(404, { error: { status: 404, message: "Not found" } });
	}
}
