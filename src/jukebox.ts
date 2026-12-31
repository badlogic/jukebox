// The queue, the votes and what plays. One song moves on exactly once: every song played gets its own playId, and
// whoever reports "this one is over" (the player page, the clock, the Skip button) has to name it.
import { newToken, type Admin, type Guest, type Store } from "./store.ts";
import { SpotifyError, type Playback, type Spotify } from "./spotify.ts";
import { message, type Message } from "./web/text.ts";
import type { AdminState, Device, GuestState, NowView, PlayerReport, Problem, Track } from "./types.ts";

/**
 * How long the player page may be out of reach (bad Wi-Fi) before it has to be clicked again. Closing or reloading
 * the page gives the role back at once, and "Play here" on another device takes it at any time.
 */
const PLAYER_GRACE = 5 * 60_000;
/** How long past its length a song may run before the server ends it. */
const OVERTIME = 4_000;
/** How long a started song may stay silent before we try again, then give up. */
const SILENCE = 10_000;

// A device of Spotify's own tells us nothing by itself, so we look. Every look counts against the same quota as the
// guests' searches: about ten a song.
const LOOK = 30_000;
/** The last look before the end. From then on the clock is trusted, so that the next song is there before Autoplay. */
const LAST_LOOK = 4_000;
const TRUSTED = 12_000;
/** The next song starts this much early, about what the command takes to get there. */
const HEADSTART = 250;
/** So close to its end, another song instead of ours is Autoplay and not a person. */
const NEAR_END = 8_000;
/** How long Autoplay is kept silent after the last song. */
const QUIET = 12_000;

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
	/** The page that plays, or null for a device of Spotify's own (its app on a laptop, a speaker), driven from here. */
	tab: string | null;
	adminId: number;
	deviceId: string;
	/** Such a device's name and kind: its id may change when the app starts again. */
	name?: string;
	kind?: Device["kind"];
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
	message?: Message;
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
	private problem: Problem | null = null;
	private readonly tabs = new Map<string, number>();
	private awaySince: number;
	private startNumber = 0;
	private starting: Promise<void> = Promise.resolve();
	private failures = 0;
	private nextLook = 0;
	private lookedAt = 0;
	private looking: Promise<void> | null = null;
	/** Looks in a row that found nothing, or a pause. */
	private misses = 0;
	private pausedLooks = 0;
	private quietUntil = 0;
	private volume: number;
	private volumeAt = 0;
	/** The device that has our volume. */
	private volumeOn = "";
	private volumeCalls: Promise<unknown> = Promise.resolve();

	constructor(options: JukeboxOptions) {
		this.store = options.store;
		this.spotify = options.spotify;
		this.now = options.now ?? Date.now;
		this.retryDelay = options.retryDelay ?? 1000;
		this.log = options.log ?? (() => {});
		this.current = this.store.get<Current>("current") ?? null;
		this.player = this.store.get<Player>("player") ?? null;
		this.volume = this.store.get<number>("volume") ?? 100;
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

	add(guest: Guest, track: Track): Answer {
		if (this.current?.track.id === track.id) return { ok: false, message: message("add.playing") };
		const queued = this.store.row("SELECT id FROM queue WHERE track_id = ?", track.id);
		if (queued) {
			const fresh = this.store.run("INSERT OR IGNORE INTO votes VALUES (?, ?)", queued.id, guest.id) === 1;
			if (fresh) this.changed();
			return { ok: true, message: message(fresh ? "add.vote" : "add.again") };
		}
		this.store.transaction(() => {
			this.store.run("INSERT INTO queue (track_id, track, guest_id, added) VALUES (?, ?, ?, ?)", track.id, JSON.stringify(track), guest.id, this.now());
			this.store.run("INSERT INTO votes SELECT id, ? FROM queue WHERE track_id = ?", guest.id, track.id);
		});
		this.playIfIdle();
		this.changed();
		return { ok: true, message: message("add.done", { title: track.title }) };
	}

	vote(guest: Guest, queueId: number, on: boolean): Answer {
		if (!this.store.row("SELECT 1 AS x FROM queue WHERE id = ?", queueId)) return { ok: false, message: message("vote.gone") };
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
		if (this.queue().length === 0) return { ok: false, message: message("skip.empty") };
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
		const { player } = this;
		if (player?.tab === null) {
			this.pausedLooks = 0;
			this.nextLook = this.now() + 4000;
			if (paused) this.silence();
		}
		// Such a device gets the song again with its place in it, whatever it plays by now.
		if (!paused && player && (player.tab === null || current.device !== player.deviceId)) this.start();
		this.changed();
		return { ok: true };
	}

	/** Louder or quieter, on whatever plays. Many at once: only the last one counts. */
	async setVolume(percent: number): Promise<Answer> {
		const { player } = this;
		if (!player) return { ok: false, message: message("volume.failed") };
		const before = this.volume;
		this.keepVolume(Math.max(0, Math.min(100, Math.round(percent))));
		this.volumeAt = this.now();
		this.changed();
		const wanted = this.volume;
		const call = this.volumeCalls.then(async () => {
			if (wanted === this.volume && player === this.player) await this.spotify.volume(player.deviceId, wanted);
		});
		this.volumeCalls = call.catch(() => {});
		try {
			await call;
			this.volumeOn = player.deviceId;
			return { ok: true };
		} catch (error) {
			this.log(`volume: ${String(error)}`);
			if (wanted === this.volume) {
				this.keepVolume(before);
				this.changed();
			}
			return { ok: false, message: message("volume.failed") };
		}
	}

	private keepVolume(percent: number): void {
		this.volume = percent;
		this.store.set("volume", percent);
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
			if (top) this.store.run("DELETE FROM queue WHERE id = ?", top.id);
			this.store.set("current", after);
		});
		this.current = after;
		this.startNumber++; // Whatever start is still under way is for the song before.
		if (after) this.start();
		else if (this.player?.tab === null) {
			this.quietUntil = this.now() + QUIET;
			this.nextLook = this.now() + 2000;
			this.silence();
		}
		this.changed();
	}

	/** Pauses a device of Spotify's own, unless something of ours should play by the time it is our turn. */
	private silence(): void {
		this.starting = this.starting
			.then(async () => {
				const { current, player } = this;
				if (player?.tab === null && (!current || current.paused)) await this.spotify.pause(player.deviceId);
			})
			.catch((error) => this.log(`pause: ${String(error)}`)); // It says 403 when it is paused already.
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
				this.nextLook = this.now() + 1500;
				this.misses = this.pausedLooks = 0;
				this.failures = 0;
				this.problem = null;
				this.log(`playing: ${current.track.title}`);
				this.changed();
				// Spotify's player in our page always begins at full volume.
				if (player.tab !== null && this.volumeOn !== player.deviceId && this.volume < 100) void this.setVolume(this.volume);
				return;
			}
			const known = error instanceof SpotifyError ? error : null;
			this.log(`Spotify didn't start ${current.track.title}: ${String(error)}`);
			if (known?.status === 401) return this.changed();
			if (known?.reason === "PREMIUM_REQUIRED") return this.losePlayer("problem.premium");
			if (known?.status === 429) {
				this.problem = "problem.wait";
				this.changed();
				await this.sleep(known.retryAfter * 1000);
				continue;
			}
			if (attempt < 4) {
				if (attempt > 1 && known?.status === 404 && player.tab === null) await this.findAgain(player).catch(() => null);
				await this.sleep(attempt * this.retryDelay); // A device that just connected takes a moment to be known.
				continue;
			}
			if (known && (known.status === 400 || known.status === 403) && ++this.failures < 3) {
				return this.finish(current.playId, "Spotify refused, skipped");
			}
			this.failures = 0;
			return this.losePlayer(player.tab === null ? "problem.gone" : "problem.unreachable");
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
		return this.player !== null && (this.player.tab === null || (this.tabs.get(this.player.tab) ?? 0) > 0);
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

	/** Plays on a device of Spotify's own from now on, and goes on with the song where it was. */
	setDevice(admin: Admin, device: Device): void {
		this.freeze();
		this.player = { tab: null, adminId: admin.id, deviceId: device.id, name: device.name, kind: device.kind };
		this.volumeOn = device.id;
		if (device.volume !== null) this.keepVolume(device.volume);
		this.problem = null;
		if (this.current) {
			this.current.paused = false;
			this.current.retried = false;
			this.start();
		}
		this.playIfIdle();
		this.changed();
	}

	isChosen(device: Device): boolean {
		return this.player?.tab === null && this.player.deviceId === device.id;
	}

	playerGone(tab: string, problem: Problem | null = null): void {
		if (this.player?.tab === tab) this.losePlayer(problem);
	}

	adminRevoked(isAdmin: (id: number) => boolean): void {
		if (this.player && this.player.tab !== null && !isAdmin(this.player.adminId)) this.losePlayer(null);
	}

	private losePlayer(problem: Problem | null): void {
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
		this.heardOurs(current, report);
	}

	/** Our song on the player, as far as it says: that it's over, or where it is and whether it's paused. */
	private heardOurs(current: Current, report: Pick<PlayerReport, "paused" | "positionMs" | "durationMs" | "past">): void {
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

	// A device of Spotify's own

	/** Looks what the device does. Nothing counts that was asked before our own latest command. */
	private look(): Promise<void> {
		this.looking ??= this.lookNow().finally(() => {
			this.looking = null;
		});
		return this.looking;
	}

	private async lookNow(): Promise<void> {
		const { current, player } = this;
		if (!player) return;
		const before = [this.startNumber, current?.command].join();
		const stale = () => this.player !== player || this.current !== current || before !== [this.startNumber, this.current?.command].join();
		this.nextLook = this.now() + LOOK;
		try {
			const seen = await this.spotify.playback();
			if (stale()) return;
			this.lookedAt = this.now();
			const volume = seen?.device?.id === player.deviceId ? seen.device.volume : null;
			if (volume !== null && volume !== this.volume && this.now() - this.volumeAt > 5000) {
				this.keepVolume(volume);
				this.changed();
			}
			const nothing = !seen || (seen.paused && !(current && seen.ids.includes(current.track.id)));
			this.misses = nothing ? this.misses + 1 : 0;
			if (!current) {
				if (!nothing && this.now() < this.quietUntil && seen.device?.id === player.deviceId) this.silence();
			} else if (current.device) {
				if (nothing) await this.sawNothing(current, player, stale);
				else this.saw(seen, current, player);
			}
			if (!stale()) this.planLook();
		} catch (error) {
			this.log(`look: ${String(error)}`);
			if (!stale()) this.nextLook = this.now() + (error instanceof SpotifyError && error.retryAfter ? error.retryAfter * 1000 : 5000);
		}
	}

	private saw(seen: Playback, current: Current, player: Player): void {
		if (!seen.ids.includes(current.track.id)) {
			if (!current.heard) return; // The song before, still leaving. If ours never comes, tick() sees to it.
			if (this.position() >= current.durationMs - NEAR_END) return this.finish(current.playId, "ended (Autoplay went on)");
			// A person chose another song. Theirs plays on, and ours waits for an admin to press Play.
			this.freeze();
			current.paused = true;
			current.device = null;
			this.problem = "problem.foreign";
			return this.changed();
		}
		if (seen.device && seen.device.id !== player.deviceId) {
			// A person moved the music in the Spotify app, so that is where it plays now.
			Object.assign(player, { deviceId: seen.device.id, name: seen.device.name, kind: seen.device.kind });
			current.device = seen.device.id;
			this.changed();
		}
		this.pausedLooks = seen.paused ? this.pausedLooks + 1 : 0;
		this.heardOurs(current, { ...seen, past: false });
	}

	private async sawNothing(current: Current, player: Player, stale: () => boolean): Promise<void> {
		if (!current.heard) return;
		if (this.position() >= current.durationMs - NEAR_END) return this.finish(current.playId, "ended");
		// Between songs and devices Spotify now and then says "nothing", so one time is none.
		if (current.paused || this.misses < 2) return;
		const found = await this.findAgain(player, stale);
		if (stale()) return;
		if (found === "same") {
			this.freeze();
			current.paused = true;
			current.device = null;
			this.changed();
		} else if (found === "again") {
			this.freeze();
			this.start();
		} else this.losePlayer("problem.gone");
	}

	/** Whether the device is still there; under a new id, if its app started again. */
	private async findAgain(player: Player, stale = () => this.player !== player): Promise<"same" | "again" | "gone"> {
		const devices = await this.spotify.devices();
		if (stale() || devices.some((device) => device.id === player.deviceId)) return "same";
		const again = devices.find((device) => device.name === player.name && device.kind === player.kind && device.usable);
		if (!again) return "gone";
		player.deviceId = again.id;
		return "again";
	}

	private planLook(): void {
		const { current } = this;
		const now = this.now();
		let wait = Number.POSITIVE_INFINITY; // Nothing of ours plays there.
		if (!current) wait = now < this.quietUntil ? 2500 : wait;
		else if (current.device) {
			const left = current.durationMs - this.position();
			if (!current.heard) wait = 1500;
			else if (this.misses > 0 && !current.paused) wait = 2000;
			else if (current.paused) wait = Math.min(LOOK, 10_000 * 2 ** this.pausedLooks);
			else if (left > LOOK + LAST_LOOK) wait = LOOK;
			else if (left > LAST_LOOK + 500) wait = left - LAST_LOOK;
			else {
				wait = left + 1500;
				setTimeout(() => this.tick(), left - HEADSTART).unref(); // tick() alone may be a second late.
			}
		}
		this.nextLook = now + wait;
	}

	private tickDevice(current: Current | null): void {
		if (current?.device && !current.paused) {
			const trusted = this.now() - this.lookedAt < TRUSTED;
			if (current.heard) {
				if (trusted && this.position() >= current.durationMs - HEADSTART) return this.finish(current.playId, "ended");
				// Spotify hasn't answered for a while.
				if (this.now() - this.lookedAt > 3 * TRUSTED && this.position() >= current.durationMs + OVERTIME) return this.finish(current.playId, "ended (by the clock)");
			} else if (this.now() - current.startedAt > SILENCE) return this.retrySilent(current);
		}
		if (this.now() >= this.nextLook) void this.look();
	}

	private retrySilent(current: Current): void {
		if (current.retried) return this.losePlayer("problem.silent");
		current.retried = true;
		this.start();
	}

	/** Once a second: ends a song whose end nobody reported, retries a silent one, and lets go of a player that left. */
	tick(): void {
		const { current, player } = this;
		if (!player) return;
		if (!this.online) {
			if (this.now() - this.awaySince > PLAYER_GRACE) this.losePlayer(null);
			return;
		}
		if (player.tab === null) return this.tickDevice(current);
		if (!current || current.paused || !current.device) return;
		if (current.heard) {
			if (this.position() >= current.durationMs + OVERTIME) this.finish(current.playId, "ended (by the clock)");
		} else if (this.now() - current.startedAt > SILENCE) {
			this.retrySilent(current);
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
			played: [],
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
			played: [],
			asked: voter?.asked ?? false,
			player: this.player && (this.player.tab ?? "connect"),
			playsOn: (this.player?.tab === null && this.player.name) || null,
			volume: this.volume,
			code: this.store.guestCode().number,
			problem: this.problem,
		};
	}
}
