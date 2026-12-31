// The colour of the panel around a song: its cover's own, dark enough for the text on it; night green when the cover
// has none to speak of.

/** The faintest text on the panel. */
const SOFT = [185, 199, 190];
const CONTRAST = 6;

function luminance(rgb: number[]): number {
	const [r, g, b] = rgb.map((value) => {
		const part = value / 255;
		return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

export function contrast(a: number[], b: number[]): number {
	const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return (light! + 0.05) / (dark! + 0.05);
}

function rgb(hue: number, saturation: number, lightness: number): number[] {
	const part = (n: number) => {
		const k = (n + hue / 30) % 12;
		return Math.round(255 * (lightness - saturation * Math.min(lightness, 1 - lightness) * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
	};
	return [part(0), part(8), part(4)];
}

/** The panel's colour for a cover's pixels (RGBA), or null when the cover is grey, black or white. */
export function tintOf(pixels: ArrayLike<number>): number[] | null {
	const hues = Array.from({ length: 24 }, () => ({ weight: 0, saturation: 0 }));
	let total = 0;
	for (let i = 0; i < pixels.length; i += 4) {
		const [r, g, b] = [pixels[i]! / 255, pixels[i + 1]! / 255, pixels[i + 2]! / 255];
		const max = Math.max(r, g, b);
		const range = max - Math.min(r, g, b);
		if (range < 0.12) continue;
		const hue = (60 * (max === r ? (g - b) / range : max === g ? (b - r) / range + 2 : (r - g) / range + 4) + 360) % 360;
		// Strong colours count more than dull ones, but a thin stripe doesn't beat a whole background.
		const bin = hues[Math.floor(hue / 15) % 24]!;
		bin.weight += range;
		bin.saturation += range * (range / max);
		total += range * range;
	}
	if (total / (pixels.length / 4) < 0.012) return null;
	const weights = hues.map((_, i) => hues[(i + 23) % 24]!.weight / 2 + hues[i]!.weight + hues[(i + 1) % 24]!.weight / 2);
	const best = weights.indexOf(Math.max(...weights));
	const hue = best * 15 + 7.5;
	const saturation = Math.min(0.5, Math.max(0.28, (hues[best]!.saturation / (hues[best]!.weight || 1)) * 0.62));
	for (let lightness = 0.2; lightness > 0.08; lightness -= 0.01) {
		// A dash of night green keeps every colour in the family; orange and yellow need most, or they turn to mud.
		const green = hue > 15 && hue < 75 ? 0.6 : 0.25;
		const colour = rgb(hue, saturation, lightness).map((part, i) => Math.round(part * (1 - green) + [20, 33, 27][i]! * green));
		if (contrast(colour, SOFT) >= CONTRAST) return colour;
	}
	return null;
}
