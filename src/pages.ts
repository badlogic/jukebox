// The HTML around the pages. Everything that changes is drawn by the scripts in web/.
import { mosaic } from "./web/drawing.ts";
import { texts, translate, type Key, type Language } from "./web/text.ts";

const escape = (text: string) => text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);
const plain = (language: Language, key: Key) => escape(texts[language][key]);

function page(language: Language, title: Key, theme: string, body: string, scripts: string): string {
	// Texts are marked with their names, so that the page can change language without a reload (which would stop the music).
	const filled = body
		.replace(/data-t="([\w.]+)">/g, (match, key: Key) => `${match}${plain(language, key)}`)
		.replace(/data-label="([\w.]+)"/g, (match, key: Key) => `${match} aria-label="${plain(language, key)}"`)
		.replace(/data-hint="([\w.]+)"/g, (match, key: Key) => `${match} placeholder="${plain(language, key)}"`);
	return `<!doctype html>
<html lang="${language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex"><meta name="theme-color" content="${theme}">
<title data-t="${title}">${plain(language, title)}</title>
<link rel="stylesheet" href="/app/style.css"></head>${filled}${scripts}</html>
`;
}

/** Asks for a first name before someone's first song. */
const askName = `<dialog class="ask" id="ask" aria-labelledby="ask-title"><form id="ask-form"><h2 id="ask-title" data-t="name.title"></h2><p data-t="name.text"></p>
<input id="name" type="text" data-label="name.label" autocomplete="given-name" maxlength="24" enterkeyhint="done"><div><button type="button" id="ask-skip" data-t="name.skip"></button><button class="add" data-t="name.save"></button></div></form></dialog>`;

const searchField = `<input id="q" type="search" data-hint="search" data-label="search" autocomplete="off" enterkeyhint="search" maxlength="100"><button id="cancel" data-t="search.done"></button>`;

const languageSwitch = `<div class="lang" role="group" aria-label="Sprache, language"><button data-lang="de" lang="de" aria-label="Deutsch">DE</button><button data-lang="en" lang="en" aria-label="English">EN</button></div>`;

const icon = (kind: string, path: string) => `<svg class="${kind}" viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;

export const guestPage = (language: Language) =>
	page(
		language,
		"title",
		"#14211b",
		`<body class="guest"><main class="phone" id="phone"><div class="mini" id="mini"></div><div class="bar"><i id="fillbar"></i></div>
<div class="search">${searchField}</div>
<div class="scroll"><div class="head" id="head"></div><ul class="list" id="pq"></ul>
<footer>${languageSwitch}${mosaic(6, 1, 2)}</footer></div>
<div class="toast" id="toast" role="status"></div>
${askName}
</main></body>`,
		`<script type="module" src="/app/guest.js"></script>`,
	);

export const adminPage = (language: Language, sdkUrl: string) =>
	page(
		language,
		"title.admin",
		"#dfe5da",
		`<body class="admin" data-sdk="${sdkUrl}">
