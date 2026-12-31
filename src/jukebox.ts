// The queue, the votes and what plays. One song moves on exactly once: every song played gets its own playId, and
// whoever reports "this one is over" (the player page, the clock, the Skip button) has to name it.
import { newToken, type Admin, type Guest, type Store } from "./store.ts";
import { SpotifyError, type Spotify } from "./spotify.ts";
import type { AdminState, GuestState, NowView, PlayerReport, Track } from "./types.ts";

const MAX_WAITING = 3;
const REPLAY_AFTER = 2 * 60 * 60 * 1000;
/**
 * How long the player page may be out of reach (bad Wi-Fi) before it has to be clicked again. Closing or reloading
 * the page gives the role back at once, and "Play here" on another device takes it at any time.
 */
const PLAYER_GRACE = 5 * 60_000;
/** How long past its length a song may run before the server ends it. */
const OVERTIME = 4_000;
/** How long a started song may stay silent before we try again, then give up. */
const SILENCE = 10_000;

interface Current {
	playId: string;
	track: Track;
	pickedBy: string | null;
	positionMs: number;
	/** When positionMs was true. */
	at: number;
	durationMs: number;
	paused: boolean;
	/** Goes up when an admin pauses or plays, so the player page knows to act on it. */
	command: number;
	commandAt: number;
	/** The device that was told to play this song, or null. */
	device: string | null;
	startedAt: number;
	/** The player page said it hears this song. */
	heard: boolean;
	retried: boolean;
}

interface Player {
	tab: string;
	adminId: number;
	deviceId: string;
}

interface QueueRow {
	id: number;
	track: Track;
	guestId: number;
	name: string | null;
	votes: number;
}

export interface Answer {
	ok: boolean;
	message?: string;
}

export interface JukeboxOptions {
	store: Store;
	spotify: Spotify;
	now?: () => number;
	/** Milliseconds between tries to start a song. */
	retryDelay?: number;
	log?: (text: string) => void;
}

export class Jukebox {
	/** Called after every change people should see. */
	onChange: () => void = () => {};
	private readonly store: Store;
	private readonly spotify: Spotify;
	private readonly now: () => number;
	private readonly retryDelay: number;
	private readonly log: (text: string) => void;
	private current: Current | null;
	private player: Player | null;
	private problem: string | null = null;
	private readonly tabs = new Map<string, number>();
	private awaySince: number;
	private startNumber = 0;
	private starting: Promise<void> = Promise.resolve();
	private failures = 0;

	constructor(options: JukeboxOptions) {
		this.store = options.store;
		this.spotify = options.spotify;
		this.now = options.now ?? Date.now;
		this.retryDelay = options.retryDelay ?? 1000;
		this.log = options.log ?? (() => {});
		this.current = this.store.get<Current>("current") ?? null;
		this.player = this.store.get<Player>("player") ?? null;
		this.awaySince = this.now();
		// After a longer outage the clock says nothing about the song; the player page will.
		if (this.current && this.now() - this.current.at > 30_000) this.current.at = this.now();
		this.spotify.onDisconnect = () => this.changed();
	}

	// Queue and votes

	private queue(): QueueRow[] {
		return this.store
			.rows(`
				SELECT q.id, q.track, q.guest_id, g.name, (SELECT count(*) FROM votes v WHERE v.queue_id = q.id) AS votes
				FROM queue q JOIN guests g ON g.id = q.guest_id
				ORDER BY votes DESC, q.id ASC`)
			.map((row) => ({
				id: Number(row.id),
				track: JSON.parse(String(row.track)) as Track,
				guestId: Number(row.guest_id),
				name: row.name === null ? null : String(row.name),
				votes: Number(row.votes),
			}));
	}

	private played(): string[] {
		return this.store.rows("SELECT track_id FROM plays WHERE ended > ?", this.now() - REPLAY_AFTER).map((row) => String(row.track_id));
	}

