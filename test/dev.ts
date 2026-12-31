// npm run dev: try the jukebox on localhost, with the fake Spotify and no login anywhere.
import { start } from "./start.ts";

const app = await start({ port: Number(process.env.PORT ?? 4870), log: console.log });
console.log(`FAKE Spotify, no sound. Player: ${app.origin}/admin/claim#${app.store.newAdminLink()}`);
console.log(`Guests: ${app.origin}/join#${app.store.guestCode().token}`);
