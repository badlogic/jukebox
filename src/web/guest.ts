import type { GuestState } from "../types.ts";
import { setupSearch } from "./search.ts";
import { $, cover, el, fill, info, listen, say, setupLanguage, t, votes } from "./shared.ts";

let state: GuestState | null = null;
let searching = false;
const search = setupSearch("/api", () => state, draw);

function draw(): void {
	if (!state) return;
	const { now, queue } = state;
	const mini = now ? [now.title, t(now.paused ? "now.paused" : "now.playing", { artist: now.artist }), now.art] : [t("now.nothing"), t("now.first"), ""];
	if ($("mini").dataset.shown !== mini.join("\n")) {
		$("mini").dataset.shown = mini.join("\n");
		$("mini").replaceChildren(cover(mini[2]!), info(mini[0]!, mini[1]!));
	}
	if (searching !== search.active()) $("pq").parentElement!.scrollTop = 0;
	searching = search.active();
	$("phone").classList.toggle("searching", searching);
	if (!searching) {
		$("head").replaceChildren(`${t("queue")} `, el("span", {}, t("queue.order")));
		fill($("pq"), queue, (song) => String(song.id), (song) => [
			cover(song.art),
			info(song.title, song.yours ? t("queue.yours", { artist: song.artist }) : song.artist),
			el("button", { class: "vote", "data-k": `v${song.id}`, "data-vote": String(song.id), "aria-pressed": String(song.mine), "aria-label": t("vote.label", { title: song.title, votes: votes(song.votes) }) },
				el("span", { "aria-hidden": "true" }, "\u25b2"), String(song.votes)),
		], t(now ? "queue.empty" : "queue.start"));
		return;
	}
	$("head").replaceChildren(t("search.results"));
	search.drawResults($("pq"));
}

setupLanguage(draw);
listen<GuestState>("/api/events", (next) => {
	state = next;
	draw();
}, search.active);
if (location.hash) history.replaceState(null, "", "/");
window.addEventListener("offline", () => say(t("error.dropped")));
