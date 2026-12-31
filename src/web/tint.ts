import { tintOf } from "./colour.ts";

const NIGHT = "#14211b";
let asked = "";
/** Gives the page the colour that goes with a cover. */
export async function tint(art: string): Promise<void> {
	if (art === asked) return;
	asked = art;
	let colour: number[] | null = null;
	if (art !== "") {
		try {
			const image = new Image();
			image.crossOrigin = "anonymous";
			image.src = art;
			await image.decode();
			const canvas = document.createElement("canvas");
			canvas.width = canvas.height = 32;
			const context = canvas.getContext("2d")!;
			context.drawImage(image, 0, 0, 32, 32);
			colour = tintOf(context.getImageData(0, 0, 32, 32).data);
		} catch {} // No picture, or not allowed to look at it.
	}
	if (art !== asked) return;
	const css = colour ? `rgb(${colour.join(" ")})` : NIGHT;
	document.documentElement.style.setProperty("--panel", css);
	document.querySelector('meta[name="theme-color"]')?.setAttribute("content", document.body.classList.contains("guest") ? css : "#dfe5da");
}
