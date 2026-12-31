// Finding songs, adding them and voting: the same on the guest page and the admin page.
import type { SearchHit } from "../types.ts";
import { $, act, call, CallError, cover, el, fill, info, t } from "./shared.ts";

/** The part of either page's state that this needs. */
interface PartyState {
	now: { trackId: string } | null;
	queue: { id: number; trackId: string; mine: boolean }[];
	asked: boolean;
}

export interface Search {
	/** Whether something is typed, so that the results are shown instead of the queue. */
	active: () => boolean;
	drawResults: (list: HTMLElement) => void;
}

/** `api` is where the calls go ("/api" or "/api/admin"); `draw` draws the page again. */
export function setupSearch(api: string, current: () => PartyState | null, draw: () => void): Search {
	/** What was found, and for which text. */
	let hits: SearchHit[] = [];
	let found = "";
	let trouble = "";
	let timer = 0;
	let request: AbortController | null = null;
	const input = $<HTMLInputElement>("q");
	const term = () => input.value.trim();

	async function search(text: string): Promise<void> {
		request?.abort();
		const mine = new AbortController();
		request = mine;
		try {
			const answer = await call<{ hits: SearchHit[] }>(`${api}/search?q=${encodeURIComponent(text)}`, undefined, mine.signal);
			if (mine.signal.aborted) return;
			hits = answer.hits;
			trouble = "";
		} catch (error) {
			if (mine.signal.aborted) return;
			hits = [];
			trouble = error instanceof CallError ? error.message : t("error");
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
		} else if (text.length < 2) trouble = t("search.short");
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
				const state = current();
				if ((await act(`${api}/name`, { name: value })) && state) state.asked = true;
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
		const state = current();
		if (!button || !state) return;
		const { vote, add } = button.dataset;
		if (vote) {
			const song = state.queue.find((other) => String(other.id) === vote);
			if (song) await act(`${api}/vote`, { id: song.id, on: !song.mine });
		} else if (add) {
			button.setAttribute("disabled", "");
			if (!state.asked && !state.queue.some((song) => song.trackId === add)) await askName();
			await act(`${api}/add`, { track: add });
			button.removeAttribute("disabled");
		} else if (button.id === "cancel") {
			input.value = "";
			input.dispatchEvent(new Event("input"));
		}
	});

	return {
		active: () => term() !== "",
		drawResults: (list) => {
			const state = current()!;
			const rows = hits.map((hit) => {
				const queued = state.queue.find((song) => song.trackId === hit.id);
				const can: "playing" | "voted" | "vote" | "add" =
					state.now?.trackId === hit.id ? "playing" : queued?.mine ? "voted" : queued ? "vote" : "add";
				return { ...hit, can };
			});
			fill(list, rows, (row) => `h${row.id}`, (row) => [
				cover(row.art, row.id),
				info(row.title, row.artist),
				row.can === "add" || row.can === "vote"
					? el("button", { class: row.can === "vote" ? "add v" : "add", "data-k": `a${row.id}`, "data-add": row.id, "aria-label": t(`song.${row.can}.label`, { title: row.title }) }, t(`song.${row.can}`))
					: el("button", { class: "add", disabled: true }, t(`song.${row.can}`)),
			], rows.length > 0 ? null : el("li", { class: "empty" }, trouble || (found === term() ? t("search.none") : t("search.waiting"))));
		},
	};
}
