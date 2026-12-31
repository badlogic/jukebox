# Jukebox

A party jukebox. Guests scan a QR code, search Spotify, add songs and vote; the song with the most votes plays next.
The music comes from one browser, on the laptop at the speakers, or from any device of the Spotify account (its app on a
laptop, a speaker). Only the server talks to Spotify's Web
API, so guests need no account.

Live at https://jukebox.mariozechner.at. Without the QR code or an admin link there is nothing to see there.

## Run it

On the server (`./run.sh` alone lists everything):

```bash
./run.sh deploy                 # update the running app; keeps settings, queue, logins and the song
./run.sh deploy-container       # the first time, and when the container itself changes
./run.sh set-client-id <id>     # the Spotify app's client ID, then restarts
./run.sh admin-link             # a link that makes one device an admin: works once, for 24 hours
./run.sh devices                # the admin devices
./run.sh revoke <number|all>    # take one away, or all of them and every unused link
./run.sh logs
```

The settings (`.env`, see `.env.example`) and the database (`data/`) live in the deployed folder,
`~/jukebox.mariozechner.at` or `DEPLOY_DIR`, never in git. It expects Docker with
[caddy-docker-proxy](https://github.com/lucaslorentz/caddy-docker-proxy) on a network named `caddy-network`.

`deploy` swaps the app inside the running container. A new container would make the shared Caddy reload, and with Caddy
2.10 that leaves browsers with an open HTTP/3 connection hanging; that is also why this site turns HTTP/3 off.

**Spotify app** (https://developer.spotify.com/dashboard): Web API and Web Playback SDK, redirect URI
`https://jukebox.mariozechner.at/spotify/callback`. No client secret is needed. The account needs Premium. A login lasts
180 days, then the admin page asks for it again.

The pages are in German and English: the browser's language, or the one chosen with DE / EN.

**At the party:** open the site on the laptop, press "Play on this laptop", leave the tab open. "Add a device" makes a
link, good for 15 minutes, for the next admin device; "Just control from here" uses one without its sound. "New code" under the QR
code locks out everyone who came in with the old one. Other admin devices are remote controls, and can take over the
sound with "Play here instead". Admins search, add and vote like guests, without the limit of three waiting songs. Click the QR code to show it large.

## Work on it

Node 26. There is no build step: Node runs the TypeScript, and the server strips the types for the browser.

```bash
npm ci
npm run dev                     # on localhost with a fake Spotify and no sound; prints the links
npm run check && npm test
CHROMIUM=/path/to/chrome npm run e2e     # a party in a real browser: one player, two guests
CHROMIUM=/path/to/chrome node test/shots.ts shots     # pictures of every page: both languages, phone to big screen
```

- `src/jukebox.ts`: the queue, the votes and what plays. Every song played has its own id, and whatever ends it (the
  player page, the clock, Skip) has to name it, so no song is passed over twice.
- On a device of Spotify's own ("Choose where it plays") nothing reports to us, so the server looks: about ten times a
  song, just before its end, and then trusts the clock. Pausing and seeking in the Spotify app are followed. When a person
  picks another song there, ours waits until an admin presses Play.
- `src/spotify.ts`: login (PKCE), search and starting a song. `src/app.ts`: who may do what, and the live updates.
- `src/store.ts`: SQLite. Cookies and links are stored as hashes. The guest code is the exception, because the admin
  page has to draw it again.
- `src/web/`: the two pages and what they share. The panel takes its colour from the song's cover (`colour.ts`), dark
  enough for the text; `drawing.ts` makes the covers for whatever has none. The typeface is Bricolage Grotesque, under the
  SIL Open Font License (`fonts/LICENSE.txt`). `src/web/text.ts`: every text, in both languages; a missing one doesn't
  compile. `test/fake.ts`: the fake Spotify. It isn't in the image, and the real server has no switch
  for it.

Both links carry their token after the `#`, which browsers don't send, so it can't end up in a server's or proxy's log.
