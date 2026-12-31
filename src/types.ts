// What the server sends and the pages read. Used by both, so it holds types only.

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

export interface AdminState {
	step: "client-id" | "login" | "play" | "party";
	now: (NowView & { pickedBy: string | null; command: number; wantPaused: boolean }) | null;
	queue: AdminQueueItem[];
	/** Always empty, like the guests' one. */
	played: string[];
	asked: boolean;
	/** The tab that is the player, or null. */
	player: string | null;
	/** Changes when the guest code changes. */
	code: number;
	problem: string | null;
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

export interface SearchHit {
	id: string;
	title: string;
	artist: string;
	art: string;
}
