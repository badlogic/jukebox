import type { AddressInfo } from "node:net";
import { createApp, type App } from "../src/app.ts";
import { Spotify } from "../src/spotify.ts";
import { Store } from "../src/store.ts";
import { FakeSpotify } from "./fake.ts";

export interface Running extends App {
	origin: string;
	port: number;
	store: Store;
	spotify: Spotify;
	fake: FakeSpotify;
	stop: () => void;
}

/** The whole server on localhost with the fake Spotify. */
export async function start(options: { origin?: string; file?: string; port?: number; fake?: FakeSpotify; clientId?: string; now?: () => number; log?: (text: string) => void } = {}): Promise<Running> {
	const fake = options.fake ?? new FakeSpotify();
	const store = new Store(options.file ?? ":memory:", options.now);
	// The address has to be known before the server is made, so take a free port first.
	const port = options.port ?? (await new Promise<number>((resolve) => {
		import("node:net").then(({ createServer }) => {
			const probe = createServer().listen(0, "127.0.0.1", () => {
				const { port: free } = probe.address() as AddressInfo;
				probe.close(() => resolve(free));
			});
		});
	}));
	const direct = `http://localhost:${port}`;
	const origin = options.origin ?? direct;
	const spotify = new Spotify({ clientId: options.clientId ?? "0".repeat(32), redirectUri: `${origin}/spotify/callback`, store, now: options.now, apiUrl: `${direct}/fake/v1`, accountsUrl: `${direct}/fake` });
	const app = createApp({ origin, store, spotify, retryDelay: 20, log: options.log, fake });
	await new Promise<void>((resolve) => app.server.listen(port, "127.0.0.1", resolve));
	return {
		...app, origin, port, store, spotify, fake,
		stop: () => {
			app.close();
			store.close();
		},
	};
}
