// Spotify's Web API and login (authorization code with PKCE, no client secret), server side only.
import { createHash } from "node:crypto";
import { hash, newToken, type Store } from "./store.ts";
import type { Device, Track } from "./types.ts";

// `streaming` with the two user-read scopes is what the Web Playback SDK asks for; the playback scopes start songs.
const SCOPES = "streaming user-read-email user-read-private user-read-playback-state user-modify-playback-state";
const SEARCH_TTL = 60 * 60 * 1000;
const TRACK_ID = /^[A-Za-z0-9]{22}$/;

export class SpotifyError extends Error {
	readonly status: number;
	readonly reason: string;
	/** Seconds to wait, for a 429. */
	readonly retryAfter: number;
	constructor(status: number, message: string, reason = "", retryAfter = 0) {
		super(message);
		this.status = status;
		this.reason = reason;
		this.retryAfter = retryAfter;
	}
}

interface Tokens {
	refresh: string;
	access: string;
	expires: number;
}

interface ApiDevice {
	id: string | null;
	is_restricted?: boolean;
	name?: string;
	type?: string;
	volume_percent?: number | null;
	supports_volume?: boolean;
}

/** What the account plays right now, wherever that is. */
export interface Playback {
	device: Device | null;
	/** The track's id, and the original's when Spotify swapped it for another release. */
	ids: string[];
	paused: boolean;
	positionMs: number;
	durationMs: number;
}

/** What our own player page is called in Spotify's list of devices. */
export const PLAYER_NAME = "Party jukebox";

interface ApiTrack {
	linked_from?: { id?: string };
	id?: string | null;
	uri?: string;
	name?: string;
	duration_ms?: number;
	is_playable?: boolean;
	artists?: { name: string }[];
	album?: { images?: { url: string; width?: number | null }[] };
}

export interface SpotifyOptions {
	clientId: string;
	redirectUri: string;
	store: Store;
	now?: () => number;
	/** Only tests change these: production has no setting for them. */
	apiUrl?: string;
	accountsUrl?: string;
}

const KINDS: Record<string, Device["kind"]> = { computer: "computer", smartphone: "phone", tablet: "tablet", speaker: "speaker", avr: "speaker", stb: "tv", tv: "tv" };

function toDevice(device: ApiDevice | null | undefined): Device | null {
	if (!device?.id) return null;
	return { id: device.id, name: device.name || "Spotify", kind: KINDS[(device.type ?? "").toLowerCase()] ?? "other", usable: device.is_restricted !== true, volume: device.supports_volume === false ? null : (device.volume_percent ?? null) };
}

function toTrack(item: ApiTrack | null): Track | null {
	if (!item?.id || !item.uri || !item.name || !item.duration_ms || item.is_playable === false) return null;
	const images = [...(item.album?.images ?? [])].sort((a, b) => (a.width ?? 0) - (b.width ?? 0));
	const atLeast = (width: number) => (images.find((image) => (image.width ?? 0) >= width) ?? images.at(-1))?.url ?? "";
	return {
		id: item.id,
		uri: item.uri,
		title: item.name,
		artist: (item.artists ?? []).map((artist) => artist.name).join(", "),
		art: atLeast(84),
		artBig: atLeast(360),
		durationMs: item.duration_ms,
	};
}

export class Spotify {
	readonly clientId: string;
	private readonly options: SpotifyOptions;
	private readonly store: Store;
	private readonly now: () => number;
	private refreshing: Promise<string> | null = null;
	private readonly blockedUntil = { search: 0, player: 0 };
	private readonly searches = new Map<string, { at: number; tracks: Promise<Track[]> }>();
	private readonly known = new Map<string, Track>();
	/** Called when the login is gone and a person has to log in again. */
	onDisconnect: () => void = () => {};

	constructor(options: SpotifyOptions) {
		this.options = options;
		this.clientId = options.clientId;
		this.store = options.store;
		this.now = options.now ?? Date.now;
	}

	get connected(): boolean {
		return this.clientId !== "" && this.store.get<Tokens>("spotify") !== undefined;
	}

	// Login

