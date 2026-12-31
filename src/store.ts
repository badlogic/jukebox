// SQLite: tokens and cookies (as hashes), guests, queue, votes, and a few saved values.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

export const ADMIN_LINK_TTL = 24 * 60 * 60 * 1000;
/** For links made on an admin page, to be opened at once on the next device. */
export const DEVICE_LINK_TTL = 15 * 60 * 1000;

export function newToken(bytes = 32): string {
	return randomBytes(bytes).toString("base64url");
}

export function hash(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

export function sameHash(a: string, b: string): boolean {
	const x = Buffer.from(a);
	const y = Buffer.from(b);
	return x.length === y.length && timingSafeEqual(x, y);
}

/** Someone who adds songs and votes: a guest, or an admin device. */
export interface Guest {
	id: number;
	name: string | null;
	asked: boolean;
	/** An admin device: no limit on waiting songs. */
	admin?: boolean;
}

export interface Admin {
	id: number;
	label: string;
	created: number;
	seen: number;
}

type Row = Record<string, string | number | null>;

export class Store {
	readonly db: DatabaseSync;
	private readonly now: () => number;

	constructor(file: string, now: () => number = Date.now) {
		this.now = now;
		this.db = new DatabaseSync(file);
		if (file !== ":memory:") chmodSync(file, 0o600);
		this.db.exec(`
			PRAGMA journal_mode = WAL;
			PRAGMA busy_timeout = 3000;
			PRAGMA foreign_keys = ON;
			CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
			CREATE TABLE IF NOT EXISTS admin_links (hash TEXT PRIMARY KEY, expires INTEGER NOT NULL) STRICT;
			CREATE TABLE IF NOT EXISTS admins (
				id INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT NOT NULL UNIQUE, label TEXT NOT NULL,
				created INTEGER NOT NULL, seen INTEGER NOT NULL
			) STRICT;
			CREATE TABLE IF NOT EXISTS guests (
				id INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT NOT NULL UNIQUE, code INTEGER NOT NULL,
				name TEXT, asked INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL
			) STRICT;
			CREATE TABLE IF NOT EXISTS queue (
				id INTEGER PRIMARY KEY AUTOINCREMENT, track_id TEXT NOT NULL UNIQUE, track TEXT NOT NULL,
				guest_id INTEGER NOT NULL REFERENCES guests(id), added INTEGER NOT NULL
			) STRICT;
			CREATE TABLE IF NOT EXISTS votes (
				queue_id INTEGER NOT NULL REFERENCES queue(id) ON DELETE CASCADE,
				guest_id INTEGER NOT NULL REFERENCES guests(id),
				PRIMARY KEY (queue_id, guest_id)
			) STRICT;
			CREATE TABLE IF NOT EXISTS plays (track_id TEXT PRIMARY KEY, ended INTEGER NOT NULL) STRICT;
			CREATE TABLE IF NOT EXISTS oauth (
				state TEXT PRIMARY KEY, verifier TEXT NOT NULL, admin_id INTEGER NOT NULL, expires INTEGER NOT NULL
			) STRICT;
		`);
		// Admin devices vote and add songs as a row in guests. Databases from before that lack the column.
		if (!this.rows("PRAGMA table_info(admins)").some((column) => column.name === "guest_id")) {
			this.db.exec("ALTER TABLE admins ADD COLUMN guest_id INTEGER REFERENCES guests(id)");
		}
		if (this.get("guest-code") === undefined) this.rotateGuestCode();
	}

	close(): void {
		this.db.close();
	}

	run(sql: string, ...args: SQLInputValue[]): number {
		return Number(this.db.prepare(sql).run(...args).changes);
	}

	row(sql: string, ...args: SQLInputValue[]): Row | undefined {
		return this.db.prepare(sql).get(...args) as Row | undefined;
	}

	rows(sql: string, ...args: SQLInputValue[]): Row[] {
		return this.db.prepare(sql).all(...args) as Row[];
	}

	transaction(work: () => void): void {
		this.db.exec("BEGIN IMMEDIATE");
		try {
			work();
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	get<T>(key: string): T | undefined {
		const row = this.row("SELECT value FROM meta WHERE key = ?", key);
		return row ? (JSON.parse(String(row.value)) as T) : undefined;
	}

	set(key: string, value: unknown): void {
		if (value === null || value === undefined) this.run("DELETE FROM meta WHERE key = ?", key);
		else this.run("INSERT INTO meta VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, JSON.stringify(value));
	}

	// The guest code is the one token kept readable: the admin page has to draw it as a QR code again and again.

	guestCode(): { token: string; number: number } {
		return this.get<{ token: string; number: number }>("guest-code")!;
	}

	rotateGuestCode(): void {
		const number = (this.get<{ number: number }>("guest-code")?.number ?? 0) + 1;
		this.set("guest-code", { token: newToken(16), number });
	}

	/**
	 * Lets a guest in with the QR code's token. A guest who returns with a new code keeps their name, songs and votes,
	 * and an admin device that joins as a guest too stays one voter.
	 */
	join(token: string, cookie: string | undefined, admin: Admin | null = null): { cookie: string } | null {
		const code = this.guestCode();
		if (!sameHash(hash(token), hash(code.token))) return null;
		if (cookie && this.run("UPDATE guests SET code = ? WHERE hash = ?", code.number, hash(cookie))) return { cookie };
		const fresh = newToken();
		if (admin && this.run("UPDATE guests SET hash = ?, code = ? WHERE id = (SELECT guest_id FROM admins WHERE id = ?)", hash(fresh), code.number, admin.id)) {
			return { cookie: fresh };
		}
		this.run("INSERT INTO guests (hash, code, created) VALUES (?, ?, ?)", hash(fresh), code.number, this.now());
		return { cookie: fresh };
	}

	guest(cookie: string | undefined): Guest | null {
		if (!cookie) return null;
		const wanted = hash(cookie);
		const row = this.row("SELECT id, hash, name, asked FROM guests WHERE hash = ? AND code = ?", wanted, this.guestCode().number);
		if (!row || !sameHash(String(row.hash), wanted)) return null;
		return { id: Number(row.id), name: row.name === null ? null : String(row.name), asked: row.asked === 1 };
	}

	/** The voter an admin device is: the guest it already was in this browser, or a new one that no cookie opens. */
	voter(admin: Admin, guestCookie: string | undefined): Guest {
		const find = () => this.row("SELECT g.id, g.name, g.asked FROM admins a JOIN guests g ON g.id = a.guest_id WHERE a.id = ?", admin.id);
		let row = find();
		if (!row) {
			this.transaction(() => {
				const known = guestCookie ? this.row("SELECT id FROM guests WHERE hash = ?", hash(guestCookie)) : undefined;
				// Not a hash, so no cookie matches it; and codes start at 1.
				if (!known) this.run("INSERT INTO guests (hash, code, created) VALUES (?, 0, ?)", `admin ${admin.id}`, this.now());
				this.run("UPDATE admins SET guest_id = coalesce(?, (SELECT id FROM guests WHERE hash = ?)) WHERE id = ?", known?.id ?? null, `admin ${admin.id}`, admin.id);
			});
			row = find()!;
		}
		return { id: Number(row.id), name: row.name === null ? null : String(row.name), asked: row.asked === 1, admin: true };
	}

	nameGuest(id: number, name: string | null): void {
		this.run("UPDATE guests SET name = ?, asked = 1 WHERE id = ?", name, id);
	}

	newAdminLink(ttl = ADMIN_LINK_TTL): string {
		this.run("DELETE FROM admin_links WHERE expires < ?", this.now());
		const token = newToken();
		this.run("INSERT INTO admin_links VALUES (?, ?)", hash(token), this.now() + ttl);
		return token;
	}

	/** Uses up an admin link and registers the device. The delete is the check, so two claims can't both win. */
	claimAdmin(token: string, label: string): { cookie: string } | null {
		if (this.run("DELETE FROM admin_links WHERE hash = ? AND expires > ?", hash(token), this.now()) !== 1) return null;
		const cookie = newToken();
		this.run("INSERT INTO admins (hash, label, created, seen) VALUES (?, ?, ?, ?)", hash(cookie), label, this.now(), this.now());
		return { cookie };
	}

	admin(cookie: string | undefined): Admin | null {
		if (!cookie) return null;
		const wanted = hash(cookie);
		const row = this.row("SELECT * FROM admins WHERE hash = ?", wanted);
		if (!row || !sameHash(String(row.hash), wanted)) return null;
		if (this.now() - Number(row.seen) > 60_000) this.run("UPDATE admins SET seen = ? WHERE id = ?", this.now(), row.id);
		return { id: Number(row.id), label: String(row.label), created: Number(row.created), seen: Number(row.seen) };
	}

	admins(): Admin[] {
		return this.rows("SELECT id, label, created, seen FROM admins ORDER BY id") as unknown as Admin[];
	}

	/** Revokes one device, or all of them together with links nobody has used yet. */
	revokeAdmin(id: number | "all"): number {
		if (id !== "all") return this.run("DELETE FROM admins WHERE id = ?", id);
		this.run("DELETE FROM admin_links");
		return this.run("DELETE FROM admins");
	}
}
