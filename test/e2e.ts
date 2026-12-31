// npm run e2e: a party in a real browser with the fake Spotify, one player and two guests; pictures go to shots/.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright-core";
import { trackId } from "./fake.ts";
import { start, type Running } from "./start.ts";

const folder = mkdtempSync(join(tmpdir(), "jukebox-"));
const file = join(folder, "test.db");
mkdirSync("shots", { recursive: true });
let app: Running = await start({ file });
const { port, fake } = app;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
const problems: string[] = [];
/** What a browser reports while the server is down or a page is refused is no fault of the page. */
let expected = false;

async function open(width: number, height: number, userAgent?: string, locale = "en-US"): Promise<Page> {
	const context = await browser.newContext({ viewport: { width, height }, userAgent, locale });
	const page = await context.newPage();
	page.on("pageerror", (error) => problems.push(String(error)));
	page.on("console", (message) => {
		if (message.type() === "error" && !expected && !/status of 4\d\d/.test(message.text())) problems.push(message.text());
	});
	return page;
}
const step = (text: string) => console.log(`ok  ${text}`);
const titles = (page: Page, list: string) => page.locator(`${list} .row[data-key] .n`).allTextContents();
async function until(what: string, check: () => Promise<boolean> | boolean, seconds = 10): Promise<void> {
	for (let i = 0; i < seconds * 10; i++) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error(`Waited in vain: ${what}`);
}
const order = (what: string, wanted: string[], pages: [Page, string][]) =>
	until(`${what}: ${wanted}`, async () => (await Promise.all(pages.map(([page, list]) => titles(page, list)))).every((seen) => JSON.stringify(seen) === JSON.stringify(wanted)));
const toast = (page: Page, text: string) => until(`toast "${text}"`, async () => (await page.locator("#toast.on").textContent({ timeout: 500 }).catch(() => ""))?.includes(text) ?? false);
async function add(page: Page, text: string, index: number): Promise<void> {
	await page.fill("#q", text);
	await page.click(`[data-add="${trackId(index)}"]`);
}
const done = (page: Page) => page.click("#cancel");