	authorizeUrl(adminId: number): string {
		const verifier = newToken(48);
		const state = newToken();
		this.store.run("DELETE FROM oauth WHERE expires < ?", this.now());
		this.store.run("INSERT INTO oauth VALUES (?, ?, ?, ?)", hash(state), verifier, adminId, this.now() + 15 * 60_000);
		const query = new URLSearchParams({
			client_id: this.clientId,
			response_type: "code",
			redirect_uri: this.options.redirectUri,
			scope: SCOPES,
			state,
			code_challenge_method: "S256",
			code_challenge: createHash("sha256").update(verifier).digest("base64url"),
		});
		return `${this.options.accountsUrl ?? "https://accounts.spotify.com"}/authorize?${query}`;
	}

	/** Finishes a login that this same admin device began. */
	async callback(code: string, state: string, adminId: number): Promise<boolean> {
		const row = this.store.row("SELECT * FROM oauth WHERE state = ? AND admin_id = ? AND expires > ?", hash(state), adminId, this.now());
		if (!row) return false;
		this.store.run("DELETE FROM oauth WHERE state = ?", hash(state));
		if (!code) return false;
		const body = { grant_type: "authorization_code", code, redirect_uri: this.options.redirectUri, code_verifier: String(row.verifier) };
		const tokens = await this.requestTokens(body);
		if (!tokens.refresh) throw new SpotifyError(500, "Spotify sent no refresh token");
		this.store.set("spotify", tokens);
		return true;
	}

