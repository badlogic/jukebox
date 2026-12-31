import assert from "node:assert/strict";
import { test } from "node:test";
import { texts, type Key } from "../src/web/text.ts";
import { start } from "./start.ts";

test("both languages have the same gaps to fill, and no text is empty", () => {
	const gaps = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort().join();
	for (const key of Object.keys(texts.en) as Key[]) {
		assert.equal(gaps(texts.de[key]), gaps(texts.en[key]), key);
		assert.ok(texts.de[key] && texts.en[key], key);
	}
});

test("pages and messages follow the browser's language, and the one chosen wins", async () => {
	const app = await start();
	try {
		const ask = (headers: Record<string, string>) => fetch(`${app.origin}/`, { headers }).then((response) => response.text());
		assert.match(await ask({ "Accept-Language": "de-AT,de;q=0.9,en;q=0.8" }), /<html lang="de">[^]*Scann den QR-\u2060Code/);
		assert.match(await ask({ "Accept-Language": "en-GB,de;q=0.5" }), /<html lang="en">[^]*Scan the QR code/);
		assert.match(await ask({ "Accept-Language": "fr" }), /<html lang="en">/);
		assert.match(await ask({ "Accept-Language": "de", Cookie: "lang=en" }), /<html lang="en">/);
		assert.match(await ask({ Cookie: "lang=de" }), /<html lang="de">/);
		assert.match(await ask({ Cookie: 'lang="><script>' }), /<html lang="en">/);
		const post = await fetch(`${app.origin}/api/vote`, { method: "POST", headers: { Origin: app.origin, "Accept-Language": "de" }, body: "{}" });
		assert.deepEqual(await post.json(), { message: texts.de["error.join"] });
	} finally {
		app.stop();
	}
});
