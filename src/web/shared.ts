import { drawing, numberOf } from "./drawing.ts";
import { isLanguage, message, texts, translate, type Key, type Language, type Values } from "./text.ts";

// What both pages use: building elements (text only ever goes in as text), lists that move, calls and live updates.

export const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

// Language: the server writes the page in the right one; the switch changes it here, without a reload.

const root = document.documentElement;
const language = (): Language => (isLanguage(root.lang) ? root.lang : "en");

export function t<K extends Key>(key: K, ...values: Values<K>): string {
	return translate(language(), message(key, ...values));
}

export function votes(count: number): string {
	return count === 1 ? t("votes.one") : t("votes.many", { count });
}

/** Makes the DE / EN buttons work; `draw` draws again what isn't marked in the page. */
export function setupLanguage(draw: () => void): void {
	const mark = () => {
		for (const button of document.querySelectorAll<HTMLElement>("[data-lang]")) button.setAttribute("aria-pressed", String(button.dataset.lang === language()));
	};
	document.addEventListener("click", (event) => {
		const chosen = (event.target as Element).closest<HTMLElement>("[data-lang]")?.dataset.lang;
		if (!isLanguage(chosen)) return;
		document.cookie = `lang=${chosen}; Path=/; Max-Age=31536000; SameSite=Lax; Secure`;
		root.lang = chosen;
		const words = texts[chosen];
		for (const element of document.querySelectorAll<HTMLElement>("[data-t]")) element.textContent = words[element.dataset.t as Key];
		for (const element of document.querySelectorAll<HTMLElement>("[data-label]")) element.setAttribute("aria-label", words[element.dataset.label as Key]);
		for (const element of document.querySelectorAll<HTMLElement>("[data-hint]")) element.setAttribute("placeholder", words[element.dataset.hint as Key]);
		mark();
		draw();
	});
	mark();
}

type Child = Node | string | null | false;

export function el(tag: string, attributes: Record<string, string | boolean> = {}, ...children: Child[]): HTMLElement {
	const element = document.createElement(tag);
	for (const [name, value] of Object.entries(attributes)) {
		if (value === true) element.setAttribute(name, "");
		else if (value !== false) element.setAttribute(name, value);
	}
	element.append(...children.filter((child): child is Node | string => child !== null && child !== false));
	return element;
}

/** Markup of our own making, never anything from outside. */
export function svg(markup: string): Element {
	return new DOMParser().parseFromString(markup.replace("<svg ", '<svg xmlns="http://www.w3.org/2000/svg" '), "image/svg+xml").documentElement;
}

/** A song's picture, or a drawing of our own where there is none. */
export function cover(url: string, id: string): HTMLElement {
	const box = el("div", { class: "cover" });
	const draw = () => box.replaceChildren(svg(drawing(numberOf(id))));
	if (url === "") draw();
	else {
		const image = el("img", { src: url, alt: "", decoding: "async" });
		image.onerror = draw;
		box.append(image);
	}
	return box;
}

export function info(title: string, line: string): HTMLElement {
	return el("div", { class: "grow" }, el("div", { class: "n" }, title), el("div", { class: "s" }, line));
}

let toastTimer = 0;
export function say(message: string, stay = false): void {
	$("toast").textContent = message;
	$("toast").classList.add("on");
	clearTimeout(toastTimer);
	if (!stay) toastTimer = window.setTimeout(() => $("toast").classList.remove("on"), 2600);
}

const drawn = new WeakMap<Element, string>();

