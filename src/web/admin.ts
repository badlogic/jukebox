import type { AdminState, DeviceRow } from "../types.ts";
import { setupSearch } from "./search.ts";
import { $, act, call, CallError, cover, el, fill, info, listen, say, setupLanguage, svg, t, votes } from "./shared.ts";
import { mosaic } from "./drawing.ts";
import { tint } from "./tint.ts";

// The parts of Spotify's Web Playback SDK used here.
interface SdkTrack {
	id: string | null;
	linked_from?: { id: string | null };
}
interface SdkState {
	paused: boolean;
	position: number;
	duration: number;
	track_window: { current_track: SdkTrack | null; previous_tracks: SdkTrack[] };
}
interface SdkPlayer {
	connect(): Promise<boolean>;
	disconnect(): void;
	activateElement(): Promise<void>;
	getCurrentState(): Promise<SdkState | null>;
	pause(): Promise<void>;
	resume(): Promise<void>;
	addListener(event: string, listener: (event: { device_id: string; message: string }) => void): void;
}
declare global {
	interface Window {
		onSpotifyWebPlaybackSDKReady?: () => void;
		Spotify?: { Player: new (options: { name: string; getOAuthToken: (give: (token: string) => void) => void; volume: number }) => SdkPlayer };
	}
}

/** Someone chose "Just control from here" on this device, or handed the music to another one. */
const controlOnly = {
	get: () => localStorage.getItem("control-only") === "yes",
	set: (on: boolean) => (on ? localStorage.setItem("control-only", "yes") : localStorage.removeItem("control-only")),
};
/** This page has seen another device play, so it stays a remote control when that one stops for a moment. */
let remote = false;
const agent = navigator.userAgent;
const device = /iPad|Android(?!.*Mobile)/.test(agent) ? "tablet" : /iPhone|Android|Mobile/.test(agent) ? "phone" : "laptop";

/** Names this page load: the server lets one of them be the player. */
const tab = crypto.randomUUID();
let state: AdminState | null = null;
let received = 0;
let code = 0;

// Player

let sdk: SdkPlayer | null = null;
let sdkAsked = false;
/** Between the click on "Play on this laptop" and the server naming us the player. */
let connecting = 0;
let clicked = false;
let command = "";
let lock: WakeLockSentinel | null = null;
const isPlayer = () => state?.player === tab;

/** Loads Spotify's script ahead of the click, since the sound has to be allowed within the click itself. */
function loadSdk(): void {
	if (sdkAsked) return;
	sdkAsked = true;
	window.onSpotifyWebPlaybackSDKReady = () => {
		sdk = makePlayer();
		draw();
	};
	const script = el("script", { src: document.body.dataset.sdk! });
	script.onerror = () => {
		sdkAsked = false;
		script.remove();
		say(t("sdk.load"));
		setTimeout(loadSdk, 5000);
	};
	document.head.append(script);
}

function makePlayer(): SdkPlayer {
	const player = new window.Spotify!.Player({
		name: "Party jukebox",
		volume: 1,
		getOAuthToken: (give) => {
			const ask = (tries: number) =>
				call<{ token: string }>("/api/admin/token", {}).then(({ token }) => give(token), () => {
					if (tries > 0) setTimeout(() => ask(tries - 1), 3000);
				});
			void ask(5);
		},
	});
	const mine = (work: (event: { device_id: string; message: string }) => void) => (event: { device_id: string; message: string }) => {
		if (player === sdk) work(event);
	};
	// "ready" also comes after a network drop, with music that may or may not have gone on.
	player.addListener("ready", mine(async ({ device_id }) => {
		const now = await player.getCurrentState().catch(() => null);
		const ids = now?.track_window.current_track ? trackIds(now.track_window.current_track) : [];
		const playing = now !== null && !now.paused && state?.now != null && ids.includes(state.now.trackId);
		await act("/api/admin/player", { tab, deviceId: device_id, clicked, playing });
		clicked = false;
	}));
	player.addListener("player_state_changed", mine(reportSoon));
	player.addListener("autoplay_failed", mine(() => stop(true)));
	const fail = (key: "sdk.browser" | "sdk.login" | "problem.premium") => mine(({ message }) => {
		console.warn(message);
		stop(false);
		say(t(key));
	});
	player.addListener("initialization_error", fail("sdk.browser"));
	player.addListener("authentication_error", fail("sdk.login"));
	player.addListener("account_error", fail("problem.premium"));
	return player;
}

