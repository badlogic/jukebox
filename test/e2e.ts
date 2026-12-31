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

async function open(width: number, height: number): Promise<Page> {
	const context = await browser.newContext({ viewport: { width, height } });
	const page = await context.newPage();
	page.on("pageerror", (error) => problems.push(String(error)));
	page.on("console", (message) => {
		if (message.type() === "error" && !expected && !/status of 4\d\d/.test(message.text())) problems.push(message.text());
	});
	return page;
}
const step = (text: string) => console.log(`ok  ${text}`);
const titles = (page: Page, list: string) => page.locator(`${list} .row .n`).allTextContents();
async function until(what: string, check: () => Promise<boolean> | boolean): Promise<void> {
	for (let i = 0; i < 100; i++) {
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
	assert.match((await admin.locator("#tvq .row").nth(2).textContent())!, /^Rock Me AmadeusFalco1 vote/, "no name, no \"picked by\"");
	step("adding, voting and reordering show up live on all three pages");

	await add(anna, "avicii", 18);
	await toast(anna, "is in the queue");
	await add(anna, "modjo", 17);
	await toast(anna, "You have three songs waiting");
	await anna.fill("#q", "abba");
	await anna.waitForSelector("button:disabled:has-text('Playing')");
	await done(anna);
	await admin.click('[aria-label="Remove Levels"]');
	await order("removed", ["Africa", "Don't Stop Me Now", "Rock Me Amadeus"], everywhere);
	step("three songs per guest, and the admin removes one");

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
	await other.click("#here");
	await until("it plays there", () => fake.plays.length === 5);
	assert.notEqual(fake.plays[4]!.device, fake.plays[3]!.device);
	await admin.waitForSelector("#here:not([hidden]):not(:disabled)");
	await admin.click("#here");
	await until("and back here", () => fake.plays.length === 6 && fake.playing !== null);
	await admin.waitForSelector("#here", { state: "hidden" });
	await other.context().close();
	step("one player at a time, handed over by a click");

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

	assert.deepEqual(problems, []);
	step("no script or content policy errors in any page");
} finally {
	if (problems.length) console.log(problems);
	await browser.close();
	app.stop();
	rmSync(folder, { recursive: true });
}
