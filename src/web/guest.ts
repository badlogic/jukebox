import type { GuestState, SearchHit } from "../types.ts";
import { $, act, call, CallError, cover, el, fill, info, listen, say } from "./shared.ts";

let state: GuestState | null = null;
/** What was found, and for which text. */
let hits: SearchHit[] = [];
let found = "";
let trouble = "";
let timer = 0;
let request: AbortController | null = null;
const input = $<HTMLInputElement>("q");
const term = () => input.value.trim();

function draw(): void {
	if (!state) return;
	const { now, queue } = state;
	const mini = now ? [now.title, `${now.paused ? "Paused" : "Playing now"}: ${now.artist}`, now.art] : ["Nothing playing yet", "Pick the first song", ""];
	if ($("mini").dataset.shown !== mini.join("\n")) {
		$("mini").dataset.shown = mini.join("\n");
		$("mini").replaceChildren(cover(mini[2]!), info(mini[0]!, mini[1]!));
	}
	$("phone").classList.toggle("searching", term() !== "");
	if (term() === "") {
		$("head").replaceChildren("Up next ", el("span", {}, "Most votes plays first"));
		fill($("pq"), queue, (song) => String(song.id), (song) => [
			cover(song.art),
			info(song.title, song.artist + (song.yours ? ", your pick" : "")),
			el("button", { class: "vote", "data-k": `v${song.id}`, "data-vote": String(song.id), "aria-pressed": String(song.mine), "aria-label": `Vote for ${song.title}, ${song.votes} votes` },
				el("span", { "aria-hidden": "true" }, "\u25b2"), String(song.votes)),
		], now ? "Nothing queued. Search for the next song." : "Nothing queued. Search for a song to start.");
		return;
	}
	$("head").replaceChildren("Results");
	const rows = hits.map((hit) => {
		const queued = queue.find((song) => song.trackId === hit.id);
		const label = now?.trackId === hit.id ? "Playing" : state!.played.includes(hit.id) ? "Played" : queued?.mine ? "Voted" : queued ? "Vote" : "Add";
		return { ...hit, label };
	});
	fill($("pq"), rows, (row) => `h${row.id}`, (row) => [
		cover(row.art),
		info(row.title, row.artist),
		row.label === "Add" || row.label === "Vote"
			? el("button", { class: row.label === "Vote" ? "add v" : "add", "data-k": `a${row.id}`, "data-add": row.id, "aria-label": `${row.label === "Vote" ? "Vote for" : "Add"} ${row.title}` }, row.label)
			: el("button", { class: "add", disabled: true }, row.label),
	], trouble || (found === term() ? "No match. Try the title and the artist." : "Searching"));
}

async function search(text: string): Promise<void> {
	request?.abort();
	const mine = new AbortController();
	request = mine;
	try {
		const answer = await call<{ hits: SearchHit[] }>(`/api/search?q=${encodeURIComponent(text)}`, undefined, mine.signal);
		if (mine.signal.aborted) return;
		hits = answer.hits;
		trouble = "";
	} catch (error) {
		if (mine.signal.aborted) return;
		hits = [];
		trouble = error instanceof CallError ? error.message : "Something went wrong. Try again.";
	}
	found = text;
	draw();
}

input.addEventListener("input", () => {
	clearTimeout(timer);
	const text = term();
	trouble = "";
	if (text === "") {
		request?.abort();
		hits = [];
		found = "";
		$("pq").parentElement!.scrollTop = 0;
	} else if (text.length < 2) trouble = "Keep typing";
	else if (text !== found) timer = window.setTimeout(() => void search(text), 400);
	draw();
});
// The phone's search key: hide the keyboard and don't wait for the pause.
input.addEventListener("keydown", (event) => {
	if (event.key !== "Enter") return;
	input.blur();
	clearTimeout(timer);
	if (term().length >= 2 && term() !== found) void search(term());
});

/** Asks for a first name before the first song, once; Skip is an answer too. */
function askName(): Promise<void> {
	const dialog = $<HTMLDialogElement>("ask");
	const name = $<HTMLInputElement>("name");
	return new Promise((resolve) => {
		const done = async (value: string) => {
			dialog.close();
			if (await act("/api/name", { name: value })) state!.asked = true;
			resolve();
		};
		$("ask-form").onsubmit = (event) => {
			event.preventDefault();
			void done(name.value);
		};
		$("ask-skip").onclick = () => void done("");
		dialog.oncancel = (event) => {
			event.preventDefault();
			void done("");
		};
		dialog.showModal();
		name.focus();
	});
}

document.addEventListener("click", async (event) => {
	const button = (event.target as Element).closest("button");
	if (!button || !state) return;
	const { vote, add } = button.dataset;
	if (vote) {
		const song = state.queue.find((other) => String(other.id) === vote);
		if (song) await act("/api/vote", { id: song.id, on: !song.mine });
	} else if (add) {
		button.setAttribute("disabled", "");
		if (!state.asked && !state.queue.some((song) => song.trackId === add)) await askName();
		await act("/api/add", { track: add });
		button.removeAttribute("disabled");
	} else if (button.id === "cancel") {
		input.value = "";
		input.dispatchEvent(new Event("input"));
	}
});

listen<GuestState>("/api/events", (next) => {
	state = next;
	draw();
});
if (location.hash) history.replaceState(null, "", "/");
window.addEventListener("offline", () => say("No connection. It comes back by itself."));
