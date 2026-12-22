import type { Log } from '@alxwlw/plane-kit/log';
import type { Database } from 'bun:sqlite';

const HOUR_MS = 3_600_000;
const KEEP_SEEN_MS = 30 * 24 * HOUR_MS;

export type SilenceNews = { kind: 'silent'; hours: number } | { kind: 'alive' };

/** Dedup keys and the heartbeat of each tenant, in the app's own SQLite file. */
export class Deliveries {
	readonly #db: Database;

	/** Creates `seen` and `heartbeat` if missing; adds `alerted_at` to a heartbeat that has none. */
	constructor(db: Database) {
		this.#db = db;
		db.run('CREATE TABLE IF NOT EXISTS seen (key TEXT PRIMARY KEY, at INTEGER NOT NULL)');
		db.run(
			`CREATE TABLE IF NOT EXISTS heartbeat (
				tenant TEXT PRIMARY KEY,
				last_event_at INTEGER,
				alerted_at INTEGER
			)`,
		);
		const columns = db.query<{ name: string }, []>('PRAGMA table_info(heartbeat)').all();
		if (!columns.some((c) => c.name === 'alerted_at'))
			db.run('ALTER TABLE heartbeat ADD COLUMN alerted_at INTEGER');
	}

	/** True the first time a key is seen. */
	claim(key: string, now: number): boolean {
		return (
			this.#db.query('INSERT OR IGNORE INTO seen (key, at) VALUES (?, ?)').run(key, now).changes ===
			1
		);
	}

	/** Forgets keys older than 30 days. */
	prune(now: number): void {
		this.#db.query('DELETE FROM seen WHERE at < ?').run(now - KEEP_SEEN_MS);
	}

	/** A verified delivery arrived. */
	touch(tenant: string, at: number): void {
		this.#db
			.query(
				`INSERT INTO heartbeat (tenant, last_event_at) VALUES (?, ?)
				ON CONFLICT (tenant) DO UPDATE SET last_event_at = excluded.last_event_at`,
			)
			.run(tenant, at);
	}

	/**
	 * Reports silence once and the return once. No alert yet and more than `silenceHours` without a delivery:
	 * `plane.silent`. An alert and a delivery after it: `plane.alive`. Anything else: nothing.
	 */
	async checkSilence(check: {
		tenant: string;
		silenceHours: number;
		now: number;
		/** Service start: where a tenant that never had a delivery is counted from. */
		startedAt: number;
		log: Log;
		/** Runs before the log line and the mark; when it throws, the next check tries again. */
		tell?: (news: SilenceNews) => Promise<void>;
	}): Promise<void> {
		const { tenant, now, log, tell } = check;
		const { lastEventAt, alertedAt } = this.#heartbeat(tenant);
		if (alertedAt !== null) {
			if (lastEventAt === null || lastEventAt <= alertedAt) return;
			if (tell) await tell({ kind: 'alive' });
			log({ event: 'plane.alive', tenant });
			this.#mark(tenant, null);
			return;
		}
		// A tenant that never got an event is counted from the start, so a restart does not alert at once.
		const quiet = now - (lastEventAt ?? check.startedAt);
		if (quiet <= check.silenceHours * HOUR_MS) return;
		const hours = Math.floor(quiet / HOUR_MS);
		if (tell) await tell({ kind: 'silent', hours });
		log({ event: 'plane.silent', level: 'error', tenant, hours });
		this.#mark(tenant, now);
	}

	#heartbeat(tenant: string): { lastEventAt: number | null; alertedAt: number | null } {
		const row = this.#db
			.query<{ last_event_at: number | null; alerted_at: number | null }, [string]>(
				'SELECT last_event_at, alerted_at FROM heartbeat WHERE tenant = ?',
			)
			.get(tenant);
		return { lastEventAt: row?.last_event_at ?? null, alertedAt: row?.alerted_at ?? null };
	}

	#mark(tenant: string, alertedAt: number | null): void {
		this.#db
			.query(
				`INSERT INTO heartbeat (tenant, alerted_at) VALUES (?, ?)
				ON CONFLICT (tenant) DO UPDATE SET alerted_at = excluded.alerted_at`,
			)
			.run(tenant, alertedAt);
	}
}