	add(guest: Guest, track: Track): Answer {
		if (this.current?.track.id === track.id) return { ok: false, message: "That song is playing right now" };
		const queued = this.store.row("SELECT id FROM queue WHERE track_id = ?", track.id);
		if (queued) {
			const fresh = this.store.run("INSERT OR IGNORE INTO votes VALUES (?, ?)", queued.id, guest.id) === 1;
			if (fresh) this.changed();
			return { ok: true, message: fresh ? "Already queued, so that counts as your vote" : "You already voted for that song" };
		}
		if (this.played().includes(track.id)) return { ok: false, message: "That song just played. Pick another one." };
		const waiting = Number(this.store.row("SELECT count(*) AS n FROM queue WHERE guest_id = ?", guest.id)!.n);
		if (!guest.admin && waiting >= MAX_WAITING) return { ok: false, message: "You have three songs waiting. Let one play first." };
		this.store.transaction(() => {
			this.store.run("INSERT INTO queue (track_id, track, guest_id, added) VALUES (?, ?, ?, ?)", track.id, JSON.stringify(track), guest.id, this.now());
			this.store.run("INSERT INTO votes SELECT id, ? FROM queue WHERE track_id = ?", guest.id, track.id);
		});
		this.playIfIdle();
		this.changed();
		return { ok: true, message: `${track.title} is in the queue` };
	}

	vote(guest: Guest, queueId: number, on: boolean): Answer {
		if (!this.store.row("SELECT 1 AS x FROM queue WHERE id = ?", queueId)) return { ok: false, message: "That song isn't in the queue any more" };
		if (on) this.store.run("INSERT OR IGNORE INTO votes VALUES (?, ?)", queueId, guest.id);
		else this.store.run("DELETE FROM votes WHERE queue_id = ? AND guest_id = ?", queueId, guest.id);
		this.changed();
		return { ok: true };
	}

	remove(queueId: number): Answer {
		this.store.run("DELETE FROM queue WHERE id = ?", queueId);
		this.changed();
		return { ok: true };
	}

	skip(playId: string): Answer {
		if (this.current?.playId !== playId) return { ok: true };
		if (this.queue().length === 0) return { ok: false, message: "The queue is empty" };
		this.finish(playId, "skipped");
		return { ok: true };
	}

	setPaused(paused: boolean): Answer {
		const current = this.current;
		if (!current || current.paused === paused) return { ok: true };
		this.freeze();
		current.paused = paused;
		current.command++;
		current.commandAt = this.now();
		// A song that this device never got (it was paused across a reload) has to be started, not resumed.
		if (!paused && this.player && current.device !== this.player.deviceId) this.start();
		this.changed();
		return { ok: true };
	}

	// What plays

	/** The one way a song ends. Naming a song that isn't current any more does nothing. */
	private finish(playId: string, why: string): void {
		if (this.current?.playId !== playId) return;
		this.log(`${why}: ${this.current.track.title}`);
		this.next();
	}

	private next(): void {
		const top = this.queue()[0];
		const before = this.current;
		const after: Current | null = top
			? {
					playId: newToken(9),
					track: top.track,
					pickedBy: top.name,
					positionMs: 0,
					at: this.now(),
					durationMs: top.track.durationMs,
					paused: false,
					command: 0,
					commandAt: this.now(),
					device: null,
					startedAt: 0,
					heard: false,
					retried: false,
				}
			: null;
		// One step on disk, so a crash can neither lose the next song nor play it twice.
		this.store.transaction(() => {
			if (before) {
				this.store.run("DELETE FROM plays WHERE ended < ?", this.now() - REPLAY_AFTER);
				this.store.run("INSERT INTO plays VALUES (?, ?) ON CONFLICT (track_id) DO UPDATE SET ended = excluded.ended", before.track.id, this.now());
			}
			if (top) this.store.run("DELETE FROM queue WHERE id = ?", top.id);
			this.store.set("current", after);
		});
		this.current = after;
		this.startNumber++; // Whatever start is still under way is for the song before.
		if (after) this.start();
		this.changed();
	}

	private playIfIdle(): void {
		if (!this.current && this.player && this.spotify.connected && this.queue().length > 0) this.next();
	}

	loggedIn(): void {
		if (this.player && this.current && !this.current.device && !this.current.paused) this.start();
		this.playIfIdle();
		this.changed();
	}

	private start(): void {
		const number = ++this.startNumber;
		if (this.current) {
			this.current.device = null;
			this.current.heard = false;
		}
		// Spotify doesn't promise to keep the order of player calls, so there is never more than one at a time.
		this.starting = this.starting.then(() => this.runStart(number)).catch((error) => this.log(`start failed: ${String(error)}`));
	}

	/** Resolves when no start is under way (for tests). */
	idle(): Promise<void> {
		return this.starting;
	}