	private async requestTokens(body: Record<string, string>): Promise<Tokens> {
		const response = await fetch(`${this.options.accountsUrl ?? "https://accounts.spotify.com"}/api/token`, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ client_id: this.clientId, ...body }),
			signal: AbortSignal.timeout(10_000),
		});
		const data = (await response.json().catch(() => ({}))) as {
			access_token?: string;
			refresh_token?: string;
			expires_in?: number;
			error?: string;
		};
		if (!response.ok || !data.access_token) {
			throw new SpotifyError(response.status, `Spotify login: ${response.status} ${data.error ?? ""}`, data.error ?? "");
		}
		return {
			access: data.access_token,
			refresh: data.refresh_token ?? "",
			expires: this.now() + (data.expires_in ?? 3600) * 1000,
		};
	}

	/** A short-lived access token, refreshed when it runs out. Many callers share one refresh. */
	async accessToken(force = false): Promise<string> {
		const tokens = this.store.get<Tokens>("spotify");
		if (!tokens || !this.clientId) throw new SpotifyError(401, "Not logged in to Spotify");
		if (!force && tokens.expires - this.now() > 5 * 60_000) return tokens.access;
		this.refreshing ??= this.refresh(tokens).finally(() => {
			this.refreshing = null;
		});
		return this.refreshing;
	}

	private async refresh(old: Tokens): Promise<string> {
		try {
			const tokens = await this.requestTokens({ grant_type: "refresh_token", refresh_token: old.refresh });
			// A new refresh token replaces the old one at once; without one the old stays good.
			this.store.set("spotify", { ...tokens, refresh: tokens.refresh || old.refresh });
			return tokens.access;
		} catch (error) {
			// Only this answer means the login is over (they last six months); anything else may pass.
			if (error instanceof SpotifyError && error.reason === "invalid_grant") {
				this.store.set("spotify", null);
				this.onDisconnect();
			}
			throw error;
		}
	}

	// Web API

	private async request(kind: "search" | "player", method: string, path: string, body?: unknown): Promise<unknown> {
		const wait = this.blockedUntil[kind] - this.now();
		if (wait > 0) throw new SpotifyError(429, "Spotify asked us to wait", "", Math.ceil(wait / 1000));
		for (let attempt = 0; ; attempt++) {
			const token = await this.accessToken(attempt > 0);
			const response = await fetch(`${this.options.apiUrl ?? "https://api.spotify.com/v1"}${path}`, {
				method,
				headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
				body: body ? JSON.stringify(body) : undefined,
				signal: AbortSignal.timeout(10_000),
			});
			if (response.status === 401 && attempt === 0) {
				await response.body?.cancel();
				continue;
			}
			const text = await response.text();
			let data: unknown;
			try {
				data = text ? JSON.parse(text) : undefined;
			} catch {
				data = undefined; // Player calls sometimes answer with text that isn't JSON.
			}
			if (response.ok) return data;
			const error = (data as { error?: { message?: string; reason?: string } } | undefined)?.error;
			let retryAfter = 0;
			if (response.status === 429) {
				retryAfter = Math.max(1, Number(response.headers.get("Retry-After")) || 5);
				this.blockedUntil[kind] = this.now() + retryAfter * 1000;
			}
			throw new SpotifyError(response.status, error?.message ?? `Spotify answered ${response.status}`, error?.reason ?? "", retryAfter);
		}
	}

	search(text: string): Promise<Track[]> {
		const query = text.trim().replace(/\s+/g, " ").toLowerCase();
		const cached = this.searches.get(query);
		if (cached && this.now() - cached.at < SEARCH_TTL) return cached.tracks;
		const tracks = this.searchSpotify(query);
		this.searches.set(query, { at: this.now(), tracks });
		tracks.catch(() => this.searches.delete(query));
		if (this.searches.size > 500) this.searches.delete(this.searches.keys().next().value!);
		return tracks;
	}

	private async searchSpotify(query: string): Promise<Track[]> {
		// Ten is the most one search returns.
		const data = (await this.request("search", "GET", `/search?${new URLSearchParams({ q: query, type: "track", limit: "10" })}`)) as {
			tracks?: { items?: (ApiTrack | null)[] };
		};
		const seen = new Set<string>();
		const tracks: Track[] = [];
		for (const item of data?.tracks?.items ?? []) {
			const track = toTrack(item);
			// The same recording often comes back once per album it is on.
			const key = track ? `${track.title}\n${track.artist}`.toLowerCase() : "";
			if (!track || seen.has(key)) continue;
			seen.add(key);
			tracks.push(track);
			this.remember(track);
		}
		return tracks;
	}

	private remember(track: Track): void {
		this.known.delete(track.id);
		this.known.set(track.id, track);
		if (this.known.size > 5000) this.known.delete(this.known.keys().next().value!);
	}

	/** Looks a track up, so that a guest's request can only ever name an id, not a title or a picture. */
	async track(id: string): Promise<Track | null> {
		if (!TRACK_ID.test(id)) return null;
		const known = this.known.get(id);
		if (known) return known;
		try {
			const track = toTrack((await this.request("search", "GET", `/tracks/${id}`)) as ApiTrack);
			if (track) this.remember(track);
			return track;
		} catch (error) {
			if (error instanceof SpotifyError && (error.status === 404 || error.status === 400)) return null;
			throw error;
		}
	}

	/** The account's devices, without our own page. */
	async devices(): Promise<Device[]> {
		const data = (await this.request("player", "GET", "/me/player/devices")) as { devices?: ApiDevice[] } | undefined;
		return (data?.devices ?? []).map(toDevice).filter((device) => device !== null && device.name !== PLAYER_NAME) as Device[];
	}

	async playback(): Promise<Playback | null> {
		const data = (await this.request("player", "GET", "/me/player")) as
			| { device?: ApiDevice; is_playing?: boolean; progress_ms?: number | null; item?: ApiTrack | null }
			| undefined;
		if (!data) return null; // 204: nothing is active.
		return {
			device: toDevice(data.device),
			ids: [data.item?.id, data.item?.linked_from?.id].filter((id): id is string => typeof id === "string"),
			paused: data.is_playing !== true,
			positionMs: data.progress_ms ?? 0,
			durationMs: data.item?.duration_ms ?? 0,
		};
	}

	async pause(deviceId: string): Promise<void> {
		await this.request("player", "PUT", `/me/player/pause?${new URLSearchParams({ device_id: deviceId })}`);
	}

	async volume(deviceId: string, percent: number): Promise<void> {
		await this.request("player", "PUT", `/me/player/volume?${new URLSearchParams({ volume_percent: String(percent), device_id: deviceId })}`);
	}

	async play(deviceId: string, uri: string, positionMs: number): Promise<void> {
		const body = { uris: [uri], position_ms: Math.round(positionMs) };
		await this.request("player", "PUT", `/me/player/play?${new URLSearchParams({ device_id: deviceId })}`, body);
	}
}
