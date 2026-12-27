export type QueueLog = (entry: {
	event: 'job.retry' | 'job.dropped';
	/** A drop loses the job: an error. A retry is a warning. */
	level: 'warn' | 'error';
	label: string;
	/** number of the failed attempt; for job.dropped, the last one */
	attempt: number;
	error: string;
}) => void;

type Job = { label: string; run: () => Promise<void> };

const DEFAULT_DELAYS_MS: readonly number[] = [1_000, 5_000, 30_000];

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs `job` again after each delay while its failure is retryable, then throws the last one. SerialQueue repeats its jobs by it. */
export async function retried<T>(
	job: () => Promise<T>,
	opts: {
		delaysMs?: readonly number[];
		sleep?: (ms: number) => Promise<void>;
		/** Before the wait; `attempt`: the number of the call that failed. */
		onRetry?: (error: unknown, attempt: number) => void;
	} = {},
): Promise<T> {
	const delaysMs = opts.delaysMs ?? DEFAULT_DELAYS_MS;
	const sleep = opts.sleep ?? wait;
	for (let attempt = 1; ; attempt++) {
		try {
			return await job();
		} catch (error) {
			const delay = delaysMs[attempt - 1];
			if (delay === undefined || !isRetryable(error)) throw error;
			opts.onRetry?.(error, attempt);
			await sleep(delay);
		}
	}
}

/** In-memory FIFO that runs one job at a time; a retryable failure is retried after each delay in turn. */
export class SerialQueue {
	readonly #log: QueueLog;
	readonly #delaysMs: readonly number[];
	readonly #sleep: (ms: number) => Promise<void>;
	readonly #jobs: Job[] = [];
	#running = false;
	#waiters: Array<() => void> = [];

	/** delaysMs defaults to [1_000, 5_000, 30_000]: one retry per entry. */
	constructor(opts: {
		log: QueueLog;
		delaysMs?: readonly number[];
		sleep?: (ms: number) => Promise<void>;
	}) {
		this.#log = opts.log;
		this.#delaysMs = opts.delaysMs ?? DEFAULT_DELAYS_MS;
		this.#sleep = opts.sleep ?? wait;
	}

	push(label: string, job: () => Promise<void>): void {
		this.#jobs.push({ label, run: job });
		if (!this.#running) {
			this.#running = true;
			void this.#drain();
		}
	}

	/** Resolves when the queue is empty and nothing runs (tests, shutdown). */
	idle(): Promise<void> {
		if (!this.#running && this.#jobs.length === 0) return Promise.resolve();
		return new Promise((resolve) => this.#waiters.push(resolve));
	}

	get size(): number {
		return this.#jobs.length + (this.#running ? 1 : 0);
	}

	async #drain(): Promise<void> {
		try {
			for (let job = this.#jobs.shift(); job; job = this.#jobs.shift()) {
				await this.#runJob(job);
			}
		} finally {
			this.#running = false;
			const waiters = this.#waiters;
			this.#waiters = [];
			for (const wake of waiters) wake();
		}
	}

	/** Never rejects: a job that stays failed is dropped and the drain goes on. */
	async #runJob({ label, run }: Job): Promise<void> {
		let attempt = 0;
		try {
			await retried(
				() => {
					attempt++;
					return run();
				},
				{
					delaysMs: this.#delaysMs,
					sleep: this.#sleep,
					onRetry: (err) =>
						this.#safeLog({
							event: 'job.retry',
							level: 'warn',
							label,
							attempt,
							error: describe(err),
						}),
				},
			);
		} catch (err) {
			// The last failure of the job, or an unexpected one (isRetryable on a hostile error).
			this.#safeLog({
				event: 'job.dropped',
				level: 'error',
				label,
				attempt,
				error: describe(err),
			});
		}
	}

	/** A throwing logger must not abort the drain: jobs still queued would never run. */
	#safeLog(entry: Parameters<QueueLog>[0]): void {
		try {
			this.#log(entry);
		} catch {
			// logging is best-effort
		}
	}
}

function describe(err: unknown): string {
	try {
		return err instanceof Error ? err.message : String(err);
	} catch {
		return 'unknown error';
	}
}

/**
 * true: an error with numeric `status` 0 (a transport failure or timeout that an app's REST client or `PlaneAuthError` wrapped), ≥ 500 or 429;
 * a fetch TypeError; a TimeoutError/AbortError.
 */
export function isRetryable(err: unknown): boolean {
	if (err instanceof TypeError) return true;
	if (typeof err !== 'object' || err === null) return false;
	const { status, name } = err as { status?: unknown; name?: unknown };
	if (typeof status === 'number') return status === 0 || status >= 500 || status === 429;
	return name === 'TimeoutError' || name === 'AbortError';
}
