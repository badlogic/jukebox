// Playing on a device of Spotify's own, which tells us nothing unless we look: a whole evening on a fake clock.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { Jukebox } from "../src/jukebox.ts";
import { SpotifyError, type Playback, type Spotify } from "../src/spotify.ts";
import { Store, type Admin, type Guest } from "../src/store.ts";
import type { Device, Track } from "../src/types.ts";

const LENGTH = 200_000;
const track = (id: string): Track => ({ id, uri: `spotify:track:${id}`, title: id.toUpperCase(), artist: "", art: "", artBig: "", durationMs: LENGTH });
const laptop: Device = { id: "L1", name: "Laptop", kind: "computer", usable: true, volume: null };
const speaker: Device = { id: "S1", name: "Kitchen", kind: "speaker", usable: true, volume: null };
const admin: Admin = { id: 1, label: "", created: 0, seen: 0 };

let clock: number;
let store: Store;
let box: Jukebox;
let anna: Guest;
let devices: Device[];
/** What the account plays. A single song ends in Autoplay's pick, as in Spotify's apps. */
let playing: { device: string; song: string; positionMs: number; at: number; paused: boolean } | null;
let plays: string[];
let looks: number[];
let trouble: SpotifyError | null;

function position(): number {
	if (!playing) return 0;
	if (playing.paused) return playing.positionMs;
	const at = playing.positionMs + clock - playing.at;
	if (at < LENGTH) return at;
	playing = { ...playing, song: "autoplay", positionMs: 0, at: playing.at + LENGTH - playing.positionMs };
	return position();
}
const spotify = {
	clientId: "x",
	connected: true,
	onDisconnect: () => {},
	devices: async () => devices,
	playback: async (): Promise<Playback | null> => {
		looks.push(clock);
		if (trouble) throw trouble;
		const positionMs = position();
		if (!playing) return null;
		return { device: devices.find((device) => device.id === playing!.device) ?? null, ids: [playing.song], paused: playing.paused, positionMs, durationMs: LENGTH };
	},
	play: async (device: string, uri: string, positionMs: number) => {
		if (device !== "page" && !devices.some((other) => other.id === device)) throw new SpotifyError(404, "Device not found");
		playing = { device, song: uri.slice(14), positionMs, at: clock, paused: false };
		plays.push(`${device} ${playing.song} ${Math.round(positionMs / 1000)}`);
	},
	pause: async (device: string) => {
		if (playing?.device !== device || playing.paused) throw new SpotifyError(403, "Restriction violated");
		playing = { ...playing, positionMs: position(), paused: true };
	},
} as unknown as Spotify;

const make = () => new Jukebox({ store, spotify, now: () => clock, retryDelay: 0 });
const settle = async () => {
	for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
	await box.idle();
};
async function run(seconds: number): Promise<void> {
	for (let i = 0; i < seconds; i++) {
		clock += 1000;
		box.tick();
		await settle();
	}
}
const now = () => box.adminState().now;
/** What a person does in the Spotify app. */
function person(change: Partial<NonNullable<typeof playing>>): void {
	playing = { ...playing!, positionMs: position(), at: clock, ...change };
}
async function party(...songs: string[]): Promise<void> {
	for (const song of songs) box.add(anna, track(song));
	box.setDevice(admin, laptop);
	await settle();
}

beforeEach(() => {
	clock = 1_000_000_000_000;
	store = new Store(":memory:", () => clock);
	const { cookie } = store.join(store.guestCode().token, undefined)!;
	anna = store.guest(cookie)!;
	devices = [laptop, speaker];
	playing = null;
	plays = [];
	looks = [];
	trouble = null;
	box = make();
});

test("three songs one after the other, each once, with few looks and no Autoplay between them", async () => {
	await party("a", "b", "c");
	assert.equal(box.adminState().player, "connect");
	assert.equal(box.adminState().playsOn, "Laptop");
	const heard = new Set<string>();
	for (let i = 0; i < 598; i++) {
		await run(1);
		heard.add(playing!.song);
	}
	assert.deepEqual(plays, ["L1 a 0", "L1 b 0", "L1 c 0"]);
	assert.deepEqual([...heard], ["a", "b", "c"]);
	assert.ok(looks.length <= 33, `${looks.length} looks for three songs`);
	await run(20);
	assert.equal(now(), null);
	assert.equal(playing!.paused, true, "silence after the last song");
	const before = looks.length;
	await run(600);
	assert.equal(looks.length, before, "nobody looks when nothing plays");
	box.add(anna, track("d"));
	await settle();
	assert.equal(playing!.song, "d");
});

test("pausing, resuming and seeking in the Spotify app are followed, not fought", async () => {
	await party("a", "b");
	await run(20);
	person({ paused: true });
	await run(35);
	assert.equal(now()!.wantPaused, true);
	assert.equal(Math.round(now()!.positionMs / 1000), 20);
	await run(400);
	assert.equal(now()!.title, "A");
	assert.deepEqual(plays, ["L1 a 0"]);
	person({ paused: false, positionMs: 150_000 });
	await run(62);
	assert.equal(now()?.title, "B", "the seek brought the end closer");
	assert.deepEqual(plays, ["L1 a 0", "L1 b 0"]);
});

