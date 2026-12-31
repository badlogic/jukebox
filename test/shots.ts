// node test/shots.ts <folder> [only] [en,de]: pictures of every page, in both languages and many sizes, with the fake Spotify.
import { mkdirSync } from "node:fs";
import { chromium, type Page } from "playwright-core";
import { trackId } from "./fake.ts";
import { start } from "./start.ts";

const [folder = "shots", only = "", languages = "en,de"] = process.argv.slice(2);
mkdirSync(folder, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
const SIZES = [["phone", 411, 780], ["small", 360, 640], ["laptop", 1440, 900], ["tv", 1920, 1080]] as const;
const ANDROID = "Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36";
const NAMES = ["Anna", "Tom", "Lukas", "Mia", "Jo", "Sophie", null];
const LONG = { title: "Bohemian Rhapsody / Radio Ga Ga (Live at Wembley Stadium, 1986, Remastered 2011)", artist: "Queen, The Royal Philharmonic Orchestra, Freddie Mercury" };

for (const language of languages.split(",")) {
	const app = await start();
	const { store, jukebox, spotify, fake } = app;
	const page = async (width: number, height: number, name: string): Promise<Page> => {
		const context = await browser.newContext({ viewport: { width, height }, locale: language === "de" ? "de-AT" : "en-GB", userAgent: width < 700 ? ANDROID : undefined, deviceScaleFactor: 1 });
		const opened = await context.newPage();
		opened.on("pageerror", (error) => console.log(name, String(error)));
		return opened;
	};
	const shot = async (from: Page, name: string, fullPage = false) => {
		if (only && !name.includes(only)) return;
		await from.waitForTimeout(1100); // Colours and rows have settled by then.
		await from.screenshot({ path: `${folder}/${name}-${language}.png`, fullPage });
	};
	const someone = (name: string | null) => {
		const { cookie } = store.join(store.guestCode().token, undefined)!;
		const guest = store.guest(cookie)!;
		store.nameGuest(guest.id, name);
		return guest;
	};
	const add = async (index: number, votes: number, long = false) => {
		const track = (await spotify.track(trackId(index)))!;
		jukebox.add({ ...someone(NAMES[index % NAMES.length]!), admin: true }, long ? { ...track, ...LONG } : track);
		const row = store.row("SELECT id FROM queue WHERE track_id = ?", track.id);
		for (let vote = 1; row && vote < votes; vote++) jukebox.vote(someone(null), Number(row.id), true);
	};

	const admins: [string, Page][] = [];
	const guests: [string, Page][] = [];
	for (const [name, width, height] of SIZES) {
		const stranger = await page(width, height, name);
		await stranger.goto(app.origin);
		await shot(stranger, `refused-${name}`);
		await stranger.goto(`${app.origin}/admin/claim#x`);
		await shot(stranger, `claim-${name}`);
		await stranger.context().close();
		const admin = await page(width, height, name);
		await admin.goto(`${app.origin}/admin/claim#${store.newAdminLink()}`);
		await admin.click("button");
		await admin.waitForSelector("#go:not(:disabled)");
		if (admins.length === 0) {
			await shot(admin, `setup-login-${name}`);
			await admin.click("#go");
			await admin.waitForURL("**/admin");
			await admin.waitForSelector("#go:not(:disabled)");
			await admin.waitForTimeout(500);
		}
		await shot(admin, `setup-play-${name}`);
		await admin.click("#control");
		admins.push([name, admin]);
		const guest = await page(width, height, name);
		await guest.goto(`${app.origin}/join#${store.guestCode().token}`);
		await guest.waitForSelector("#pq li");
		guests.push([name, guest]);
	}
	const player = await page(800, 600, "player");
	await player.goto(`${app.origin}/admin/claim#${store.newAdminLink()}`);
	await player.click("button");
	await player.click("#go:not(:disabled)");
	const all = async (name: string, full = false) => {
		for (const [size, admin] of admins) await shot(admin, `admin-${name}-${size}`, full && size !== "laptop" && size !== "tv");
		for (const [size, guest] of guests) await shot(guest, `guest-${name}-${size}`);
	};
	await player.waitForTimeout(1500);
	await all("0-songs-silent");
	await add(0, 1);
	await player.waitForTimeout(1200);
	fake.jump(120_000);
	await player.waitForTimeout(4500);
	await all("0-songs");
	await add(1, 4);
	await all("1-song", true);
	await add(2, 7);
	await add(3, 3);
	await all("3-songs", true);
	await add(4, 6, true);
	for (const index of [5, 6, 7, 8, 9, 10, 11, 12]) await add(index, 13 - index);
	const mine = await guests[0]![1].context().cookies();
	const me = store.guest(mine.find((cookie) => cookie.name === "__Host-guest")!.value)!;
	for (const row of store.rows("SELECT id FROM queue LIMIT 2")) jukebox.vote(me, Number(row.id), true);
	await all("12-songs", true);
	const long = store.row("SELECT id FROM queue WHERE track_id = ?", trackId(4))!;
	for (let vote = 0; vote < 9; vote++) jukebox.vote(someone(null), Number(long.id), true);
	jukebox.skip(jukebox.adminState().now!.playId);
	await player.waitForTimeout(1500);
	await all("long-title");
	for (const [size, someone] of [...admins.map(([size, admin]) => [`admin-search-${size}`, admin] as const), ...guests.map(([size, guest]) => [`guest-search-${size}`, guest] as const)]) {
		await someone.fill("#q", "queen");
		await someone.waitForSelector(".add");
		await shot(someone, size);
		if (size.startsWith("guest")) {
			// Only asked before a new song, and the guest before may have added this one.
			await someone.evaluate(() => (globalThis as any).document.getElementById("ask").showModal());
			await shot(someone, size.replace("search", "name"));
			await someone.evaluate(() => (globalThis as any).document.getElementById("ask").close());
			await someone.locator("[data-add]").last().click();
			await someone.waitForTimeout(300);
			if (await someone.locator("#ask[open]").count()) await someone.click("#ask-skip");
			await someone.waitForTimeout(200);
			if (!only || size.includes(only)) await someone.screenshot({ path: `${folder}/${size.replace("search", "toast")}-${language}.png` });
		}
		await someone.click("#cancel");
	}
	fake.addDevice("Living room laptop");
	fake.addDevice("Kitchen", "Speaker");
	fake.addDevice("Old TV", "TV", true);
	for (const [size, admin] of admins) {
		await admin.evaluate(() => (globalThis as any).scrollTo(0, 9999));
		await admin.locator("[data-where] >> visible=true").first().click();
		await admin.waitForSelector("#device-list li:nth-child(4)");
		await shot(admin, `admin-devices-${size}`);
		await admin.click("#devices-close");
		await admin.click("#device");
		await admin.waitForSelector("#add-device[open]");
		await admin.evaluate(() => ((globalThis as any).document.getElementById("link").value = "https://jukebox.mariozechner.at/admin/claim#"));
		await shot(admin, `admin-add-device-${size}`);
		await admin.click("#link-close");
	}
	app.stop();
}
await browser.close();
