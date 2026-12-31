// What the server sends and the pages read. Used by both, so it holds types only.

import type { Key } from "./web/text.ts";

export interface Track {
	id: string;
	uri: string;
	title: string;
	artist: string;
	/** Cover for lists. */
	art: string;
	/** Cover for the big now-playing view. */
	artBig: string;
	durationMs: number;
}

export interface NowView {
	playId: string;
	trackId: string;
	title: string;
	artist: string;
	art: string;
	artBig: string;
	durationMs: number;
	positionMs: number;
	paused: boolean;
}

export interface GuestQueueItem {
	id: number;
	trackId: string;
	title: string;
	artist: string;
	art: string;
	votes: number;
	mine: boolean;
	yours: boolean;
}

export interface GuestState {
	now: NowView | null;
	queue: GuestQueueItem[];
	/** Always empty: only pages from before the two-hour rule went away still read it. */
	played: string[];
	/** Whether this guest was already asked for a name. */
	asked: boolean;
}

export interface AdminQueueItem {
	id: number;
	trackId: string;
	title: string;
	artist: string;
	art: string;
	votes: number;
	mine: boolean;
	pickedBy: string | null;
}

/** Why nothing plays: the name of a text. */
export type Problem = Extract<Key, `problem.${string}`>;

export interface AdminState {
	step: "client-id" | "login" | "play" | "party";
	now: (NowView & { pickedBy: string | null; command: number; wantPaused: boolean }) | null;
	queue: AdminQueueItem[];
	/** Always empty, like the guests' one. */
	played: string[];
	asked: boolean;
	/** The tab that is the player, "connect" for a device of Spotify's own, or null. */
	player: string | null;
	/** The name of the Spotify device that plays, when it isn't one of our pages. */
	playsOn: string | null;
	/** In percent. */
	volume: number;
	/** Changes when the guest code changes. */
	code: number;
	problem: Problem | null;
}

export interface PlayerReport {
	tab: string;
	playId: string;
	/** Current track's id and, when Spotify swapped it for another release, the original's; empty: no playback here. */
	ids: string[];
	paused: boolean;
	positionMs: number;
	durationMs: number;
	/** The SDK lists our track as already played. */
	past: boolean;
}

/** A device of the Spotify account. */
export interface Device {
	id: string;
	name: string;
	kind: "computer" | "phone" | "tablet" | "speaker" | "tv" | "other";
	/** False: Spotify takes no commands for it. */
	usable: boolean;
	/** In percent; null: unknown, or it can't be changed from here. */
	volume: number | null;
}

export interface DeviceRow extends Device {
	chosen: boolean;
}

export interface SearchHit {
	id: string;
	title: string;
	artist: string;
	art: string;
}
