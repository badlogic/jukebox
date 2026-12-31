// The server for real. It knows nothing of the fake Spotify, which lives in test/ and isn't in the image.
import { createApp } from "./app.ts";
import { Spotify } from "./spotify.ts";
import { Store } from "./store.ts";

const origin = process.env.ORIGIN ?? "https://jukebox.mariozechner.at";
const clientId = (process.env.SPOTIFY_CLIENT_ID ?? "").trim();
if (clientId && !/^[0-9a-f]{32}$/i.test(clientId)) throw new Error("SPOTIFY_CLIENT_ID should be 32 letters and digits (0-9, a-f)");

const log = (text: string) => console.log(`${new Date().toISOString()} ${text}`);
const store = new Store(process.env.DB ?? "/data/jukebox.db");
const spotify = new Spotify({ clientId, redirectUri: `${origin}/spotify/callback`, store });
const app = createApp({ origin, store, spotify, log });
app.server.listen(Number(process.env.PORT ?? 3000), () => log(`jukebox for ${origin}, Spotify client ID ${clientId ? "set" : "missing"}`));

for (const signal of ["SIGTERM", "SIGINT"] as const) {
	process.on(signal, () => {
		app.close();
		store.close();
		process.exit(0);
	});
}