function trackIds(track: SdkTrack): string[] {
	return [track.id, track.linked_from?.id].filter((id): id is string => typeof id === "string");
}

/** Gives up being the player here, with a fresh one ready for the next click. */
function stop(silent: boolean): void {
	connecting = 0;
	clicked = false;
	const old = sdk;
	sdk = null;
	old?.disconnect();
	sdk = makePlayer();
	void call("/api/admin/player/gone", { tab, silent }).catch(() => {});
	draw();
}

function playHere(): void {
	if (!sdk) return;
	controlOnly.set(false);
	clicked = true;
	void sdk.activateElement();
	void sdk.connect();
	void keepAwake();
	clearTimeout(connecting);
	connecting = window.setTimeout(() => {
		if (isPlayer()) return;
		stop(false);
		say(t("sdk.timeout"));
	}, 20_000);
	draw();
}

async function keepAwake(): Promise<void> {
	if (!("wakeLock" in navigator) || (lock && !lock.released)) return;
	lock = await navigator.wakeLock.request("screen").catch(() => null);
}

let reportTimer = 0;
function reportSoon(): void {
	reportTimer ||= window.setTimeout(() => {
		reportTimer = 0;
		void report();
	}, 150);
}

async function report(): Promise<void> {
	const playId = state?.now?.playId;
	if (!sdk || !isPlayer() || !playId) return;
	const now = await sdk.getCurrentState().catch(() => null);
	if (state?.now?.playId !== playId) return;
	const track = now?.track_window.current_track;
	const body = {
		tab,
		playId,
		ids: track ? trackIds(track) : [],
		paused: now?.paused ?? true,
		positionMs: now?.position ?? 0,
		durationMs: now?.duration ?? 0,
		past: now?.track_window.previous_tracks.some((other) => trackIds(other).includes(state!.now!.trackId)) ?? false,
	};
	await call("/api/admin/player/report", body).catch(() => {}); // The next one comes in a few seconds.
}
setInterval(() => void report(), 4000);

/** Does what the server wants from the player: pause or play, and silence when the queue has run out. */
function follow(before: AdminState | null): void {
	if (!sdk) return;
	if (before?.player === tab && !isPlayer() && !connecting) {
		// Another device took over, or the server gave up on this one.
		if (state!.player) controlOnly.set(true);
		const old = sdk;
		sdk = null;
		old.disconnect();
		sdk = makePlayer();
		return;
	}
	if (!isPlayer()) return;
	if (connecting) {
		clearTimeout(connecting);
		connecting = 0;
	}
	if (!state!.now) {
		if (before?.now) void sdk.pause();
		return;
	}
	const wanted = `${state!.now.playId} ${state!.now.command}`;
	const sameSong = before?.now?.playId === state!.now.playId;
	if (sameSong && wanted !== command) void (state!.now.wantPaused ? sdk.pause() : sdk.resume());
	command = wanted;
}

document.addEventListener("visibilitychange", () => {
	if (!document.hidden && isPlayer()) void keepAwake();
});
window.addEventListener("pagehide", () => {
	if (isPlayer()) navigator.sendBeacon("/api/admin/player/gone", JSON.stringify({ tab }));
});

// Page

let searching = false;
const search = setupSearch("/api/admin", () => state, draw);

function progress(): void {
	const now = state?.now;
	const bar = document.getElementById("fillbar");
	if (!now || !bar) return;
	const position = now.positionMs + (now.paused ? 0 : performance.now() - received);
	bar.style.transform = `scaleX(${Math.min(1, position / now.durationMs)})`;
}
setInterval(progress, 1000);

