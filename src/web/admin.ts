import type { AdminState } from "../types.ts";
import { setupSearch } from "./search.ts";
import { $, act, call, CallError, cover, el, fill, info, listen, say } from "./shared.ts";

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
		say("Spotify's player didn't load. Trying again.");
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
	const fail = (text: string) => mine(({ message }) => {
		console.warn(message);
		stop(false);
		say(text);
	});
	player.addListener("initialization_error", fail("This browser can't play Spotify. Try Chrome, Edge, Firefox or Safari."));
	player.addListener("authentication_error", fail("Spotify didn't accept the login. Press the button to try again."));
	player.addListener("account_error", fail("This needs a Spotify Premium account"));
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
		say("Spotify didn't answer. Press the button to try again.");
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
	bar.style.width = `${Math.min(100, (position / now.durationMs) * 100)}%`;
}
setInterval(progress, 500);

function drawSetup(step: AdminState["step"]): void {
	const go = $<HTMLButtonElement>("go");
	go.hidden = step === "client-id";
	$("control").hidden = step !== "play";
	if (step === "play") {
		$("st").textContent = "Play the music here?";
		$("sp").textContent = state!.problem ?? (device === "laptop"
			? "Songs will come out of this laptop. Plug in the speakers, keep this tab open and keep the laptop awake."
			: `Songs will come out of this ${device}. Connect it to the speakers, keep this page open and the screen on.`);
		go.textContent = connecting ? "Starting" : `Play on this ${device}`;
		go.disabled = connecting !== 0 || !sdk;
	} else {
		$("st").textContent = "Start the jukebox";
		$("sp").textContent = step === "login" ? "Log in with your Spotify Premium account. Guests never need one." : "The Spotify client ID is missing. Set it on the server, then reload this page.";
		go.textContent = "Log in with Spotify";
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
	const shown = now ? now.playId : "nothing";
	if ($("now").dataset.shown !== shown) {
		$("now").dataset.shown = shown;
		$("now").replaceChildren(
			cover(now?.artBig ?? ""),
			now
				? el("div", { class: "grow" }, el("div", { class: "t" }, now.title), el("div", { class: "ar" }, now.artist),
						now.pickedBy !== null && el("div", { class: "by" }, `Picked by ${now.pickedBy}`), el("div", { class: "bar" }, el("i", { id: "fillbar" })))
				: el("div", { class: "grow" }, el("div", { class: "t" }, "Nothing playing yet"), el("div", { class: "ar" }, "The first song starts by itself.")),
		);
	}
	progress();
	drawList(queue);
	const pause = $<HTMLButtonElement>("pause");
	pause.textContent = now?.wantPaused ? "Play" : "Pause";
	pause.disabled = !now || !state.player;
	$<HTMLButtonElement>("skip").disabled = !now || !state.player;
	$("where").textContent = state.player ? "" : now ? "No device is playing right now." : "No device is playing yet.";
	$("here").hidden = isPlayer();
	$("here").textContent = state.player ? "Play here instead" : "Play here";
	$<HTMLButtonElement>("here").disabled = !sdk || connecting !== 0;
	if (state.code !== code) {
		code = state.code;
		void drawCode();
	}
}

/** The queue, or while something is typed what was found, in the same place. */
function drawList(queue: AdminState["queue"]): void {
	if (searching !== search.active()) $("tvq").scrollTop = 0;
	searching = search.active();
	$("tv").classList.toggle("searching", searching);
	$("head").textContent = searching ? "Results" : "Up next";
	if (searching) return search.drawResults($("tvq"));
	fill($("tvq"), queue, (song) => String(song.id), (song) => [
		cover(song.art),
		info(song.title, song.artist + (song.pickedBy === null ? "" : `, picked by ${song.pickedBy}`)),
		el("button", { class: "votes", "data-k": `v${song.id}`, "data-vote": String(song.id), "aria-pressed": String(song.mine), "aria-label": `Vote for ${song.title}, ${song.votes} votes` },
			el("span", { "aria-hidden": "true" }, "\u25b2"), ` ${song.votes}${song.votes === 1 ? " vote" : " votes"}`),
		el("button", { class: "x", "data-k": `r${song.id}`, "data-remove": String(song.id), "aria-label": `Remove ${song.title}` }, "\u00d7"),
	], "Nothing queued. Scan the code and pick the next song.");
}

async function drawCode(): Promise<void> {
	const { size, d } = await call<{ size: number; d: string }>("/api/admin/qr");
	const picture = () => {
		const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
		const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
		svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
		svg.setAttribute("shape-rendering", "crispEdges");
		svg.setAttribute("aria-hidden", "true");
		path.setAttribute("d", d);
		path.setAttribute("fill", "#14211b");
		svg.append(path);
		return svg;
	};
	$("qr").replaceChildren(picture());
	$("big").replaceChildren(picture());
}

async function addDevice(): Promise<void> {
	try {
		$<HTMLInputElement>("link").value = (await call<{ url: string }>("/api/admin/link", {})).url;
	} catch (error) {
		return say(error instanceof CallError ? error.message : "Something went wrong. Try again.");
	}
	$("link-share").hidden = !("share" in navigator);
	$("link-copy").textContent = "Copy";
	$<HTMLDialogElement>("add-device").showModal();
	$("link-copy").focus();
}

async function copyLink(): Promise<void> {
	const link = $<HTMLInputElement>("link");
	link.select();
	const done = await navigator.clipboard.writeText(link.value).then(() => true, () => document.execCommand("copy"));
	$("link-copy").textContent = done ? "Copied" : "Copy it by hand";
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
		button.textContent = "New code";
	};
	if (!sure) {
		button.textContent = "Lock everyone out?";
		say("Everyone has to scan the new code. Click again to do it.");
		sure = window.setTimeout(reset, 5000);
		return;
	}
	reset();
	void act("/api/admin/new-code", {}).then((done) => done && say("This is the new code"));
}

document.addEventListener("click", async (event) => {
	const target = event.target as Element;
	if (target.closest("#big")) return $<HTMLDialogElement>("big").close();
	const button = target.closest("button");
	if (!button || !state) return;
	if (button.dataset.remove) void act("/api/admin/remove", { id: Number(button.dataset.remove) });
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
	} else if (button.id === "here") playHere();
	else if (button.id === "go" && state.step === "play") playHere();
	else if (button.id === "go") {
		const answer = await call<{ url: string }>("/api/admin/login", {}).catch(() => null);
		if (answer) location.href = answer.url;
		else say("Something went wrong. Try again.");
	}
});

listen<AdminState>(`/api/admin/events?tab=${tab}`, (next) => {
	const before = state;
	state = next;
	received = performance.now();
	if (next.step === "play" || next.step === "party") loadSdk();
	follow(before);
	draw();
	if (next.problem && next.step === "party") say(next.problem, true);
	else if (before?.problem && !next.problem) $("toast").classList.remove("on");
}, () => isPlayer() || connecting !== 0 || search.active());
if (location.hash === "#login-failed") say("The Spotify login didn't work. Try again.");
if (location.hash) history.replaceState(null, "", "/admin");
