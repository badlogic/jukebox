import type { GuestState } from "../types.ts";
import { mosaic } from "./drawing.ts";
import { setupSearch } from "./search.ts";
import { $, cover, el, fill, info, listen, say, setupLanguage, svg, t, votes } from "./shared.ts";
import { tint } from "./tint.ts";

let state: GuestState | null = null;
let received = 0;
let searching = false;
const search = setupSearch("/api", () => state, draw);

function draw(): void {
	if (!state) return;
	const { now, queue } = state;
	const mini = now ? [now.title, t(now.paused ? "now.paused" : "now.playing", { artist: now.artist }), now.art, now.trackId] : [t("now.nothing"), t("now.first"), "", ""];
	if ($("mini").dataset.shown !== mini.join("\n")) {
		$("mini").dataset.shown = mini.join("\n");
		$("mini").replaceChildren(cover(mini[2]!, mini[3]!), info(mini[0]!, mini[1]!));
		void tint(mini[2]!);
	}
	progress();
	if (searching !== search.active()) $("pq").parentElement!.scrollTop = 0;
	searching = search.active();
	$("phone").classList.toggle("searching", searching);
	if (searching) {
		$("head").replaceChildren(t("search.results"));
		return search.drawResults($("pq"));
	}
	$("head").replaceChildren(`${t("queue")} `, el("span", {}, t("queue.order")));
	fill($("pq"), queue, (song) => String(song.id), (song) => [
		cover(song.art, song.trackId),
		info(song.title, song.yours ? t("queue.yours", { artist: song.artist }) : song.artist),
		el("button", { class: "vote", "data-k": `v${song.id}`, "data-vote": String(song.id), "aria-pressed": String(song.mine), "aria-label": t("vote.label", { title: song.title, votes: votes(song.votes) }) },
			el("i", { class: "up" }), String(song.votes)),
	], queue.length === 0
		? el("li", { class: "empty" }, svg(mosaic(4, 2, 1)), el("p", {}, t(now ? "queue.empty" : "queue.start")))
		: queue.length < 5 ? el("li", { class: "row ask-next" }, cover("", "next"), el("button", { class: "grow", "data-find": true }, el("b", { class: "n" }, t("next.ask")), el("span", { class: "s" }, t("next.guest")))) : null);
}

function progress(): void {
	const now = state?.now;
	const position = now ? now.positionMs + (now.paused ? 0 : performance.now() - received) : 0;
	$("fillbar").style.transform = `scaleX(${now ? Math.min(1, position / now.durationMs) : 0})`;
}
setInterval(progress, 1000);

document.addEventListener("click", (event) => {
	if ((event.target as Element).closest("[data-find]")) $("q").focus();
});
setupLanguage(draw);
listen<GuestState>("/api/events", (next) => {
	state = next;
	received = performance.now();
	draw();
}, search.active);
if (location.hash) history.replaceState(null, "", "/");
window.addEventListener("offline", () => say(t("error.dropped")));
