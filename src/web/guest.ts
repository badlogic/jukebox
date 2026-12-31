import type { GuestState } from "../types.ts";
import { setupSearch } from "./search.ts";
import { $, cover, el, fill, info, listen, say } from "./shared.ts";

let state: GuestState | null = null;
let searching = false;
const search = setupSearch("/api", () => state, draw);

function draw(): void {
	if (!state) return;
	const { now, queue } = state;
	const mini = now ? [now.title, `${now.paused ? "Paused" : "Playing now"}: ${now.artist}`, now.art] : ["Nothing playing yet", "Pick the first song", ""];
	if ($("mini").dataset.shown !== mini.join("\n")) {
		$("mini").dataset.shown = mini.join("\n");
		$("mini").replaceChildren(cover(mini[2]!), info(mini[0]!, mini[1]!));
	}
	if (searching !== search.active()) $("pq").parentElement!.scrollTop = 0;
	searching = search.active();
	$("phone").classList.toggle("searching", searching);
	if (!searching) {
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
	search.drawResults($("pq"));
}

listen<GuestState>("/api/events", (next) => {
	state = next;
	draw();
}, search.active);
if (location.hash) history.replaceState(null, "", "/");
window.addEventListener("offline", () => say("No connection. It comes back by itself."));
