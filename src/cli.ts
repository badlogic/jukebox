// Commands for the server's owner, run next to the running server (they share the database).
import { ADMIN_LINK_TTL, Store } from "./store.ts";

const store = new Store(process.env.DB ?? "/data/jukebox.db");
const origin = process.env.ORIGIN ?? "https://jukebox.mariozechner.at";
const [command, argument = ""] = process.argv.slice(2);
const date = (time: number) => new Date(time).toISOString().slice(0, 16).replace("T", " ");

if (command === "admin-link") {
	console.log(`${origin}/admin/claim#${store.newAdminLink()}`);
	console.log(`Works once, for ${ADMIN_LINK_TTL / 3600_000} hours. Open it on the device that should run the party.`);
} else if (command === "devices") {
	const admins = store.admins();
	for (const admin of admins) console.log(`${admin.id}\t${admin.label}\tadded ${date(admin.created)}\tlast seen ${date(admin.seen)} UTC`);
	if (admins.length === 0) console.log("No admin device yet.");
} else if (command === "revoke" && (argument === "all" || argument === "links" || /^\d+$/.test(argument))) {
	console.log(`Revoked: ${store.revokeAdmin(argument === "all" || argument === "links" ? argument : Number(argument))}`);
} else {
	console.log("Commands: admin-link, devices, revoke <number from devices | links | all>");
	process.exitCode = 1;
}
store.close();