	private async runStart(number: number): Promise<void> {
		for (let attempt = 1; ; attempt++) {
			const { current, player } = this;
			if (number !== this.startNumber || !current || current.paused || !player) return;
			let error: unknown;
			try {
				await this.spotify.play(player.deviceId, current.track.uri, current.positionMs);
			} catch (caught) {
				error = caught;
			}
			if (number !== this.startNumber || this.current !== current || this.player !== player) return;
			if (!error) {
				current.device = player.deviceId;
				current.startedAt = current.commandAt = current.at = this.now();
				this.failures = 0;
				this.problem = null;
				this.log(`playing: ${current.track.title}`);
				this.changed();
				return;
			}
			const known = error instanceof SpotifyError ? error : null;
			this.log(`Spotify didn't start ${current.track.title}: ${String(error)}`);
			if (known?.status === 401) return this.changed();
			if (known?.reason === "PREMIUM_REQUIRED") return this.losePlayer("This needs a Spotify Premium account");
			if (known?.status === 429) {
				this.problem = "Spotify asked us to wait. The music goes on by itself.";
				this.changed();
				await this.sleep(known.retryAfter * 1000);
				continue;
			}
			if (attempt < 4) {
				await this.sleep(attempt * this.retryDelay); // A device that just connected takes a moment to be known.
				continue;
			}
			if (known && (known.status === 400 || known.status === 403) && ++this.failures < 3) {
				return this.finish(current.playId, "Spotify refused, skipped");
			}
			this.failures = 0;
			return this.losePlayer("Spotify can't reach this device. Press the button to try again.");
		}
	}

	private sleep(ms: number): Promise<void> {
		return new Promise((resolve) => setTimeout(resolve, ms).unref());
	}

	/** Where the song is now, by the last report and the clock. */
	private position(): number {
		let time = this.now();
		const current = this.current;
		if (!current) return 0;
		if (current.paused || !current.heard || !this.player) return current.positionMs;
		if (!this.online) time = Math.min(time, this.awaySince);
		return Math.min(current.durationMs + OVERTIME, current.positionMs + Math.max(0, time - current.at));
	}

	private freeze(): void {
		if (!this.current) return;
		this.current.positionMs = Math.min(this.position(), this.current.durationMs);
		this.current.at = this.now();
	}

	// The player page

	private get online(): boolean {
		return this.player !== null && (this.tabs.get(this.player.tab) ?? 0) > 0;
	}

	tabOpened(tab: string): void {
		// Nobody knows what happened while it was away, so go on from there until the page reports.
		if (tab === this.player?.tab && !this.online) this.freeze();
		this.tabs.set(tab, (this.tabs.get(tab) ?? 0) + 1);
	}

	tabClosed(tab: string): void {
		const left = (this.tabs.get(tab) ?? 1) - 1;
		if (left > 0) this.tabs.set(tab, left);
		else this.tabs.delete(tab);
		if (tab === this.player?.tab && left <= 0) this.awaySince = this.now();
	}

	/**
	 * Makes a tab the one player and goes on with the song where it was. `clicked`: someone pressed "Play on this
	 * laptop", so music should come; else Spotify's player came back by itself, and `playing` says it never stopped.
	 */
	setPlayer(admin: Admin, tab: string, deviceId: string, clicked: boolean, playing: boolean): Answer {
		if (!clicked && this.player?.tab !== tab) return { ok: false };
		this.freeze();
		this.player = { tab, adminId: admin.id, deviceId };
		this.awaySince = this.now();
		this.problem = null;
		const current = this.current;
		if (current) {
			if (clicked) current.paused = false;
			current.retried = false;
			if (playing && current.device !== null) current.device = deviceId;
			else if (!current.paused) this.start();
			else current.device = null;
		}
		this.playIfIdle();
		this.changed();
		return { ok: true };
	}

	playerGone(tab: string, problem: string | null = null): void {
		if (this.player?.tab === tab) this.losePlayer(problem);
	}

	adminRevoked(isAdmin: (id: number) => boolean): void {
		if (this.player && !isAdmin(this.player.adminId)) this.losePlayer(null);
	}

	private losePlayer(problem: string | null): void {
		this.freeze();
		if (this.current) {
			this.current.device = null;
			this.current.heard = false;
		}
		this.startNumber++;
		this.player = null;
		this.problem = problem;
		this.changed();
	}

