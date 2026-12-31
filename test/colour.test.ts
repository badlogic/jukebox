import assert from "node:assert/strict";
import { test } from "node:test";
import { contrast, tintOf } from "../src/web/colour.ts";

const flat = (rgb: number[]) => Array.from({ length: 64 }, () => [...rgb, 255]).flat();
/** Everything written on the panel: cream, the fainter lines, amber; and the panel's own buttons, a shade lighter. */
const TEXTS = [[247, 240, 220], [185, 199, 190], [255, 178, 56]];

test("text stays readable on the colour of any cover", () => {
	for (let red = 0; red <= 255; red += 51) {
		for (let green = 0; green <= 255; green += 51) {
			for (let blue = 0; blue <= 255; blue += 51) {
				const tint = tintOf(flat([red, green, blue]));
				if (!tint) continue;
				for (const text of TEXTS) assert.ok(contrast(tint, text) >= 4.5, `${[red, green, blue]} -> ${tint}`);
				const button = tint.map((part) => part + (255 - part) * 0.1);
				assert.ok(contrast(button, TEXTS[0]!) >= 4.5);
			}
		}
	}
});

test("grey, black and white covers leave the panel night green", () => {
	for (const grey of [0, 90, 180, 255]) assert.equal(tintOf(flat([grey, grey, grey])), null);
	assert.notEqual(tintOf(flat([200, 40, 40])), null);
});
