import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { ADMIN_LINK_TTL, DEVICE_LINK_TTL, Store } from "../src/store.ts";
import { trackId } from "./fake.ts";
import { start, type Running } from "./start.ts";

let app: Running;
let clock = 0;
beforeEach(async () => {
	clock = Date.now();
	app = await start({ now: () => clock });
});
afterEach(() => app.stop());

interface Options {
	cookie?: string;
	body?: unknown;
	origin?: string | null;
}
function ask(path: string, { cookie, body, origin = app.origin }: Options = {}): Promise<Response> {
	const headers: Record<string, string> = {};
	if (cookie) headers.Cookie = cookie;
	if (body !== undefined && origin) headers.Origin = origin;
	return fetch(app.origin + path, { method: body === undefined ? "GET" : "POST", headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
}
const status = async (path: string, options?: Options) => {
	const response = await ask(path, options);
	await response.body?.cancel();
	return response.status;
};
async function enter(path: string, token: string, cookie?: string): Promise<string> {
	const response = await ask(path, { body: { token }, cookie });
	return response.status === 200 ? response.headers.getSetCookie()[0]!.split(";")[0]! : "";
}
const guest = () => enter("/api/join", app.store.guestCode().token);
const admin = () => enter("/api/claim", app.store.newAdminLink());

const GUEST_GETS = ["/", "/app/guest.js", "/app/search.js", "/api/events", "/api/search?q=queen"];
const GUEST_POSTS = ["/api/vote", "/api/add", "/api/name"];
const ADMIN_GETS = ["/admin", "/app/admin.js", "/api/admin/events?tab=t", "/api/admin/qr", "/api/admin/devices", "/api/admin/search?q=queen", "/spotify/callback?code=a&state=b"];
const ADMIN_POSTS = ["login", "token", "pause", "skip", "remove", "new-code", "player", "player/gone", "player/report", "name", "vote", "add", "link", "device"].map((name) => `/api/admin/${name}`);

test("without a cookie there is nothing but the scan page", async () => {
	for (const cookie of [undefined, "__Host-guest=wrong; __Host-admin=wrong"]) {
		for (const path of [...GUEST_GETS, ...ADMIN_GETS, "/app/style.css", "/app/shared.js", "/favicon.ico", "/robots.txt", "/x"]) {
			const response = await ask(path, { cookie });
			assert.ok([401, 403].includes(response.status), `${path}: ${response.status}`);
			if (!path.startsWith("/api/")) assert.match(await response.text(), /Scan the QR code to join/);
		}
		for (const path of [...GUEST_POSTS, ...ADMIN_POSTS]) assert.equal(await status(path, { cookie, body: {} }), 401, path);
	}
});

test("a guest gets the guest page and none of the admin's", async () => {
	const cookie = await guest();
	assert.equal(await status("/", { cookie }), 200);
	for (const path of ADMIN_GETS) assert.ok([401, 403].includes(await status(path, { cookie })), path);
	for (const path of ADMIN_POSTS) assert.equal(await status(path, { cookie, body: {} }), 401, path);
	const swapped = cookie.replace("__Host-guest", "__Host-admin");
	assert.equal(await status("/admin", { cookie: swapped }), 403, "a guest's cookie is no admin cookie");
});

test("an admin link works once, and only by its button", async () => {
	const token = app.store.newAdminLink();
	assert.equal(await status("/admin/claim"), 200, "opening it is harmless");
	assert.equal(await status(`/admin/claim?token=${token}`), 200);
	const cookie = await enter("/api/claim", token);
	assert.equal(await status("/admin", { cookie }), 200);
	assert.equal((await ask("/", { cookie })).headers.get("location"), "/admin");
	assert.equal(await enter("/api/claim", token), "", "used up");
	assert.equal(await enter("/api/claim", app.store.guestCode().token), "", "the guest code is no admin link");
	assert.equal(app.store.admins().length, 1);
});

test("an admin link expires, and a device can be revoked", async () => {
	const token = app.store.newAdminLink();
	clock += ADMIN_LINK_TTL;
	assert.equal(await enter("/api/claim", token), "");
	const cookie = await admin();
	const other = await admin();
	app.store.revokeAdmin(app.store.admins()[0]!.id);
	assert.equal(await status("/admin", { cookie }), 403);
	assert.equal(await status("/admin", { cookie: other }), 200);
	const unused = app.store.newAdminLink();
	app.store.revokeAdmin("all");
	assert.equal(await status("/admin", { cookie: other }), 403);
	assert.equal(await enter("/api/claim", unused), "");
});

test("a new code locks out the old guests until they scan it, with their votes kept", async () => {
	const old = app.store.guestCode().token;
	const cookie = await guest();
	await ask("/api/name", { cookie, body: { name: " Anna\n\u202e " } });
	const boss = await admin();
	assert.equal(await status("/api/admin/new-code", { cookie: boss, body: {} }), 200);
	assert.equal(await status("/", { cookie }), 403);
	assert.equal(await status("/api/vote", { cookie, body: { id: 1, on: true } }), 401);
	assert.equal(await enter("/api/join", old), "");
	assert.equal(await enter("/api/join", app.store.guestCode().token, cookie), cookie);
	assert.equal(app.store.guest(cookie.split("=")[1])!.name, "Anna");
});

test("open pages close when their cookie stops counting", async () => {
	const cookie = await guest();
	const stream = await ask("/api/events", { cookie });
	const reader = stream.body!.getReader();
	await reader.read();
	app.store.rotateGuestCode();
	app.jukebox.changed();
	const end = async () => {
		while (!(await reader.read()).done);
		return "closed";
	};
	assert.equal(await Promise.race([end(), new Promise((resolve) => setTimeout(resolve, 2000))]), "closed");
});

test("changes need our own origin", async () => {
	const cookie = `${await guest()}; ${await admin()}`;
	for (const path of ["/api/vote", "/api/admin/new-code", "/api/admin/token", "/api/join"]) {
		for (const origin of [null, "https://evil.example", "null"]) assert.equal(await status(path, { cookie, body: {}, origin }), 403, path);
	}
});

test("guessing is slowed down per address, but the right guest code always gets in", async () => {
	for (let i = 0; i < 20; i++) assert.equal(await status("/api/claim", { body: { token: `guess${i}` } }), 403);
	assert.equal(await status("/api/claim", { body: { token: app.store.newAdminLink() } }), 429);
	const elsewhere = await fetch(`${app.origin}/api/claim`, { method: "POST", headers: { Origin: app.origin, "X-Forwarded-For": "1.1.1.1, 2.2.2.2" }, body: JSON.stringify({ token: app.store.newAdminLink() }) });
	assert.equal(elsewhere.status, 200);
	for (let i = 0; i < 60; i++) assert.equal(await status("/api/join", { body: { token: `guess${i}` } }), 403);
	assert.equal(await status("/api/join", { body: { token: "guess" } }), 429);
	assert.notEqual(await guest(), "");
});

test("cookies and headers are strict, and only hashes are stored", async () => {
	const response = await ask("/api/join", { body: { token: app.store.guestCode().token } });
	const cookie = response.headers.getSetCookie()[0]!;
	for (const part of ["__Host-guest=", "Path=/", "HttpOnly", "Secure", "SameSite=Lax", "Max-Age="]) assert.ok(cookie.includes(part), part);
	assert.equal(response.headers.get("referrer-policy"), "no-referrer");
	assert.match(response.headers.get("x-robots-tag")!, /noindex/);
	const link = app.store.newAdminLink();
	const boss = await enter("/api/claim", app.store.newAdminLink());
	const dump = JSON.stringify(["guests", "admins", "admin_links"].map((table) => app.store.rows(`SELECT * FROM ${table}`)));
	for (const secret of [cookie.split(";")[0]!.split("=")[1]!, boss.split("=")[1]!, link]) assert.equal(dump.includes(secret), false);
});

test("Spotify login, search cache, 429, refresh and a login that ran out", async () => {
	const cookie = await admin();
	const visitor = await guest();
	const search = (text: string) => ask(`/api/search?q=${encodeURIComponent(text)}`, { cookie: visitor });
	assert.equal((await search("queen")).status, 503, "not set up yet");
	const login = async () => {
		const { url } = (await (await ask("/api/admin/login", { cookie, body: {} })).json()) as { url: string };
		return (await fetch(url, { redirect: "manual" })).headers.get("location")!.slice(app.origin.length);
	};
	const back = await login();
	assert.equal((await ask(back, { cookie: await admin() })).headers.get("location"), "/admin#login-failed", "another device can't finish it");
	assert.equal((await ask(back, { cookie })).headers.get("location"), "/admin");
	assert.equal((await ask(back, { cookie })).headers.get("location"), "/admin#login-failed", "once");

	const hits = ((await (await search("Queen")).json()) as { hits: { id: string }[] }).hits;
	assert.deepEqual(hits.map((hit) => hit.id), [0, 7, 16].map(trackId));
	await search(" queen ");
	assert.equal(app.fake.searches, 1);

	app.fake.failures.push({ path: "/v1/search", status: 429, retryAfter: 600 });
	const limited = await search("toto");
	assert.equal(limited.headers.get("retry-after"), "600");
	assert.match(((await limited.json()) as { message: string }).message, /10 minutes/);
	await search("falco");
	assert.equal(app.fake.searches, 1, "nothing is sent while we have to wait");
	assert.equal((await search("queen")).status, 200, "what is known still works");
	clock += 600_000;
	assert.equal((await search("toto")).status, 200);

	clock += 3_600_000;
	const token = async () => (await ask("/api/admin/token", { cookie, body: {} })).status;
	assert.deepEqual(await Promise.all([token(), token(), token()]), [200, 200, 200]);
	assert.equal(app.fake.refreshes, 1, "one refresh for all");
	clock += 3_600_000;
	app.fake.refreshFails = "server_error";
	assert.equal(await token(), 503);
	assert.equal(app.jukebox.adminState().step, "play", "still logged in");
	app.fake.refreshFails = "invalid_grant";
	assert.equal(await token(), 503);
	assert.equal(app.jukebox.adminState().step, "login");
	app.fake.refreshFails = "";
	await ask(await login(), { cookie });
	assert.equal(app.jukebox.adminState().step, "play");
});

test("a guest can only name an id that Spotify knows", async () => {
	const cookie = await admin();
	const visitor = await guest();
	const { url } = (await (await ask("/api/admin/login", { cookie, body: {} })).json()) as { url: string };
	await fetch(url, { headers: { Cookie: cookie } });
	await ask((await fetch(url, { redirect: "manual" })).headers.get("location")!.slice(app.origin.length), { cookie });
	assert.equal(await status("/api/add", { cookie: visitor, body: { track: trackId(3) } }), 200);
	for (const track of [trackId(99), "../../me", 7, null]) assert.equal(await status("/api/add", { cookie: visitor, body: { track } }), 404);
	assert.equal(await status("/api/add", { cookie: visitor, body: { track: "x".repeat(5000) } }), 413);
	assert.equal(app.jukebox.adminState().queue.length, 1);
});

async function login(cookie: string): Promise<void> {
	const { url } = (await (await ask("/api/admin/login", { cookie, body: {} })).json()) as { url: string };
	await ask((await fetch(url, { redirect: "manual" })).headers.get("location")!.slice(app.origin.length), { cookie });
}

test("an admin searches, adds, and votes once per device", async () => {
	const boss = await admin();
	const phone = await admin();
	const visitor = await guest();
	await login(boss);
	const found = (await (await ask("/api/admin/search?q=queen", { cookie: boss })).json()) as { hits: unknown[] };
	assert.equal(found.hits.length, 3);
	await ask("/api/admin/name", { cookie: boss, body: { name: "Mario" } });
	const add = (cookie: string, index: number, api = "/api/admin") => status(`${api}/add`, { cookie, body: { track: trackId(index) } });
	for (let i = 0; i < 5; i++) assert.equal(await add(boss, i), 200);
	for (let i = 5; i < 9; i++) assert.equal(await add(visitor, i, "/api"), 200);
	const votes = () => app.jukebox.adminState().queue.find((song) => song.trackId === trackId(0))!.votes;
	assert.equal(app.jukebox.adminState().queue[0]!.pickedBy, "Mario");
	await add(boss, 0);
	assert.equal(votes(), 1, "its own song again is no second vote");
	await add(phone, 0);
	assert.equal(votes(), 2);
	const id = app.jukebox.adminState().queue[0]!.id;
	await ask("/api/admin/vote", { cookie: phone, body: { id, on: true } });
	assert.equal(votes(), 2);
	await ask("/api/admin/vote", { cookie: phone, body: { id, on: false } });
	assert.equal(votes(), 1);
});

test("a busy party behind one address never meets the limits; a flood does", async () => {
	const boss = await admin();
	await login(boss);
	const party = await Promise.all(Array.from({ length: 12 }, guest));
	// Two minutes in which everyone adds a song every six seconds, with two searches and a vote for each.
	for (let round = 0; round < 20; round++) {
		for (const cookie of party) {
			assert.equal(await status("/api/add", { cookie, body: { track: trackId(round) } }), 200);
			for (const query of ["queen", "abba"]) assert.equal(await status(`/api/search?q=${query}`, { cookie }), 200);
			assert.notEqual(await status("/api/vote", { cookie, body: { id: 1, on: true } }), 429);
		}
		clock += 6000;
	}
	clock += 60_000;
	let last = 0;
	for (let i = 0; i < 121; i++) last = await status("/api/vote", { cookie: party[0]!, body: { id: 1, on: true } });
	assert.equal(last, 429);
	assert.notEqual(await status("/api/vote", { cookie: party[1]!, body: { id: 1, on: true } }), 429, "only for the one who floods");
});

test("an admin page makes links for more devices: once, 15 minutes, not too many", async () => {
	const boss = await admin();
	const link = async () => {
		const response = await ask("/api/admin/link", { cookie: boss, body: {} });
		return response.status === 200 ? new URL(((await response.json()) as { url: string }).url) : response.status;
	};
	const url = (await link()) as URL;
	assert.equal(url.origin + url.pathname, `${app.origin}/admin/claim`);
	assert.notEqual(await enter("/api/claim", url.hash.slice(1)), "");
	assert.equal(await enter("/api/claim", url.hash.slice(1)), "", "once");
	const late = (await link()) as URL;
	clock += DEVICE_LINK_TTL;
	assert.equal(await enter("/api/claim", late.hash.slice(1)), "", "too late");
	for (let i = 0; i < 10; i++) await link();
	assert.equal(await link(), 429);
});

test("a device that is both admin and guest is one voter, whichever came first", async () => {
	const boss = await admin();
	await login(boss);
	await ask("/api/admin/add", { cookie: boss, body: { track: trackId(0) } });
	const after = await enter("/api/join", app.store.guestCode().token, boss);
	await ask("/api/add", { cookie: `${boss}; ${after}`, body: { track: trackId(0) } });
	const before = await guest();
	await ask("/api/add", { cookie: before, body: { track: trackId(0) } });
	const both = `${await admin()}; ${before}`;
	await ask("/api/admin/add", { cookie: both, body: { track: trackId(0) } });
	assert.equal(app.jukebox.adminState().queue[0]!.votes, 2);
	assert.equal(await status("/admin", { cookie: before }), 403, "and the guest cookie alone still opens nothing");
	assert.equal(await status("/api/admin/add", { cookie: before, body: { track: trackId(1) } }), 401);
});

test("a database from before admins could vote keeps its devices", () => {
	const folder = mkdtempSync(join(tmpdir(), "jukebox-"));
	const file = join(folder, "old.db");
	const old = new Store(file);
	const { cookie } = old.claimAdmin(old.newAdminLink(), "Laptop")!;
	const code = old.guestCode();
	old.db.exec("ALTER TABLE admins DROP COLUMN guest_id");
	old.close();
	const store = new Store(file);
	const device = store.admin(cookie)!;
	assert.equal(device.label, "Laptop");
	assert.deepEqual(store.guestCode(), code);
	assert.equal(store.voter(device, undefined).id, store.voter(device, undefined).id);
	assert.equal(store.guest(`admin ${device.id}`), null);
	store.close();
	rmSync(folder, { recursive: true });
});

test("without a client ID the admin page says so", async () => {
	const bare = await start({ clientId: "" });
	assert.equal(bare.jukebox.adminState().step, "client-id");
	bare.stop();
});