try {
	// The player: claim, log in, play here.
	const admin = await open(1280, 800);
	await admin.goto(`${app.origin}/admin`);
	assert.match((await admin.textContent("body"))!, /Scan the QR code to join/);
	await admin.goto(`${app.origin}/admin/claim#${app.store.newAdminLink()}`);
	assert.equal(new URL(admin.url()).hash, "", "the token leaves the address bar");
	await admin.screenshot({ path: "shots/claim.png" });
	await admin.click("text=Use this device");
	await admin.waitForSelector("text=Log in with Spotify");
	await admin.screenshot({ path: "shots/admin-login.png" });
	await admin.click("#go");
	await admin.waitForSelector("text=Play the music here?");
	await admin.screenshot({ path: "shots/admin-play.png" });
	await admin.click("#go");
	await admin.waitForSelector("text=Nothing playing yet");
	await admin.waitForSelector("#qr svg");
	await admin.screenshot({ path: "shots/admin-empty.png" });
	step("admin link, Spotify login and player setup");

	// Two guests.
	const stranger = await open(390, 844);
	await stranger.goto(app.origin);
	assert.match((await stranger.textContent("body"))!, /Scan the QR code to join/);
	await stranger.screenshot({ path: "shots/refused.png" });
	const link = `${app.origin}/join#${app.store.guestCode().token}`;
	const anna = await open(390, 844);
	const tom = await open(390, 844);
	for (const page of [anna, tom]) {
		await page.goto(link);
		await page.waitForURL(`${app.origin}/`);
		await page.waitForSelector("text=Nothing queued. Search for a song to start.");
	}
	await anna.screenshot({ path: "shots/guest-empty.png" });
	step("guests join with the link; a stranger only sees the scan page");

	await anna.fill("#q", "queen");
	await anna.waitForSelector(`[data-add="${trackId(7)}"]`);
	await anna.screenshot({ path: "shots/guest-results.png" });
	assert.equal(fake.searches, 1);
	await anna.click(`[data-add="${trackId(0)}"]`);
	await anna.waitForSelector("text=What's your first name?");
	await anna.screenshot({ path: "shots/guest-name.png" });
	await anna.fill("#name", "Anna <b>");
	await anna.click("text=Save");
	await toast(anna, "Dancing Queen is in the queue");
	await admin.waitForSelector("text=Picked by Anna <b>");
	await until("the first song starts", () => fake.plays.length === 1);
	await anna.waitForSelector("text=Playing now: ABBA");
	step("the first song asks for a name and starts by itself");

	await add(anna, "queen", 7);
	await add(anna, "toto", 14);
	await add(tom, "falco", 5);
	await tom.click("#ask-skip");
	await toast(tom, "Rock Me Amadeus is in the queue");
	await done(anna);
	await done(tom);
	const everywhere: [Page, string][] = [[admin, "#tvq"], [anna, "#pq"], [tom, "#pq"]];
	await order("in the order added", ["Don't Stop Me Now", "Africa", "Rock Me Amadeus"], everywhere);
	assert.equal(await anna.locator("#ask[open]").count(), 0, "asked once");
	await anna.click('[aria-label^="Vote for Rock Me Amadeus"]');
	await order("the vote moves it up", ["Rock Me Amadeus", "Don't Stop Me Now", "Africa"], everywhere);
	await anna.click('[aria-label^="Vote for Rock Me Amadeus"]');
	await order("taking it back moves it down", ["Don't Stop Me Now", "Africa", "Rock Me Amadeus"], everywhere);
	await add(tom, "africa", 14);
	await toast(tom, "counts as your vote");
	await done(tom);
	await order("adding again is a vote", ["Africa", "Don't Stop Me Now", "Rock Me Amadeus"], everywhere);
	assert.doesNotMatch((await admin.locator("#tvq .row").nth(2).textContent())!, /picked/, "no name, no \"picked by\"");
	step("adding, voting and reordering show up live on all three pages");

	await add(anna, "avicii", 18);
	await toast(anna, "is in the queue");
	await add(anna, "modjo", 17);
	await toast(anna, "is in the queue");
	await anna.fill("#q", "abba");
	await anna.waitForSelector("button:disabled:has-text('Playing')");
	await done(anna);
	await admin.click('[aria-label="Remove Levels"]');
	await admin.click('[aria-label="Remove Lady (Hear Me Tonight)"]');
	await order("removed", ["Africa", "Don't Stop Me Now", "Rock Me Amadeus"], everywhere);
	step("more than three songs per guest, and the admin removes some");

	await admin.click("#pause");
	await until("the player pauses", () => fake.playing!.paused);
	await anna.waitForSelector("text=Paused: ABBA");
	await admin.click("#pause");
	await until("the player goes on", () => !fake.playing!.paused);
	await anna.waitForSelector("text=Playing now: ABBA");
	assert.equal(fake.plays.length, 1);
	step("pause and play");

	await admin.dblclick("#skip");
	await order("skipped once", ["Don't Stop Me Now", "Rock Me Amadeus"], everywhere);
	await until("Africa plays", () => fake.playing?.index === 14);
	assert.deepEqual(fake.plays.map((play) => play.index), [0, 14]);
	step("a double click skips one song");

	fake.jump(1500);
	await order("the end starts the next", ["Rock Me Amadeus"], everywhere);
	await admin.waitForTimeout(6000);
	assert.deepEqual(fake.plays.map((play) => play.index), [0, 14, 7]);
	await admin.waitForSelector("text=Don't Stop Me Now");
	step("a song's end starts the top song, once");

	// A reload of the player page.
	fake.jump(100_000);
	await admin.waitForTimeout(4500);
	await admin.reload();
	await admin.waitForSelector("text=Play the music here?");
	await admin.click("#go:not(:disabled)");
	await until("it goes on", () => fake.plays.length === 4);
	const resumed = fake.plays[3]!;
	assert.equal(resumed.index, 7);
	assert.ok(resumed.positionMs > 109_000 && resumed.positionMs < 125_000, `where it was: ${resumed.positionMs}`);
	step("after a reload the song goes on where it was");

	// A second admin device: a remote control that can take over.
	const other = await open(390, 844);
	await other.goto(`${app.origin}/admin/claim#${app.store.newAdminLink()}`);
	await other.click("text=Use this device");
	await other.waitForSelector("#here:not([hidden]):not(:disabled)");
	assert.equal(await admin.locator("#here:not([hidden])").count(), 0);
	await other.screenshot({ path: "shots/admin-phone.png", fullPage: true });
	await add(other, "stevie", 8);
	await other.click("#ask-skip");
	await toast(other, "Superstition is in the queue");
	await done(other);
	await order("added on the admin's phone", ["Rock Me Amadeus", "Superstition"], [...everywhere, [other, "#tvq"]]);
	await other.click('[aria-label="Remove Superstition"]');
	await order("and removed", ["Rock Me Amadeus"], everywhere);
	await other.click("#here");
	await until("it plays there", () => fake.plays.length === 5);
	assert.notEqual(fake.plays[4]!.device, fake.plays[3]!.device);
	await admin.waitForSelector("#here:not([hidden]):not(:disabled)");
	await admin.click("#here");
	await until("and back here", () => fake.plays.length === 6 && fake.playing !== null);
	await admin.waitForSelector("#here", { state: "hidden" });
	await other.context().close();
	step("one player at a time, handed over by a click");

	// Search and votes on the player page itself.
	await admin.fill("#q", "falco");
	await admin.click(`[data-add="${trackId(5)}"]`);
	await toast(admin, "counts as your vote");
	await admin.waitForSelector("button:disabled:has-text('Voted')");
	await admin.fill("#q", "queen");
	await admin.waitForSelector("button:disabled:has-text('Playing')");
	await admin.waitForSelector(`[data-add="${trackId(0)}"]:has-text("Add")`); // It played before and may again.
	assert.equal(await admin.textContent("#head"), "Results");
	await admin.screenshot({ path: "shots/admin-search.png" });
	await admin.fill("#q", "michael");
	await admin.click(`[data-add="${trackId(6)}"]`);
	await admin.waitForSelector("text=What's your first name?");
	await admin.screenshot({ path: "shots/admin-name.png" });
	await admin.fill("#name", "Mario");
	await admin.click("text=Save");
	await toast(admin, "Billie Jean is in the queue");
	await add(admin, "opus", 12);
	await toast(admin, "Live Is Life is in the queue");
	await done(admin);
	assert.equal(await admin.locator("#ask[open]").count(), 0, "asked once");
	await admin.waitForSelector("text=Michael Jackson, picked by Mario");
	await admin.click('[aria-label^="Vote for Rock Me Amadeus"][aria-pressed="true"]');
	await until("the vote is taken back", async () => (await tom.locator(".vote").first().textContent())!.endsWith("1"));
	for (const title of ["Billie Jean", "Live Is Life"]) await admin.click(`[aria-label="Remove ${title}"]`);
	await order("back to one song", ["Rock Me Amadeus"], everywhere);
	assert.equal(fake.plays.length, 6, "none of it touched the music");
	step("the admin searches, adds and votes, on the laptop and on a phone");

	// The server restarts while everybody looks at it.
	await tom.click('[aria-label^="Vote for Rock Me Amadeus"]');
	await until("Tom's vote is gone", async () => (await tom.locator(".vote").textContent())!.endsWith("0"));
	expected = true;
	app.stop();
	await new Promise((resolve) => setTimeout(resolve, 2500));
	app = await start({ file, port, fake });
	await admin.waitForTimeout(8000);
	expected = false;
	assert.equal(app.jukebox.adminState().step, "party", "still the player");
	await order("the queue survives", ["Rock Me Amadeus"], everywhere);
	await anna.click('[aria-label^="Vote for Rock Me Amadeus"]');
	await until("and is live again", async () => (await tom.locator(".vote").textContent())!.endsWith("1"));
	assert.equal(fake.plays.length, 6, "the music never stopped");
	fake.jump(1000);
	await until("the next song", () => fake.playing?.index === 5);
	step("a server restart keeps queue, votes, login and music");

	fake.jump(1000);
	await anna.waitForSelector("text=Nothing playing yet");
	await add(tom, "opus", 12);
	await until("it starts again", () => fake.playing?.index === 12);
	await admin.click("#skip");
	await toast(admin, "The queue is empty");
	step("the empty queue stops the music, a new song starts it");

	await admin.click("#qr");
	await admin.waitForSelector("#big[open]");
	await admin.click("#big");
	expected = true;
	await admin.click("#code");
	await admin.click("#code");
	await anna.waitForSelector("text=Scan the QR code to join");
	await tom.waitForSelector("text=Scan the QR code to join");
	await anna.goto(link);
	await anna.waitForSelector("text=This code no longer works");
	await anna.goto(`${app.origin}/join?again#${app.store.guestCode().token}`);
	await anna.waitForSelector("text=Playing now: Opus");
	step("a new code locks the guests out until they scan it");

	// Set up on the phone, handed over to the laptop.
	const second = await start();
	try {
		const phone = await open(411, 780, "Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36");
		const laptop = await open(1280, 800);
		const { fake: music, jukebox } = second;
		await phone.goto(`${second.origin}/admin/claim#${second.store.newAdminLink()}`);
		await phone.click("text=Use this device");
		await phone.click("#go:has-text('Log in with Spotify')");
		await phone.waitForSelector("#go:has-text('Play on this phone')");
		assert.doesNotMatch((await phone.textContent(".setup"))!, /laptop/);
		await phone.screenshot({ path: "shots/phone-play.png" });
		await phone.click("text=Just control from here");
		await phone.waitForSelector("text=No device is playing yet.");
		await phone.reload();
		await phone.waitForSelector("text=No device is playing yet.");
		await phone.screenshot({ path: "shots/phone-control.png" });
		step("a phone can be a remote control before anything plays, and stays one");

		await phone.click(".silent [data-here]:not(:disabled)");
		await phone.waitForSelector(".silent", { state: "hidden" });
		for (const index of [0, 1, 2]) {
			await add(phone, ["dancing", "september", "brightside"][index]!, index);
			if (index === 0) await phone.click("#ask-skip");
			await toast(phone, ["Dancing Queen", "September", "Mr. Brightside"][index]!);
		}
		await done(phone);
		await until("the phone plays", () => music.plays.length === 1);
		music.jump(131_000); // 100 seconds in
		await phone.waitForTimeout(4500);

		await phone.evaluate(() => (globalThis as any).scrollTo(0, 9999));
		await phone.click("#device");
		await phone.waitForSelector("#add-device[open]");
		const link = await phone.inputValue("#link");
		await phone.screenshot({ path: "shots/phone-add-device.png" });
		await phone.click("#link-close");
		await until("the link leaves the page", async () => (await phone.inputValue("#link")) === "");
		await laptop.goto(link);
		await laptop.click("text=Use this device");
		await laptop.click("#here:not(:disabled):has-text('Play here instead')");
		await until("the laptop plays", () => music.plays.length === 2);
		await phone.waitForSelector("#here:not([hidden]):has-text('Play here instead')");
		await laptop.waitForTimeout(5000);
		assert.equal(music.plays.length, 2);
		assert.equal(music.plays[1]!.index, 0, "the same song");
		assert.ok(music.plays[1]!.positionMs > 102_000 && music.plays[1]!.positionMs < 115_000, `about where it was: ${music.plays[1]!.positionMs}`);
		assert.deepEqual([...music.devices], [music.plays[1]!.device], "only the laptop is connected");
		assert.equal(music.playing!.device, music.plays[1]!.device);
		await order("queue intact", ["September", "Mr. Brightside"], [[phone, "#tvq"], [laptop, "#tvq"]]);
		await phone.click("#pause");
		await until("the phone pauses it", () => music.playing!.paused);
		await phone.click("#pause");
		await until("and plays it", () => !music.playing!.paused);
		await phone.click("#skip");
		await until("and skips", () => music.playing!.index === 1);
		assert.equal(music.playing!.device, music.plays[1]!.device, "on the laptop");
		step("the music moves from phone to laptop mid-song, and the phone still controls it");

		await laptop.reload();
		await laptop.waitForSelector("#go:has-text('Play on this laptop')");
		await phone.waitForSelector("text=No device is playing right now.");
		assert.equal(await phone.locator(".tv.setting").count(), 0);
		await laptop.click("#go:not(:disabled)");
		await until("on again", () => music.playing?.index === 1 && music.devices.size === 1);
		assert.equal(jukebox.adminState().queue.length, 1);
		step("a laptop reload doesn't put the phone back into setup");

		// Spotify's own app on the laptop instead of our page.
		await laptop.close();
		await phone.waitForSelector("text=No device is playing right now.");
		await phone.click(".silent [data-here]:not(:disabled)");
		await until("the phone's page plays", () => music.devices.size === 1 && music.playing?.index === 1);
		await phone.waitForTimeout(4500);
		await phone.evaluate(() => (globalThis as any).scrollTo(0, 9999));
		await phone.click(".more [data-where]");
		await phone.waitForSelector("text=Open Spotify on the device you want");
		assert.equal(await phone.locator("#device-list .row").count(), 1, "only the phone itself, and that once");
		await phone.screenshot({ path: "shots/devices-none.png" });
		const spotifyApp = music.addDevice("Mario's Laptop");
		music.addDevice("TV in the living room", "TV", true);
		await phone.click("#devices-refresh");
		await phone.waitForSelector("#device-list button:disabled:has-text('TV in the living room')");
		await phone.screenshot({ path: "shots/devices.png" });
		const starts = music.plays.length;
		const place = music.playing!.positionMs + Date.now() - music.playing!.at;
		await phone.click("text=Mario's Laptop");
		await phone.waitForSelector("text=Playing on Mario's Laptop.");
		await until("the app plays", () => music.playing?.device === spotifyApp);
		assert.equal(music.plays.length, starts + 1);
		assert.ok(Math.abs(music.plays.at(-1)!.positionMs - place) < 4000, "about where it was");
		await until("the phone's own player is gone", () => music.devices.size === 0);
		await phone.click("#pause");
		await until("paused from the phone", () => music.playing!.paused);
		await phone.click("#pause");
		await until("and on again", () => !music.playing!.paused);
		await add(phone, "falco", 5);
		await done(phone);
		await phone.waitForTimeout(2500);
		// Nobody has to have our page open for the next song.
		await phone.goto("about:blank");
		music.person({ positionMs: 222_000 - 40_000 });
		await until("a look notices the jump", async () => jukebox.adminState().now!.positionMs > 180_000, 35);
		await until("the next song", () => music.playing?.index === 2, 45);
		assert.equal(music.playing!.device, spotifyApp);
		await phone.goto(`${second.origin}/admin`);
		await phone.waitForSelector("text=Playing on Mario's Laptop.");
		step("Spotify's app on the laptop plays, controlled from the phone, with no page of ours open");

		await phone.evaluate(() => (globalThis as any).scrollTo(0, 9999));
		await phone.click(".more [data-where]");
		await phone.click("#device-list button[data-device='']:not(:disabled)");
		await until("back on the phone", () => music.devices.size === 1 && music.playing?.device === [...music.devices][0]);
		assert.equal(music.playing!.index, 2);
		await phone.waitForFunction(() => (globalThis as any).document.getElementById("where")!.textContent === "");
		step("and back to the phone's page");

		await phone.evaluate(() => (globalThis as any).scrollTo(0, 9999));
		await phone.click("[data-lang=de] >> visible=true");
		await phone.waitForSelector("text=Als Nächstes");
		await phone.waitForSelector("text=Überspringen");
		assert.equal(await phone.title(), "Party-Jukebox, Player");
		await phone.fill("#q", "rock me");
		await phone.waitForSelector("button:disabled:has-text('Abgestimmt')");
		assert.equal(music.devices.size, 1, "changing the language doesn't touch the music");
		await done(phone);
		await phone.screenshot({ path: "shots/admin-de.png", fullPage: true });
		// A long queue: nobody loses their place when others vote, and a phone still gets to the QR code.
		const many = second.store.guest(second.store.join(second.store.guestCode().token, undefined)!.cookie)!;
		const template = (await second.spotify.track(trackId(9)))!;
		for (let i = 0; i < 35; i++) jukebox.add(many, { ...template, id: `long${i}`, title: `Song ${i}` });
		const desk = await open(1440, 900);
		await desk.goto(`${second.origin}/admin/claim#${second.store.newAdminLink()}`);
		await desk.click("text=Use this device");
		const reader = await open(411, 780);
		await reader.goto(`${second.origin}/join#${second.store.guestCode().token}`);
		const lists: [Page, string][] = [[desk, "#tvq"], [reader, ".scroll"]];
		for (const [page, list] of lists) {
			await page.waitForSelector("text=Song 34");
			await page.locator(list).evaluate((element: any) => (element.scrollTop = 900));
		}
		const last = second.store.row("SELECT max(id) AS id FROM queue")!;
		for (let i = 0; i < 3; i++) jukebox.vote(second.store.guest(second.store.join(second.store.guestCode().token, undefined)!.cookie)!, Number(last.id), true);
		await until("the last song is first", async () => (await titles(desk, "#tvq"))[0] === "Song 34" && (await titles(reader, "#pq"))[0] === "Song 34");
		for (const [page, list] of lists) assert.equal(await page.locator(list).evaluate((element: any) => element.scrollTop), 900, `${list} stays where it was`);
		await desk.screenshot({ path: "shots/long-desk.png" });
		await reader.screenshot({ path: "shots/long-guest.png" });
		assert.equal(await phone.locator("#tvq [data-key]").count(), 8);
		await phone.click("text=/Alle 3\\d Songs zeigen/");
		assert.ok((await phone.locator("#tvq [data-key]").count()) >= 35);
		await phone.click("text=Weniger zeigen");
		assert.equal(await phone.locator("#tvq [data-key]").count(), 8);
		await phone.locator(".fold").evaluate((element: any) => element.scrollIntoView({ block: "center" }));
		await phone.screenshot({ path: "shots/long-phone.png" });
		for (const { id } of second.store.rows("SELECT id FROM queue WHERE track_id LIKE 'long%'")) jukebox.remove(Number(id));
		step("35 songs: scrolling keeps its place, and a phone admin sees eight and opens the rest");

		const german = await open(360, 640, undefined, "de-AT");
		await german.goto(second.origin);
		await german.waitForSelector("text=mach mit");
		await german.goto(`${second.origin}/join#${second.store.guestCode().token}`);
		await german.waitForSelector("text=Meiste Stimmen zuerst");
		await german.fill("#q", "queen");
		await german.waitForSelector(`[data-add="${trackId(7)}"]:has-text("Wünschen")`);
		await german.screenshot({ path: "shots/guest-de-search.png" });
		await german.click(`[data-add="${trackId(7)}"]`);
		await german.waitForSelector("text=Wie heißt du?");
		await german.screenshot({ path: "shots/guest-de-name.png" });
		await german.click("#ask-skip");
		await toast(german, "Don't Stop Me Now ist in der Warteschlange");
		await german.click("[data-lang=en]");
		await german.reload();
		assert.equal(await german.locator("html").getAttribute("lang"), "en", "remembered");
		step("German from the browser or by the switch, live and remembered");
	} finally {
		second.stop();
	}

	assert.deepEqual(problems, []);
	step("no script or content policy errors in any page");
} finally {
	if (problems.length) console.log(problems);
	await browser.close();
	app.stop();
	rmSync(folder, { recursive: true });
}