function drawSetup(step: AdminState["step"]): void {
	const go = $<HTMLButtonElement>("go");
	go.hidden = step === "client-id";
	$("control").hidden = step !== "play";
	if (step === "play") {
		$("st").textContent = t("setup.play");
		$("sp").textContent = t(state!.problem ?? `setup.play.${device}`);
		go.textContent = t(connecting ? "setup.starting" : `setup.button.${device}`);
		go.disabled = connecting !== 0 || !sdk;
	} else {
		$("st").textContent = t("setup.login");
		$("sp").textContent = t(step === "login" ? "setup.login.text" : "setup.noId.text");
		go.textContent = t("setup.login.button");
		go.disabled = false;
	}
}

function draw(): void {
	if (!state) return;
	const { now, queue, step } = state;
	if (state.player && !isPlayer()) remote = true;
	const setup = step === "play" ? !(controlOnly.get() || remote) || connecting !== 0 : step !== "party";
	$("tv").classList.toggle("setting", setup);
	if (setup) drawSetup(step);
	const shown = document.documentElement.lang + (now ? now.playId : "nothing");
	if ($("now").dataset.shown !== shown) {
		$("now").dataset.shown = shown;
		$("now").replaceChildren(
			cover(now?.artBig ?? "", now?.trackId ?? ""),
			now
				? el("div", { class: "grow" }, el("div", { class: `t${now.title.length > 48 ? " longer" : now.title.length > 22 ? " long" : ""}` }, now.title), el("div", { class: "ar" }, now.artist),
						now.pickedBy !== null && el("div", { class: "by" }, t("pickedBy", { name: now.pickedBy })), el("div", { class: "bar" }, el("i", { id: "fillbar" })))
				: el("div", { class: "grow" }, el("div", { class: "t" }, t("now.nothing")), el("div", { class: "ar" }, t("now.starts"))),
		);
	}
	void tint(now?.art ?? "");
	progress();
	drawList(queue);
	const pause = $<HTMLButtonElement>("pause");
	pause.classList.toggle("paused", now?.wantPaused === true);
	pause.lastElementChild!.textContent = t(now?.wantPaused ? "play" : "pause");
	pause.disabled = !now || !state.player;
	$<HTMLButtonElement>("skip").disabled = !now || !state.player;
	const volume = $<HTMLInputElement>("volume");
	if (!sliding) volume.value = String(state.volume);
	volume.disabled = !state.player;
	$("where").textContent = state.playsOn !== null ? t("here.on", { name: state.playsOn }) : isPlayer() || !state.player ? "" : t("here.other");
	$("silent").textContent = t(now ? "here.noneNow" : "here.noneYet");
	$("silent").parentElement!.hidden = state.player !== null;
	$("here").hidden = isPlayer() || !state.player;
	for (const button of document.querySelectorAll<HTMLButtonElement>("[data-here]")) button.disabled = !sdk || connecting !== 0;
	if (state.code !== code) {
		code = state.code;
		void drawCode();
	}
}

/** On a phone the QR code and the rest come after the queue, so a long one is folded until someone opens it. */
const narrow = matchMedia("(max-width:760px)");
const FOLDED = 8;
let unfolded = false;
narrow.addEventListener("change", draw);

