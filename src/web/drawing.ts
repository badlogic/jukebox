// The circle-in-square covers: for songs without a picture, and wherever there is nothing to show yet.

const COLORS = [
	["#d9583b", "#f7c873"],
	["#23688a", "#f2e3bc"],
	["#e0a526", "#8c2f39"],
	["#3d7f5c", "#f3b5a0"],
	["#80354f", "#f0a35e"],
	["#c9d3b0", "#2f5d50"],
] as const;

/** One cover as SVG, 100 by 100. */
export function drawing(number: number, place = ""): string {
	const [back, circle] = COLORS[number % COLORS.length]!;
	const x = ((number * 37) % 70) + 25;
	const y = ((number * 53) % 70) + 35;
	return `<svg ${place} viewBox="0 0 100 100" aria-hidden="true"><path fill="${back}" d="M0 0h100v100H0z"/><circle fill="${circle}" cx="${x}" cy="${y}" r="45"/></svg>`;
}

/** Several of them, edge to edge. With eight from row to row, neighbours always differ in colour. */
export function mosaic(columns: number, rows: number, first = 0): string {
	let tiles = "";
	for (let y = 0; y < rows; y++) for (let x = 0; x < columns; x++) tiles += drawing(first + x + y * 8, `x="${x * 100}" y="${y * 100}" width="100.6" height="100.6"`);
	return `<svg class="mosaic" viewBox="0 0 ${columns * 100} ${rows * 100}" preserveAspectRatio="xMidYMid slice" aria-hidden="true">${tiles}</svg>`;
}

/** The same number for the same song. */
export function numberOf(id: string): number {
	let number = 7;
	for (let i = 0; i < id.length; i++) number = (number * 31 + id.charCodeAt(i)) % 9973;
	return number;
}