	/** What the player page hears, on every change and every few seconds. */
	report(report: PlayerReport): void {
		const current = this.current;
		if (!current || !current.device || report.tab !== this.player?.tab || report.playId !== current.playId) return;
		const ours = report.ids.includes(current.track.id);
		if (!ours) {
			if (!current.heard) return; // The song before, still leaving. If ours never comes, tick() sees to it.
			if (report.ids.length === 0) {
				// Playback moved to another device of this account. "Play" brings it back.
				if (current.paused) return;
				this.freeze();
				current.paused = true;
				current.device = null;
				return this.changed();
			}
			if (!report.paused) this.finish(current.playId, "ended (something else plays)");
			return;
		}
		const length = report.durationMs || current.durationMs;
		if (current.heard && report.paused) {
			const over = report.positionMs >= length - 500 || (report.positionMs === 0 && (report.past || this.position() >= length - 5000));
			if (over) return this.finish(current.playId, "ended");
		}
		const drift = Math.abs(report.positionMs - this.position());
		let changed = drift > 1500 || current.durationMs !== length;
		if (!report.paused && !current.heard) {
			current.heard = true;
			changed = true;
		}
		if (!current.heard) return;
		current.positionMs = report.positionMs;
		current.durationMs = length;
		current.at = this.now();
		// Paused or resumed elsewhere (a media key, the Spotify app). Right after our own command the page may lag.
		if (report.paused !== current.paused && this.now() - current.commandAt > 3000) {
			current.paused = report.paused;
			changed = true;
		}
		if (changed) this.changed();
		else this.store.set("current", current);
	}

	/** Once a second: ends a song whose end nobody reported, retries a silent one, and lets go of a player that left. */
	tick(): void {
		const { current, player } = this;
		if (!player) return;
		if (!this.online) {
			if (this.now() - this.awaySince > PLAYER_GRACE) this.losePlayer(null);
			return;
		}
		if (!current || current.paused || !current.device) return;
		if (current.heard) {
			if (this.position() >= current.durationMs + OVERTIME) this.finish(current.playId, "ended (by the clock)");
		} else if (this.now() - current.startedAt > SILENCE) {
			if (current.retried) return this.losePlayer("No sound came from this device. Press the button to try again.");
			current.retried = true;
			this.start();
		}
	}

	// What people see

	changed(): void {
		this.store.set("current", this.current);
		this.store.set("player", this.player);
		this.onChange();
	}

	private nowView(): NowView | null {
		const current = this.current;
		if (!current) return null;
		const { id, title, artist, art, artBig } = current.track;
		return {
			playId: current.playId,
			trackId: id,
			title,
			artist,
			art,
			artBig,
			durationMs: current.durationMs,
			positionMs: Math.min(this.position(), current.durationMs),
			paused: current.paused || !this.player || !current.heard,
		};
	}

	private votes(): Map<number, Set<number>> {
		const votes = new Map<number, Set<number>>();
		for (const row of this.store.rows("SELECT queue_id, guest_id FROM votes")) {
			const guest = Number(row.guest_id);
			if (!votes.has(guest)) votes.set(guest, new Set());
			votes.get(guest)!.add(Number(row.queue_id));
		}
		return votes;
	}

	/** The queue once per change, not once per guest. */
	guestStates(): (guest: Guest) => GuestState {
		const queue = this.queue();
		const now = this.nowView();
		const played = this.played();
		const votes = this.votes();
		// While a song is only just starting it isn't "Paused" to a guest.
		const shown = now && this.current && { ...now, paused: this.current.paused || !this.player };
		return (guest) => ({
			now: shown,
			queue: queue.map(({ id, track, guestId, votes: count }) => ({
				id,
				trackId: track.id,
				title: track.title,
				artist: track.artist,
				art: track.art,
				votes: count,
				mine: votes.get(guest.id)?.has(id) ?? false,
				yours: guestId === guest.id,
			})),
			played,
			asked: guest.asked,
		});
	}

	/** What an admin device sees; the voter says which votes are its own. */
	adminState(voter: Guest | null = null): AdminState {
		const mine = voter ? this.votes().get(voter.id) : undefined;
		const now = this.nowView();
		const { current } = this;
		return {
			step: !this.spotify.clientId ? "client-id" : !this.spotify.connected ? "login" : !this.player ? "play" : "party",
			now: now && current && { ...now, pickedBy: current.pickedBy, command: current.command, wantPaused: current.paused },
			queue: this.queue().map(({ id, track, name, votes }) => ({
				id,
				trackId: track.id,
				title: track.title,
				artist: track.artist,
				art: track.art,
				votes,
				mine: mine?.has(id) ?? false,
				pickedBy: name,
			})),
			played: this.played(),
			asked: voter?.asked ?? false,
			player: this.player?.tab ?? null,
			code: this.store.guestCode().number,
			problem: this.problem,
		};
	}
}
