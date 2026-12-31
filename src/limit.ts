/** Counts events per key in a fixed window, to slow down guessing and flooding. */
export class Limit {
	private readonly max: number;
	private readonly windowMs: number;
	private readonly now: () => number;
	private readonly seen = new Map<string, { count: number; until: number }>();

	constructor(max: number, windowMs: number, now: () => number = Date.now) {
		this.max = max;
		this.windowMs = windowMs;
		this.now = now;
	}

	private entry(key: string): { count: number; until: number } {
		const now = this.now();
		let entry = this.seen.get(key);
		if (!entry || entry.until <= now) {
			if (this.seen.size > 10_000) for (const [other, { until }] of this.seen) if (until <= now) this.seen.delete(other);
			entry = { count: 0, until: now + this.windowMs };
			this.seen.set(key, entry);
		}
		return entry;
	}

	full(key: string): boolean {
		return this.entry(key).count >= this.max;
	}

	/** Counts one, and says whether it was still allowed. */
	take(key: string): boolean {
		return ++this.entry(key).count <= this.max;
	}
}
