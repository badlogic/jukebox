import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { Jukebox } from "../src/jukebox.ts";
import { SpotifyError, type Spotify } from "../src/spotify.ts";
import { Store, type Admin, type Guest } from "../src/store.ts";
import type { PlayerReport, Track } from "../src/types.ts";

const track = (id: string): Track => ({ id, uri: `spotify:track:${id}`, title: id.toUpperCase(), artist: "Someone", art: "", artBig: "", durationMs: 200_000 });

let clock: number;
let store: Store;
let box: Jukebox;
let plays: string[];
let errors: SpotifyError[];
let anna: Guest;
let tom: Guest;
let mia: Guest;
const admin: Admin = { id: 1, label: "", created: 0, seen: 0 };
const spotify = {
	clientId: "x",
	connected: true,
	onDisconnect: () => {},
	play: async (device: string, uri: string, position: number) => {
		const error = errors.shift();
		if (error) throw error;
		plays.push(`${device} ${uri.slice(14)} ${position}`);
	},
} as unknown as Spotify;

const make = () => new Jukebox({ store, spotify, now: () => clock, retryDelay: 0 });
function guest(name: string | null): Guest {
	const { cookie } = store.join(store.guestCode().token, undefined)!;
	store.nameGuest(store.guest(cookie)!.id, name);
	return store.guest(cookie)!;
}
const queue = () => box.adminState().queue.map((song) => `${song.title}:${song.votes}`).join(" ");
const playing = () => box.adminState().now?.title ?? null;
async function ready(): Promise<void> {
	box.tabOpened("tab");
	box.setPlayer(admin, "tab", "dev", true, false);
	await box.idle();
}
function report(change: Partial<PlayerReport> = {}): void {
	const now = box.adminState().now!;
	box.report({ tab: "tab", playId: now.playId, ids: [now.trackId], paused: false, positionMs: 1000, durationMs: 200_000, past: false, ...change });
}

beforeEach(() => {
	clock = 1_000_000_000_000;
	store = new Store(":memory:", () => clock);
	plays = [];
	errors = [];
	box = make();
	anna = guest("Anna");
	tom = guest("Tom");
	mia = guest(null);
});

test("most votes first, then longest waiting; one vote each, which can be taken back", () => {
	for (const id of ["a", "b", "c"]) box.add(anna, track(id));
	assert.equal(queue(), "A:1 B:1 C:1");
	const id = (title: string) => box.adminState().queue.find((song) => song.title === title)!.id;
	box.vote(tom, id("C"), true);
	box.vote(tom, id("C"), true);
	assert.equal(queue(), "C:2 A:1 B:1");
	box.vote(tom, id("B"), true);
	assert.equal(queue(), "B:2 C:2 A:1");
	box.vote(anna, id("B"), false);
	box.vote(tom, id("B"), false);
	assert.equal(queue(), "C:2 A:1 B:0");
	assert.equal(box.vote(tom, 999, true).ok, false);
});

test("adding a queued song is a vote, once", () => {
	box.add(anna, track("a"));
	assert.equal(box.add(tom, track("a")).message!.key, "add.vote");
	assert.equal(box.add(tom, track("a")).message!.key, "add.again");
	assert.equal(queue(), "A:2");
	assert.equal(box.adminState().queue[0]!.pickedBy, "Anna");
});

test("a guest can queue as many songs as they like", () => {
	for (let i = 0; i < 40; i++) assert.equal(box.add(anna, track(`s${i}`)).ok, true);
	assert.equal(box.adminState().queue.length, 40);
	assert.equal(box.guestStates()(anna).queue.every((song) => song.yours), true);
});