<main class="tv" id="tv"><div class="setup">${mosaic(3, 3)}<div class="words"><h1 id="st"></h1><p id="sp"></p><button class="go" id="go"></button><button class="quiet" data-where data-t="where"></button><button class="quiet" id="control" data-t="setup.control"></button>${languageSwitch}</div></div>
<div class="now" id="now"></div>
<div class="next"><div class="search"><h2 id="head"></h2>${searchField}</div><ul class="list" id="tvq"></ul></div>
<div class="join"><button id="qr" data-label="qr.large"></button><p data-t="scan"></p></div>
<div class="foot"><nav class="more" data-label="more"><span id="where"></span><button class="quiet" id="here" data-here data-t="here.instead"></button><button class="quiet" data-where data-t="where"></button><button id="device" class="quiet" data-t="device.add"></button><button id="code" class="quiet" data-t="code.new"></button>${languageSwitch}</nav>
<div class="ctl"><button id="pause">${icon("bars", "M6 4h4v16H6zM14 4h4v16h-4z")}${icon("play", "M7 4l13 8-13 8z")}<span></span></button><button id="skip">${icon("jump", "M5 4l10 8-10 8zM16 4h3v16h-3z")}<span data-t="skip"></span></button><label class="volume">${icon("sound", "M3 9v6h4l6 5V4L7 9zM16 8.5v7a4 4 0 0 0 0-7z")}<input id="volume" type="range" min="0" max="100" step="5" data-label="volume"></label><div class="silent"><span id="silent"></span><button class="quiet" data-here data-t="here"></button></div></div></div></main>
<dialog class="big" id="big" data-label="qr.join"></dialog><div class="toast" id="toast" role="status"></div>
${askName}
<dialog class="ask" id="devices" aria-labelledby="devices-title"><h2 id="devices-title" data-t="where.title"></h2><ul class="list" id="device-list"></ul><p id="device-hint" role="status"></p>
<div><button id="devices-close" data-t="where.close"></button><button id="devices-login" class="add" data-t="setup.login.button" hidden></button><button id="devices-refresh" class="add" data-t="where.refresh"></button></div></dialog>
<dialog class="ask" id="add-device" aria-labelledby="add-title"><h2 id="add-title" data-t="device.add"></h2><p data-t="device.text"></p>
<input id="link" type="text" readonly data-label="device.link"><div><button id="link-close" data-t="device.close"></button><button id="link-share" data-t="device.share"></button><button id="link-copy" class="add" data-t="device.copy"></button></div></dialog></body>`,
		`<script type="module" src="/app/admin.js"></script>`,
	);

// The pages below are all that someone without a cookie ever gets, so they carry their own few styles and scripts.

const STYLE = `@font-face{font-family:Bricolage;src:url(/font/bricolage.woff2) format("woff2");font-weight:200 800;font-display:swap}
*{box-sizing:border-box}body{margin:0;min-height:100vh;min-height:100dvh;display:flex;background:#dfe5da;color:#f7f0dc;font:18px/1.4 Bricolage,system-ui,sans-serif}
main{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);width:min(1080px,calc(100vw - 64px));min-height:min(600px,calc(100vh - 64px));margin:auto;background:#14211b;border-radius:24px;overflow:hidden}
.mosaic{display:block;width:100%;height:100%}.words{display:flex;flex-direction:column;justify-content:center;gap:16px;padding:48px}
h1{font-size:clamp(36px,4.6vw,60px);line-height:1;letter-spacing:-.03em;font-weight:800;margin:0;text-wrap:balance}p{margin:0;color:#c9d4cb;font-size:19px}
button{align-self:flex-start;min-height:56px;margin-top:10px;background:#ffb238;color:#17231d;border:0;border-radius:14px;padding:0 26px;font:inherit;font-weight:750;font-size:19px;cursor:pointer}button:focus-visible{outline:3px solid #f7f0dc;outline-offset:3px}button:disabled{opacity:.6}
@media(max-width:760px){main{display:flex;flex-direction:column;width:100%;min-height:100vh;min-height:100dvh;border-radius:0}.mosaic{height:auto;aspect-ratio:1;max-height:min(50vh,calc(100vh - 380px))}.words{flex:1;justify-content:flex-start;gap:12px;padding:26px 20px}h1{font-size:min(40px,10vw)}p{font-size:18px}}`;

function barePage(nonce: string, language: Language, title: Key, text: Key, extra = "", script = ""): string {
	return `<!doctype html>
<html lang="${language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta name="theme-color" content="#dfe5da">
<title>${plain(language, "title")}</title><style nonce="${nonce}">${STYLE}</style></head>
<body><main>${mosaic(3, 3, title === "claim" ? 9 : 0)}<div class="words"><h1 id="h">${plain(language, title)}</h1><p id="p">${plain(language, text)}</p>${extra}</div></main>${script && `<script nonce="${nonce}">${script}</script>`}</body></html>
`;
}

export const refusedPage = (nonce: string, language: Language) => barePage(nonce, language, "refused", "refused.text");

// Both links carry their token behind the "#": browsers never send that part, so it can't end up in a log or a referrer.
// The page takes it out of the address bar at once and posts it.

/** Script that shows another heading and text. */
const show = (language: Language, title: Key, text: Key) => `show(${[title, text].map((key) => JSON.stringify(translate(language, { key, values: {} }))).join()})`;

const POST = `var h=document.getElementById("h"),p=document.getElementById("p"),t=location.hash.slice(1);history.replaceState(null,"",location.pathname);
function send(url){return fetch(url,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({token:t})}).then(function(r){return r.status})}
function show(a,b){h.textContent=a;p.textContent=b}`;

export const joinPage = (nonce: string, language: Language) =>
	barePage(
		nonce,
		language,
		"join",
		"join.text",
		"",
		`${POST}
send("/api/join").then(function(s){if(s===200)location.replace("/");else if(s===429)${show(language, "tries", "join.tries.text")};else if(t)${show(language, "refused", "join.old")};else ${show(language, "refused", "refused.text")}},function(){${show(language, "offline", "join.offline.text")}})`,
	);

export const claimPage = (nonce: string, language: Language) =>
	barePage(
		nonce,
		language,
		"claim",
		"claim.text",
		`<button id="b">${plain(language, "claim.button")}</button>`,
		`${POST}
var b=document.getElementById("b");b.onclick=function(){b.disabled=true;send("/api/claim").then(function(s){if(s===200)return location.replace("/admin");if(s===429){b.disabled=false;return ${show(language, "tries", "claim.tries.text")}}b.remove();${show(language, "claim.used", "claim.used.text")}},function(){b.disabled=false;${show(language, "offline", "claim.offline.text")}})}`,
	);