/** The queue, or while something is typed what was found, in the same place. */
function drawList(queue: AdminState["queue"]): void {
	if (searching !== search.active()) {
		$("tvq").scrollTop = 0;
		window.scrollTo(0, 0); // On a phone the results take the whole page.
	}
	searching = search.active();
	$("tv").classList.toggle("searching", searching);
	$("head").textContent = t(searching ? "search.results" : "queue");
	if (searching) return search.drawResults($("tvq"));
	const long = narrow.matches && queue.length > FOLDED + 2;
	const shown = long && !unfolded ? queue.slice(0, FOLDED) : queue;
	fill($("tvq"), shown, (song) => String(song.id), (song) => [
		cover(song.art, song.trackId),
		info(song.title, song.pickedBy === null ? song.artist : t("queue.pickedBy", { artist: song.artist, name: song.pickedBy })),
		el("button", { class: "votes", "data-k": `v${song.id}`, "data-vote": String(song.id), "aria-pressed": String(song.mine), "aria-label": t("vote.label", { title: song.title, votes: votes(song.votes) }) },
			el("i", { class: "up" }), el("span", {}, String(song.votes)), el("span", { class: "word" }, votes(song.votes).replace(/^\d+ /, ""))),
		el("button", { class: "x", "data-k": `r${song.id}`, "data-remove": String(song.id), "aria-label": t("remove", { title: song.title }) }, "\u00d7"),
	], queue.length === 0
		? el("li", { class: "empty" }, svg(mosaic(8, 1, 1)), el("p", {}, t("queue.scan")))
		: queue.length < 4 ? el("li", { class: "row ask-next" }, cover("", "next"), el("button", { class: "grow", "data-find": true }, el("b", { class: "n" }, t("next.ask")), el("span", { class: "s" }, t("next.admin"))))
			: long ? el("li", { class: "fold" }, el("button", { "data-fold": true, "aria-expanded": String(unfolded) }, unfolded ? t("queue.fewer") : t("queue.all", { count: queue.length }))) : null);
}

async function drawCode(): Promise<void> {
	const { size, d } = await call<{ size: number; d: string }>("/api/admin/qr");
	const picture = () => svg(`<svg viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" aria-hidden="true"><path fill="#14211b" d="${d}"/></svg>`);
	$("qr").replaceChildren(picture());
	$("big").replaceChildren(picture());
}

// Where it plays: this page, or a device of Spotify's own that the server drives.

let looking = 0;
async function listDevices(): Promise<void> {
	const list = $("device-list");
	const here = el("li", { class: "row" }, el("button", { "data-device": "", ...(isPlayer() ? { "aria-current": "true" } : {}), disabled: !sdk },
		el("b", {}, t(`where.this.${device}`)), el("span", {}, t(isPlayer() ? "where.chosen" : "where.this.text"))));
	if (list.children.length === 0) list.replaceChildren(here);
	else list.firstElementChild!.replaceWith(here);
	const mine = ++looking;
	$("device-hint").textContent = t("where.loading");
	$("devices-login").hidden = true;
	$<HTMLButtonElement>("devices-refresh").disabled = true;
	try {
		const { devices } = await call<{ devices: DeviceRow[] }>("/api/admin/devices");
		if (mine !== looking) return;
		list.replaceChildren(here, ...devices.map(({ id, name, kind, usable, chosen }) =>
			el("li", { class: "row" }, el("button", { "data-device": id, disabled: !usable, ...(chosen ? { "aria-current": "true" } : {}) },
				el("b", {}, name), el("span", {}, t(chosen ? "where.chosen" : usable ? `kind.${kind}` : "where.locked"))))));
		$("device-hint").textContent = t(devices.length > 0 ? "where.missing" : "where.none");
	} catch (error) {
		if (mine !== looking) return;
		$("device-hint").textContent = error instanceof CallError ? error.message : t("error");
		$("devices-login").hidden = $("device-hint").textContent !== t("where.login");
	}
	$<HTMLButtonElement>("devices-refresh").disabled = false;
}

async function choose(id: string): Promise<void> {
	if (id === "") {
		$<HTMLDialogElement>("devices").close();
		if (!isPlayer()) playHere();
		return;
	}
	if (!(await act("/api/admin/device", { id }))) return void listDevices();
	controlOnly.set(true);
	$<HTMLDialogElement>("devices").close();
}

async function login(): Promise<void> {
	const answer = await call<{ url: string }>("/api/admin/login", {}).catch(() => null);
	if (answer) location.href = answer.url;
	else say(t("error"));
}