test("a song can come back once it no longer plays, with fresh votes", async () => {
	box.add(anna, track("a"));
	await ready();
	assert.equal(box.add(tom, track("a")).ok, false, "while it plays");
	box.add(tom, track("b"));
	box.skip(box.adminState().now!.playId);
	await box.idle();
	assert.equal(box.add(tom, track("a")).ok, true, "right after a skip");
	assert.equal(queue(), "A:1");
	assert.equal(box.guestStates()(anna).queue[0]!.mine, false, "Anna's old vote is gone");
	assert.equal(box.add(anna, track("a")).ok, true);
	assert.equal(queue(), "A:2", "waiting, so a vote");
	report();
	report({ paused: true, positionMs: 0, past: true });
	await box.idle();
	assert.equal(playing(), "A");
	report({ paused: true, positionMs: 0, past: true });
	assert.equal(playing(), "A", "its first run's end isn't its second's");
});

test("the end moves on once, whoever reports it and however often", async () => {
	for (const id of ["a", "b", "c"]) box.add(anna, track(id));
	await ready();
	report();
	const ended = { playId: box.adminState().now!.playId, ids: ["a"], paused: true, positionMs: 0, past: true };
	report(ended);
	report(ended);
	box.skip(ended.playId);
	await box.idle();
	assert.equal(playing(), "B");
	// The old song's last words, now under the new song's name, don't count either.
	report({ ids: ["a"], paused: true, positionMs: 0, past: true });
	assert.equal(playing(), "B");
	assert.deepEqual(plays, ["dev a 0", "dev b 0"]);
});

test("the clock ends a song nobody reports, and a pause is not an end", async () => {
	box.add(anna, track("a"));
	box.add(anna, track("b"));
	await ready();
	report();
	clock += 100_000;
	box.tick();
	report({ paused: true, positionMs: 101_000 });
	assert.equal(box.adminState().now!.wantPaused, true);
	clock += 500_000;
	box.tick();
	assert.equal(playing(), "A");
	box.setPaused(false);
	clock += 99_000;
	box.tick();
	assert.equal(playing(), "A");
	clock += 5000;
	box.tick();
	box.tick();
	assert.equal(playing(), "B");
});

test("another song on the device (autoplay) counts as the end; losing the device is a pause", async () => {
	for (const id of ["a", "b"]) box.add(anna, track(id));
	await ready();
	report({ ids: ["other"] });
	assert.equal(playing(), "A", "not before ours was heard");
	report();
	report({ ids: ["other"] });
	await box.idle();
	assert.equal(playing(), "B");
	report();
	report({ ids: [], paused: true, positionMs: 0 });
	assert.equal(playing(), "B");
	assert.equal(box.adminState().now!.wantPaused, true);
	box.setPaused(false);
	await box.idle();
	assert.deepEqual(plays, ["dev a 0", "dev b 0", "dev b 1000"]);
});

test("a song Spotify swapped for another release still counts as ours", async () => {
	box.add(anna, track("a"));
	await ready();
	report({ ids: ["a2", "a"], positionMs: 5000 });
	assert.equal(box.adminState().now!.paused, false);
});

test("an empty queue stops, and the next song starts by itself", async () => {
	box.add(anna, track("a"));
	await ready();
	report();
	assert.equal(box.skip(box.adminState().now!.playId).message!.key, "skip.empty");
	report({ paused: true, positionMs: 0, past: true });
	assert.equal(playing(), null);
	box.add(tom, track("b"));
	await box.idle();
	assert.equal(playing(), "B");
	assert.equal(plays.length, 2);
});

test("one player at a time; a reload goes on where it was", async () => {
	box.add(anna, track("a"));
	await ready();
	report({ positionMs: 60_000 });
	box.playerGone("tab");
	assert.equal(box.adminState().step, "play");
	clock += 60_000;
	box.tabOpened("new");
	assert.equal(box.setPlayer(admin, "stranger", "x", false, false).ok, false, "only a click takes the role");
	box.setPlayer(admin, "new", "dev2", true, false);
	await box.idle();
	assert.deepEqual(plays, ["dev a 0", "dev2 a 60000"]);
	report({ positionMs: 90_000 });
	assert.equal(Math.round(box.adminState().now!.positionMs / 1000), 60, "the old page has no say");
});

