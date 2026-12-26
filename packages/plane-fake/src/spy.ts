import { PlaneApiError } from '@alxwlw/plane-app/http';

export type Spied<C> = {
	/** Names of the methods called, in order. */
	calls: string[];
	/** The next call of `method` rejects with `error`; queued. Default: PlaneApiError(500, 'FAKE', method). */
	failNext(method: keyof C & string, error?: Error): void;
};

type Method = (...args: unknown[]) => unknown;

/** Journals every method of `client` (own class and its parents, a subclass override included). */
export function spy<C extends object>(client: C): Spied<C> {
	const calls: string[] = [];
	const failures = new Map<string, Error[]>();
	const target = client as Record<string, unknown>;
	const names = new Set<string>();
	for (
		let proto: unknown = Object.getPrototypeOf(client);
		proto !== null && proto !== Object.prototype;
		proto = Object.getPrototypeOf(proto)
	) {
		for (const name of Object.getOwnPropertyNames(proto)) {
			// A descriptor does not run a getter.
			const value: unknown = Object.getOwnPropertyDescriptor(proto, name)?.value;
			if (name !== 'constructor' && typeof value === 'function') names.add(name);
		}
	}
	for (const name of names) {
		// Through the instance, so an override of a subclass is the one wrapped.
		const method = target[name] as Method;
		// An own property, bound to the client: a Proxy of it still reaches its private fields.
		target[name] = (...args: unknown[]) => {
			calls.push(name);
			const error = failures.get(name)?.shift();
			return error === undefined ? method.apply(client, args) : Promise.reject(error);
		};
	}
	return {
		calls,
		failNext(method, error = new PlaneApiError(500, 'FAKE', method)) {
			failures.set(method, [...(failures.get(method) ?? []), error]);
		},
	};
}
