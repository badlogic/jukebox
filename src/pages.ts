// The HTML around the pages. Everything that changes is drawn by the scripts in web/.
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

export const guestPage = (language: Language) =>
	page(
		language,
		"title",
		"#14211b",
		`<body class="guest"><main class="phone" id="phone"><div class="mini"><div id="mini"></div>${languageSwitch}</div>
<div class="search">${searchField}</div>
<div class="scroll"><div class="head" id="head"></div><ul class="list" id="pq"></ul></div>
<div class="toast" id="toast" role="status"></div>
${askName}
</main></body>`,
		`<script type="module" src="/app/guest.js"></script>`,
	);

export const adminPage = (language: Language, sdkUrl: string) =>
	page(
		language,
		"title.admin",
		"#14211b",
		`<body class="admin" data-sdk="${sdkUrl}">
<main class="tv" id="tv"><div class="setup"><h1 id="st"></h1><p id="sp"></p><button class="go" id="go"></button><button class="quiet" data-where data-t="where"></button><button class="quiet" id="control" data-t="setup.control"></button>${languageSwitch}</div><div class="now" id="now"></div>
<div class="lower"><div class="next"><div class="search"><h2 id="head"></h2>${searchField}</div><ul class="list" id="tvq"></ul></div>
<div class="join"><button id="qr" data-label="qr.large"></button><div><p data-t="scan"></p><button id="code" class="quiet" data-t="code.new"></button><button id="device" class="quiet" data-t="device.add"></button>${languageSwitch}</div></div></div>
<div class="ctl"><button id="pause"></button><button id="skip" data-t="skip"></button><div class="where"><span id="where"></span><button id="here" class="quiet"></button><button class="quiet" data-where data-t="where"></button></div></div></main>
<dialog class="big" id="big" data-label="qr.join"></dialog><div class="toast" id="toast" role="status"></div>
${askName}
<dialog class="ask" id="devices" aria-labelledby="devices-title"><h2 id="devices-title" data-t="where.title"></h2><ul class="list" id="device-list"></ul><p id="device-hint" role="status"></p>
<div><button id="devices-close" data-t="where.close"></button><button id="devices-login" class="add" data-t="setup.login.button" hidden></button><button id="devices-refresh" class="add" data-t="where.refresh"></button></div></dialog>
<dialog class="ask" id="add-device" aria-labelledby="add-title"><h2 id="add-title" data-t="device.add"></h2><p data-t="device.text"></p>
<input id="link" type="text" readonly data-label="device.link"><div><button id="link-close" data-t="device.close"></button><button id="link-share" data-t="device.share"></button><button id="link-copy" class="add" data-t="device.copy"></button></div></dialog></body>`,
		`<script type="module" src="/app/admin.js"></script>`,
	);

// The pages below are all that someone without a cookie ever gets, so they carry their own few styles and scripts.

const STYLE = `*{box-sizing:border-box}body{margin:0;min-height:100vh;min-height:100dvh;display:flex;align-items:center;justify-content:center;padding:28px;background:#14211b;color:#f7f0dc;font:17px/1.4 ui-rounded,"SF Pro Rounded",system-ui,sans-serif}
main{display:flex;flex-direction:column;gap:14px;max-width:520px;width:100%}h1{font-size:clamp(28px,4vw,42px);line-height:1.1;letter-spacing:-.02em;margin:0;text-wrap:balance}p{margin:0;color:#c5d1c8}
button{align-self:flex-start;margin-top:8px;background:#ffb238;color:#17231d;border:0;border-radius:12px;padding:14px 22px;font:inherit;font-weight:700;cursor:pointer}button:focus-visible{outline:3px solid #f7f0dc;outline-offset:2px}button:disabled{opacity:.6}`;

function barePage(nonce: string, language: Language, title: Key, text: Key, extra = "", script = ""): string {
	return `<!doctype html>
<html lang="${language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta name="theme-color" content="#14211b">
<title>${plain(language, "title")}</title><style nonce="${nonce}">${STYLE}</style></head>
<body><main><h1 id="h">${plain(language, title)}</h1><p id="p">${plain(language, text)}</p>${extra}</main>${script && `<script nonce="${nonce}">${script}</script>`}</body></html>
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