async function addDevice(): Promise<void> {
	try {
		$<HTMLInputElement>("link").value = (await call<{ url: string }>("/api/admin/link", {})).url;
	} catch (error) {
		return say(error instanceof CallError ? error.message : t("error"));
	}
	$("link-share").hidden = !("share" in navigator);
	$("link-copy").textContent = t("device.copy");
	$<HTMLDialogElement>("add-device").showModal();
	$("link-copy").focus();
}

async function copyLink(): Promise<void> {
	const link = $<HTMLInputElement>("link");
	link.select();
	const done = await navigator.clipboard.writeText(link.value).then(() => true, () => document.execCommand("copy"));
	$("link-copy").textContent = t(done ? "device.copied" : "device.byHand");
}
$("add-device").addEventListener("close", () => {
	$<HTMLInputElement>("link").value = "";
});

let sure = 0;
function newCode(): void {
	const button = $("code");
	const reset = () => {
		clearTimeout(sure);
		sure = 0;
		button.textContent = t("code.new");
	};
	if (!sure) {
		button.textContent = t("code.sure");
		say(t("code.warn"));
		sure = window.setTimeout(reset, 5000);
		return;
	}
	reset();
	void act("/api/admin/new-code", {}).then((done) => done && say(t("code.done")));
}

// One call when the slider is let go: every call counts against the same quota as the songs and searches.
let sliding = false;
$("volume").addEventListener("input", () => {
	sliding = true;
});
$("volume").addEventListener("change", () => {
	void act("/api/admin/volume", { volume: Number($<HTMLInputElement>("volume").value) }).finally(() => {
		sliding = false;
		draw();
	});
});

document.addEventListener("click", (event) => {
	const target = event.target as Element;
	if (target.closest("#big")) return $<HTMLDialogElement>("big").close();
	const button = target.closest("button");
	if (!button || !state) return;
	if (button.dataset.remove) void act("/api/admin/remove", { id: Number(button.dataset.remove) });
	else if (button.dataset.fold !== undefined) {
		unfolded = !unfolded;
		draw();
		if (!unfolded) $("tvq").parentElement!.scrollIntoView();
	} else if (button.dataset.find !== undefined) $("q").focus();
	else if (button.id === "pause") void act("/api/admin/pause", { paused: !state.now?.wantPaused });
	else if (button.id === "skip" && state.now) void act("/api/admin/skip", { playId: state.now.playId });
	else if (button.id === "qr") $<HTMLDialogElement>("big").showModal();
	else if (button.id === "code") newCode();
	else if (button.id === "device") void addDevice();
	else if (button.id === "link-copy") void copyLink();
	else if (button.id === "link-share") void navigator.share({ url: $<HTMLInputElement>("link").value }).catch(() => {});
	else if (button.id === "link-close") $<HTMLDialogElement>("add-device").close();
	else if (button.id === "control") {
		controlOnly.set(true);
		draw();
	} else if (button.dataset.here !== undefined) playHere();
	else if (button.id === "go" && state.step === "play") playHere();
	else if (button.id === "go" || button.id === "devices-login") void login();
	else if (button.dataset.where !== undefined) {
		$("device-list").replaceChildren();
		$<HTMLDialogElement>("devices").showModal();
		void listDevices();
	} else if (button.dataset.device !== undefined) void choose(button.dataset.device);
	else if (button.id === "devices-refresh") void listDevices();
	else if (button.id === "devices-close") $<HTMLDialogElement>("devices").close();
});

setupLanguage(draw);
listen<AdminState>(`/api/admin/events?tab=${tab}`, (next) => {
	const before = state;
	state = next;
	received = performance.now();
	if (next.step === "play" || next.step === "party") loadSdk();
	follow(before);
	draw();
	if (next.problem && next.step === "party") say(t(next.problem), true);
	else if (before?.problem && !next.problem) $("toast").classList.remove("on");
}, () => isPlayer() || connecting !== 0 || search.active());
if (location.hash === "#login-failed") say(t("login.failed"));
if (location.hash) history.replaceState(null, "", "/admin");