test("our own pause and play reach the device, and the song keeps its place", async () => {
	await party("a");
	await run(30);
	box.setPaused(true);
	await settle();
	assert.equal(playing!.paused, true);
	await run(100);
	assert.equal(now()!.wantPaused, true);
	box.setPaused(false);
	await settle();
	assert.equal(playing!.paused, false);
	assert.deepEqual(plays, ["L1 a 0", "L1 a 30"]);
});

test("a song someone picks in Spotify plays on, and ours waits for Play", async () => {
	await party("a", "b");
	await run(40);
	person({ song: "foreign", positionMs: 0 });
	await run(300);
	assert.equal(playing!.song === "foreign" || playing!.song === "autoplay", true);
	assert.equal(plays.length, 1);
	assert.equal(now()!.title, "A");
	assert.equal(box.adminState().problem, "problem.foreign");
	box.setPaused(false);
	await settle();
	assert.equal(playing!.song, "a");
	assert.equal(box.adminState().problem, null);
	await run(200);
	assert.equal(now()!.title, "B");
});

test("Autoplay that got ahead of us is replaced, or paused when the queue is empty", async () => {
	await party("a", "b");
	await run(170);
	trouble = new SpotifyError(429, "", "", 7); // No answer to the last look before the end.
	await run(27);
	trouble = null;
	await run(4);
	assert.equal(position() > 0 && playing!.song, "autoplay");
	await run(3);
	assert.equal(playing!.song, "b");
	assert.equal(plays.length, 2, "once");
	await run(170);
	trouble = new SpotifyError(429, "", "", 7);
	await run(27);
	trouble = null;
	await run(10);
	assert.equal(now(), null);
	assert.equal(playing!.paused, true);
});

test("when Spotify doesn't answer our looks for long, the clock moves on", async () => {
	await party("a", "b");
	await run(100);
	trouble = new SpotifyError(429, "", "", 60);
	await run(103);
	assert.equal(now()!.title, "A");
	await run(3);
	assert.deepEqual(plays, ["L1 a 0", "L1 b 0"]);
	assert.ok(looks.filter((at) => at > clock - 106_000).length <= 3, "and we ask no more than it allows");
});

test("a device that disappears keeps song and queue, and says so", async () => {
	await party("a", "b");
	await run(61);
	devices = [speaker];
	playing = null;
	await run(40);
	const state = box.adminState();
	assert.equal(state.step, "play");
	assert.equal(state.problem, "problem.gone");
	assert.equal(state.now!.title, "A");
	assert.equal(state.queue.length, 1);
	box.setDevice(admin, speaker);
	await settle();
	assert.equal(plays.length, 2);
	assert.match(plays[1]!, /^S1 a (6|7|8|9)\d$/, "about where it was");
});

test("an app that starts again under a new id is found by name and kind", async () => {
	await party("a", "b");
	await run(61);
	devices = [{ ...laptop, id: "L2" }, { ...laptop, id: "X", kind: "speaker" }];
	playing = null;
	await run(40);
	assert.equal(playing!.device, "L2");
	assert.equal(now()!.title, "A");
	devices = [{ ...laptop, id: "L3" }];
	playing = null;
	box.skip(now()!.playId);
	await settle();
	assert.equal(playing!.device, "L3", "also when a start meets the old id");
	assert.equal(now()!.title, "B");
});

test("music moved in the Spotify app is followed to its new device", async () => {
	await party("a", "b");
	await run(20);
	person({ device: "S1" });
	await run(30);
	assert.equal(box.adminState().playsOn, "Kitchen");
	await run(LENGTH / 1000 - 40);
	assert.equal(plays.at(-1), "S1 b 0");
});

test("one stray \"nothing plays\" changes nothing", async () => {
	await party("a");
	await run(29);
	const kept = playing;
	playing = null;
	await run(1);
	for (let i = 0; i < 3 && looks.at(-1)! < clock - 1000; i++) await run(1);
	playing = kept;
	await run(20);
	assert.equal(now()!.wantPaused, false);
	assert.equal(plays.length, 1);
});

test("between a page and a device the song goes on where it was, on one of them only", async () => {
	box.add(anna, track("a"));
	box.tabOpened("tab");
	box.setPlayer(admin, "tab", "page", true, false);
	await settle();
	clock += 50_000;
	box.report({ tab: "tab", playId: now()!.playId, ids: ["a"], paused: false, positionMs: 50_000, durationMs: LENGTH, past: false });
	box.setDevice(admin, laptop);
	await settle();
	assert.equal(box.adminState().player, "connect");
	await run(30);
	box.setPlayer(admin, "tab", "page", true, false);
	await settle();
	assert.deepEqual(plays, ["page a 0", "L1 a 50", "page a 80"]);
	const before = looks.length;
	await run(30);
	assert.equal(looks.length, before, "a page reports by itself");
});

test("a restart of our server goes on driving the device", async () => {
	await party("a", "b");
	await run(50);
	box = make();
	await run(151);
	assert.equal(now()!.title, "B");
	assert.deepEqual(plays, ["L1 a 0", "L1 b 0"]);
	assert.equal(box.adminState().playsOn, "Laptop");
});