test("a short network drop changes nothing, a long one frees the role", async () => {
	box.add(anna, track("a"));
	await ready();
	report({ positionMs: 10_000 });
	box.tabClosed("tab");
	clock += 60_000;
	box.tick();
	assert.equal(box.adminState().player, "tab");
	box.tabOpened("tab");
	box.setPlayer(admin, "tab", "dev", false, true);
	await box.idle();
	assert.equal(plays.length, 1, "it never stopped, so nothing is started");
	box.tabClosed("tab");
	clock += 301_000;
	box.tick();
	assert.equal(box.adminState().player, null);
	assert.equal(playing(), "A");
});

test("everything survives a restart", async () => {
	for (const id of ["a", "b", "c"]) box.add(anna, track(id));
	await ready();
	report({ positionMs: 30_000 });
	const before = box.adminState();
	box = make();
	assert.deepEqual(box.adminState(), before);
	box.tabOpened("tab");
	report({ positionMs: 34_000 });
	report({ paused: true, positionMs: 0, past: true });
	await box.idle();
	assert.equal(playing(), "B");
	assert.deepEqual(plays, ["dev a 0", "dev b 0"]);
});

test("a device that isn't known yet is tried again; an unreachable one doesn't eat the queue", async () => {
	for (const id of ["a", "b"]) box.add(anna, track(id));
	errors = [new SpotifyError(404, "Device not found")];
	await ready();
	assert.deepEqual(plays, ["dev a 0"]);
	errors = Array.from({ length: 10 }, () => new SpotifyError(404, "Device not found"));
	box.skip(box.adminState().now!.playId);
	await box.idle();
	assert.equal(playing(), "B");
	assert.equal(box.adminState().step, "play");
	assert.equal(box.adminState().problem, "problem.unreachable");
});

test("a refused song is skipped, but not song after song", async () => {
	for (const id of ["a", "b", "c"]) box.add(anna, track(id));
	box.add(tom, track("d"));
	errors = Array.from({ length: 4 }, () => new SpotifyError(403, "Restricted"));
	await ready();
	while (plays.length === 0) await box.idle();
	assert.equal(playing(), "B");
	errors = Array.from({ length: 40 }, () => new SpotifyError(403, "Restricted"));
	box.skip(box.adminState().now!.playId);
	for (let i = 0; i < 50; i++) await box.idle();
	assert.equal(box.adminState().step, "play");
	assert.equal(errors.length > 25, true);
	assert.notEqual(playing(), null);
});

test("silence after a start is retried once, then asks for a click", async () => {
	box.add(anna, track("a"));
	await ready();
	for (const [wait, count] of [[9000, 1], [2000, 2], [11_000, 2]] as const) {
		clock += wait;
		box.tick();
		await box.idle();
		assert.equal(plays.length, count);
	}
	assert.equal(box.adminState().step, "play");
	assert.equal(playing(), "A");
});

test("guests see no names but learn which songs are theirs", () => {
	box.add(anna, track("a"));
	box.add(mia, track("b"));
	const state = box.guestStates()(mia);
	assert.equal(JSON.stringify(state).includes("Anna"), false);
	assert.deepEqual(state.queue.map((song) => [song.yours, song.mine]), [[false, false], [true, true]]);
	assert.equal(box.adminState().queue[1]!.pickedBy, null);
});

test("the volume goes to the device that plays, the last one wins, and a refusal puts it back", async () => {
	const set: string[] = [];
	let refuse = false;
	Object.assign(spotify, { volume: async (device: string, percent: number) => {
		if (refuse) throw new SpotifyError(403, "no");
		set.push(`${device} ${percent}`);
	} });
	assert.equal((await box.setVolume(50)).ok, false);
	await ready();
	await Promise.all([box.setVolume(80), box.setVolume(30)]);
	assert.equal(set.at(-1), "dev 30");
	assert.equal(box.adminState().volume, 30);
	refuse = true;
	assert.equal((await box.setVolume(90)).ok, false);
	assert.equal(box.adminState().volume, 30);
});
