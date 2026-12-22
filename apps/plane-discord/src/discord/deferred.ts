/** Work that runs after the interaction is answered; `idle` resolves when none is left, failed work included. */
export function deferredWork(): {
	defer: (work: () => Promise<void>) => void;
	idle: () => Promise<void>;
} {
	const pending = new Set<Promise<void>>();
	return {
		defer(work) {
			// A timer, not a microtask: microtasks queued while the handler runs still go ahead of the
			// caller's continuation that writes the type 5 response, and an edit that overtakes the
			// initial callback can be answered 404. A timer fires after those continuations.
			const done: Promise<void> = new Promise<void>((resolve) => setTimeout(resolve, 0))
				.then(() => work())
				// The work reports its own failures; a rejection here would be an unhandled one.
				.catch(() => {})
				.finally(() => void pending.delete(done));
			pending.add(done);
		},
		async idle() {
			// Work may defer more work while it is waited for.
			while (pending.size > 0) await Promise.all(pending);
		},
	};
}
