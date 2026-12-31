// The HTML around the pages. Everything that changes is drawn by the scripts in web/.

function page(title: string, theme: string, body: string, scripts: string): string {
	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex"><meta name="theme-color" content="${theme}">
<title>${title}</title>
<link rel="stylesheet" href="/app/style.css"></head>${body}${scripts}</html>
`;
}

/** Asks for a first name before someone's first song. */
const askName = `<dialog class="ask" id="ask" aria-labelledby="ask-title"><form id="ask-form"><h2 id="ask-title">What's your first name?</h2><p>It shows on the big screen next to your songs.</p>
<input id="name" type="text" aria-label="First name" autocomplete="given-name" maxlength="24" enterkeyhint="done"><div><button type="button" id="ask-skip">Skip</button><button class="add">Save</button></div></form></dialog>`;

export const guestPage = page(
	"Party jukebox",
	"#14211b",
	`<body class="guest"><main class="phone" id="phone"><div class="mini" id="mini"></div>
<div class="search"><input id="q" type="search" placeholder="Search for a song" aria-label="Search for a song" autocomplete="off" enterkeyhint="search" maxlength="100"><button id="cancel">Done</button></div>
<div class="scroll"><div class="head" id="head"></div><ul class="list" id="pq"></ul></div>
<div class="toast" id="toast" role="status"></div>
${askName}
</main></body>`,
	`<script type="module" src="/app/guest.js"></script>`,
);

export function adminPage(sdkUrl: string): string {
	return page(
		"Party jukebox, player",
		"#14211b",
		`<body class="admin" data-sdk="${sdkUrl}">
<main class="tv" id="tv"><div class="setup"><h1 id="st"></h1><p id="sp"></p><button class="go" id="go"></button><button class="quiet" id="control">Just control from here</button></div><div class="now" id="now"></div>
<div class="lower"><div class="next"><div class="search"><h2 id="head">Up next</h2><input id="q" type="search" placeholder="Search for a song" aria-label="Search for a song" autocomplete="off" enterkeyhint="search" maxlength="100"><button id="cancel">Done</button></div><ul class="list" id="tvq"></ul></div>
<div class="join"><button id="qr" aria-label="Show the QR code large"></button><div><p>Scan to pick a song</p><button id="code" class="quiet">New code</button><button id="device" class="quiet">Add a device</button></div></div></div>
<div class="ctl"><button id="pause">Pause</button><button id="skip">Skip song</button><div class="where"><span id="where"></span><button id="here" class="quiet"></button></div></div></main>
<dialog class="big" id="big" aria-label="QR code to join"></dialog><div class="toast" id="toast" role="status"></div>
${askName}
<dialog class="ask" id="add-device" aria-labelledby="add-title"><h2 id="add-title">Add a device</h2><p>Open this link on the other device. It works once, for 15 minutes.</p>
<input id="link" type="text" readonly aria-label="Link for the other device"><div><button id="link-close">Close</button><button id="link-share">Share</button><button id="link-copy" class="add">Copy</button></div></dialog></body>`,
		`<script type="module" src="/app/admin.js"></script>`,
	);
}

// The pages below are all that someone without a cookie ever gets, so they carry their own few styles and scripts.

const STYLE = `*{box-sizing:border-box}body{margin:0;min-height:100vh;min-height:100dvh;display:flex;align-items:center;justify-content:center;padding:28px;background:#14211b;color:#f7f0dc;font:17px/1.4 ui-rounded,"SF Pro Rounded",system-ui,sans-serif}
main{display:flex;flex-direction:column;gap:14px;max-width:520px;width:100%}h1{font-size:clamp(28px,4vw,42px);line-height:1.1;letter-spacing:-.02em;margin:0;text-wrap:balance}p{margin:0;color:#c5d1c8}
button{align-self:flex-start;margin-top:8px;background:#ffb238;color:#17231d;border:0;border-radius:12px;padding:14px 22px;font:inherit;font-weight:700;cursor:pointer}button:focus-visible{outline:3px solid #f7f0dc;outline-offset:2px}button:disabled{opacity:.6}`;

function barePage(nonce: string, title: string, text: string, extra = "", script = ""): string {
	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta name="theme-color" content="#14211b">
<title>Party jukebox</title><style nonce="${nonce}">${STYLE}</style></head>
<body><main><h1 id="h">${title}</h1><p id="p">${text}</p>${extra}</main>${script && `<script nonce="${nonce}">${script}</script>`}</body></html>
`;
}

export const refusedPage = (nonce: string) => barePage(nonce, "Scan the QR code to join", "It's on the big screen at the party.");

// Both links carry their token behind the "#": browsers never send that part, so it can't end up in a log or a referrer.
// The page takes it out of the address bar at once and posts it.

const POST = `var h=document.getElementById("h"),p=document.getElementById("p"),t=location.hash.slice(1);history.replaceState(null,"",location.pathname);
function send(url){return fetch(url,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({token:t})}).then(function(r){return r.status})}
function show(a,b){h.textContent=a;p.textContent=b}`;

export const joinPage = (nonce: string) =>
	barePage(
		nonce,
		"One moment",
		"Joining the party.",
		"",
		`${POST}
send("/api/join").then(function(s){if(s===200)location.replace("/");else if(s===429)show("Too many tries","Wait a few minutes, then scan the code again.");else show("Scan the QR code to join",t?"This code no longer works. Scan the one on the big screen.":"It's on the big screen at the party.")},function(){show("No connection","Check your internet, then scan the code again.")})`,
	);

export const claimPage = (nonce: string) =>
	barePage(
		nonce,
		"Run the party from here?",
		"This device can then play the music, skip songs and tidy the queue. The link works once.",
		`<button id="b">Use this device</button>`,
		`${POST}
var b=document.getElementById("b");b.onclick=function(){b.disabled=true;send("/api/claim").then(function(s){if(s===200)return location.replace("/admin");if(s===429){b.disabled=false;return show("Too many tries","Wait a few minutes, then try again.")}b.remove();show("This link is used up","It was opened before or is too old. Make a new one on the server.")},function(){b.disabled=false;show("No connection","Check your internet, then try again.")})}`,
	);