/** Draws a list again: rows that didn't change stay as they are, and rows that changed place slide there. */
export function fill<T>(list: HTMLElement, items: T[], key: (item: T) => string, draw: (item: T) => Child[], after: HTMLElement | null): void {
	const calm = matchMedia("(prefers-reduced-motion:reduce)").matches;
	const active = document.activeElement;
	const focus = active instanceof HTMLElement && list.contains(active) ? active.dataset.k : undefined;
	const old = new Map<string, { row: HTMLElement; top: number }>();
	for (const row of list.children) if (row instanceof HTMLElement && row.dataset.key) old.set(row.dataset.key, { row, top: row.offsetTop });
	const changed: HTMLElement[] = [];
	const rows = items.map((item) => {
		const signature = language() + JSON.stringify(item);
		const before = old.get(key(item))?.row;
		if (before && drawn.get(before) === signature) return before;
		const row = el("li", { class: "row", "data-key": key(item) }, ...draw(item));
		drawn.set(row, signature);
		const votes = (of: HTMLElement) => of.querySelector("[data-vote]")?.textContent;
		if (before && votes(before) !== votes(row)) changed.push(row);
		return row;
	});
	if (after) {
		const last = list.lastElementChild;
		rows.push(last instanceof HTMLElement && last.className === after.className && last.textContent === after.textContent ? last : after);
	}
	if (rows.length === list.children.length && rows.every((row, index) => row === list.children[index])) return;
	list.replaceChildren(...rows);
	for (const row of rows) {
		const top = old.get(row.dataset.key ?? "")?.top;
		if (calm || top === undefined || top === row.offsetTop) continue;
		row.animate([{ transform: `translateY(${top - row.offsetTop}px)` }, { transform: "none" }], { duration: 420, easing: "cubic-bezier(.2,.8,.2,1)" });
	}
	if (!calm) for (const row of changed) row.querySelector("[data-vote]")!.animate([{ transform: "none" }, { transform: "scale(1.14)" }, { transform: "none" }], { duration: 260, easing: "ease-out" });
	if (focus) list.querySelector<HTMLElement>(`[data-k="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
}

export class CallError extends Error {}

/** Calls the server. Without a valid cookie any more, the page reloads into "Scan the QR code to join". */
export async function call<T = { message?: string }>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
	let response: Response;
	try {
		response = await fetch(path, body === undefined ? { signal } : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal });
	} catch (error) {
		if (signal?.aborted) throw error;
		throw new CallError(t("error.offline"));
	}
	if (response.status === 401) location.reload();
	const data = (await response.json().catch(() => ({}))) as T & { message?: string };
	if (!response.ok) throw new CallError(data.message ?? t("error"));
	return data;
}

/** Calls the server and shows what it says, good or bad. */
export async function act(path: string, body: unknown): Promise<boolean> {
	try {
		const { message } = await call(path, body);
		if (message) say(message);
		return true;
	} catch (error) {
		say(error instanceof CallError ? error.message : t("error"));
		return false;
	}
}

/**
 * Live updates. The browser reconnects by itself after a short drop, but gives up when the server answers with an
 * error (a restart) and doesn't notice a line that went dead (a phone that slept), so this does both.
 * `busy` says when a new version of the page has to wait: while it plays, or someone is typing.
 */
export function listen<T>(path: string, onState: (state: T) => void, busy: () => boolean): void {
	let version = "";
	let outdated = false;
	let source: EventSource;
	let heard = 0;
	let retry = 0;
	let timer = 0;
	const open = () => {
		clearTimeout(timer);
		source?.close();
		source = new EventSource(path);
		heard = Date.now();
		source.onmessage = (event) => {
			heard = Date.now();
			retry = 0;
			onState(JSON.parse(event.data as string) as T);
		};
		source.addEventListener("version", (event) => {
			version ||= event.data as string;
			outdated = version !== event.data;
		});
		source.addEventListener("ping", () => {
			heard = Date.now();
		});
		source.onerror = () => {
			if (source.readyState !== EventSource.CLOSED) return;
			clearTimeout(timer);
			timer = window.setTimeout(async () => {
				// Refused rather than unreachable? Then show why.
				const page = await fetch(location.pathname).catch(() => null);
				if (page?.status === 403) location.reload();
				else open();
			}, Math.min(5000, 1000 * 2 ** retry++));
		};
	};
	open();
	const check = () => {
		if (Date.now() - heard > 25_000) open();
	};
	setInterval(() => {
		check();
		if (outdated && !busy() && !document.querySelector("dialog[open]")) location.reload();
	}, 5000);
	document.addEventListener("visibilitychange", () => {
		if (!document.hidden) check();
	});
	window.addEventListener("online", open);
}
