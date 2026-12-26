// The readers behind `config.ts`, internal to the package. A failed read is recorded and gives back a stub of its type,
// so that one run finds every problem; `planeConfig` throws when there is one. Only the stubs of the silent reader that
// `EnvReader.scope` describes can get out.
import { isRecord } from '@alxwlw/plane-kit/record';

import { type Row } from './http.ts';

export type Env = Record<string, string | undefined>;
/** A pattern and how the message names it: "must be <hint>". */
export type Shape = { re: RegExp; hint: string };

export interface EnvReader {
	/** Required. */
	text(name: string, shape?: Shape): string;
	/** Unset or blank → null; with `blank: 'refused'` a blank value is a problem. */
	optional(name: string, shape?: Shape, opts?: { blank: 'refused' }): string | null;
	/** http(s) address without the trailing slash; required unless `fallback` names another variable. */
	url(name: string, fallback?: string): string;
	/**
	 * Variables of one tenant or GitHub App: scope('GH', 'main') → PLANE_HOOKS_GH_MAIN_.
	 * A segment is a letter, then up to 15 letters or digits. Any other one gives a silent reader: it returns stubs even
	 * for variables that are set and reports nothing, so the app checks such a name itself.
	 */
	scope(...segments: string[]): EnvReader;
	/** "<full name> <message>". */
	fail(name: string, message: string): void;
}

export interface Value {
	/** The value under a key; the key counts as known. */
	key(name: string): Value;
	/** Non-blank string, as written. */
	str(shape?: Shape): string;
	/** UUID, lower case. */
	uuid(): string;
	/** A Plane id: a UUID in lower case, any other string as written (a placeholder is allowed). */
	planeId(): string;
	int(min: number, max?: number): number;
	bool(): boolean;
	oneOf<const S extends string>(names: readonly S[]): S;
	list<T>(read: (item: Value) => T): T[];
	/** An object whose keys are data, not settings. */
	entries<T>(read: (value: Value, name: string) => T): Array<[string, T]>;
	/** Absent key → fallback. */
	or<T, F>(fallback: F, read: (value: Value) => T): T | F;
	/** null → null. */
	nullable<T>(read: (value: Value) => T): T | null;
	/** Fails with "is a duplicate" when `seen` already has the value (or `keyOf` it). */
	unique<T>(seen: Set<unknown>, read: (value: Value) => T, keyOf?: (value: T) => unknown): T;
	/** "<path> <message>". */
	fail(message: string): void;
}

// A Plane id: a UUID, any case.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A segment `scope` takes; any case, because it goes into the variable name in upper case.
const ENV_SEGMENT = /^[A-Za-z][A-Za-z0-9]{0,15}$/;
// Keys that would write into or shadow Object.prototype when the app puts its pairs into a plain object.
const UNSAFE_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

/** What is wrong, in the order of reading. A subject is a full variable name or a JSON path. */
export class Problems {
	/** Failed reads, the unsaid ones too: `unique` compares only a value that was read without one. */
	failures = 0;
	readonly #missing = new Set<string>();
	/** Subjects whose value is already reported. */
	readonly #reported = new Set<string>();
	readonly #others: string[] = [];

	/** A required variable is unset or blank. */
	missing(variable: string): void {
		this.failures++;
		this.#reported.add(variable);
		this.#missing.add(variable);
	}

	/** The value itself is wrong: said once, however many times and by whoever it is read. */
	wrong(subject: string, message: string): void {
		this.fail(subject, message);
		this.#reported.add(subject);
	}

	/** A rule over the value does not hold: not said when the value itself is already reported. */
	fail(subject: string, message: string): void {
		this.failures++;
		if (!this.isReported(subject)) this.#others.push(`${subject} ${message}`);
	}

	isReported(subject: string): boolean {
		return this.#reported.has(subject);
	}

	/** Every missing variable in one list, then the rest; empty when nothing is wrong. */
	text(): string {
		const missing = [...this.#missing].join(', ');
		return [...(missing === '' ? [] : [`missing env ${missing}`]), ...this.#others].join('; ');
	}
}

/** The reader under a segment `scope` does not take. What it leaves unsaid still counts as a failed read. */
function silentReader(problems: Problems): EnvReader {
	const failed =
		<T>(stub: T) =>
		(): T => {
			problems.failures++;
			return stub;
		};
	const reader: EnvReader = {
		text: failed(''),
		optional: failed(null),
		url: failed(''),
		scope: () => reader,
		fail: failed(undefined),
	};
	return reader;
}

export class EnvVariables implements EnvReader {
	readonly #problems: Problems;
	readonly #env: Env;
	readonly #prefix: string;

	constructor(problems: Problems, env: Env, prefix: string) {
		this.#problems = problems;
		this.#env = env;
		this.#prefix = prefix;
	}

	text(name: string, shape?: Shape): string {
		const value = this.#read(name);
		if (value !== '') return this.#shaped(name, value, shape) ?? '';
		this.#problems.missing(this.#prefix + name);
		return '';
	}

	optional(name: string, shape?: Shape, opts?: { blank: 'refused' }): string | null {
		const value = this.#read(name);
		if (value !== '') return this.#shaped(name, value, shape);
		if (opts?.blank === 'refused' && this.#env[this.#prefix + name] !== undefined)
			this.#problems.wrong(this.#prefix + name, 'is set but empty: unset it or give it a value');
		return null;
	}

	url(name: string, fallback?: string): string {
		if (fallback !== undefined && this.#read(name) === '') return this.url(fallback);
		const value = this.text(name).replace(/\/+$/, '');
		if (!/^https?:\/\//.test(value))
			this.#problems.wrong(this.#prefix + name, 'must start with http(s)://');
		return value;
	}

	scope(...segments: string[]): EnvReader {
		if (!segments.every((segment) => ENV_SEGMENT.test(segment)))
			return silentReader(this.#problems);
		const prefix = segments.map((segment) => `${segment.toUpperCase()}_`).join('');
		return new EnvVariables(this.#problems, this.#env, this.#prefix + prefix);
	}

	fail(name: string, message: string): void {
		this.#problems.fail(this.#prefix + name, message);
	}

	#read(name: string): string {
		return this.#env[this.#prefix + name]?.trim() ?? '';
	}

	#shaped(name: string, value: string, shape?: Shape): string | null {
		if (shape === undefined || shape.re.test(value)) return value;
		this.#problems.wrong(this.#prefix + name, `must be ${shape.hint}`);
		return null;
	}
}

/** One value of the file; `undefined` is an absent key, JSON has no such value. */
export class JsonValue implements Value {
	readonly #problems: Problems;
	readonly #path: string;
	readonly #value: unknown;
	/** What was read below, by the rest of its path: `.name` or `[0]`. A key of the object that is not here is unknown. */
	readonly #children = new Map<string, JsonValue>();

	constructor(problems: Problems, path: string, value: unknown) {
		this.#problems = problems;
		this.#path = path;
		this.#value = value;
	}

	key(name: string): Value {
		const object = this.#object();
		// With the path of the broken object, which is already reported, nothing under it is said.
		if (object === null) return new JsonValue(this.#problems, this.#path, undefined);
		return this.#child(`.${name}`, Object.hasOwn(object, name) ? object[name] : undefined);
	}

	str(shape?: Shape): string {
		const value = this.#value;
		if (typeof value === 'string' && value.trim() !== '' && (shape?.re.test(value) ?? true))
			return value;
		return this.#wrong(`must be ${shape?.hint ?? 'a non-empty string'}`, '');
	}

	uuid(): string {
		return this.str({ re: UUID, hint: 'a UUID' }).toLowerCase();
	}

	planeId(): string {
		const id = this.str();
		return UUID.test(id) ? id.toLowerCase() : id;
	}

	int(min: number, max?: number): number {
		const value = this.#value;
		if (
			typeof value === 'number' &&
			Number.isSafeInteger(value) &&
			value >= min &&
			value <= (max ?? value)
		)
			return value;
		const range = max === undefined ? ` of ${min} or more` : ` ${min}..${max}`;
		return this.#wrong(`must be an integer${range}`, 0);
	}

	bool(): boolean {
		return typeof this.#value === 'boolean' ? this.#value : this.#wrong('must be a boolean', false);
	}

	oneOf<const S extends string>(names: readonly S[]): S {
		const [first] = names;
		if (first === undefined) throw new TypeError('oneOf needs at least one name');
		return (
			names.find((name) => name === this.#value) ??
			this.#wrong(`must be one of ${names.join(', ')}`, first)
		);
	}

	list<T>(read: (item: Value) => T): T[] {
		if (!Array.isArray(this.#value)) return this.#wrong('must be an array', []);
		return this.#value.map((item: unknown, i) => read(this.#child(`[${i}]`, item)));
	}

	entries<T>(read: (value: Value, name: string) => T): Array<[string, T]> {
		const pairs: Array<[string, T]> = [];
		for (const [name, value] of Object.entries(this.#object() ?? {})) {
			const child = this.#child(`.${name}`, value);
			if (UNSAFE_KEYS.includes(name)) child.#wrong('is not an allowed key', null);
			else pairs.push([name, read(child, name)]);
		}
		return pairs;
	}

	or<T, F>(fallback: F, read: (value: Value) => T): T | F {
		// Under a broken object the key is not known to be absent: the reader gives its stub.
		if (this.#value === undefined && !this.#problems.isReported(this.#path)) return fallback;
		return read(this);
	}

	nullable<T>(read: (value: Value) => T): T | null {
		return this.#value === null ? null : read(this);
	}

	unique<T>(
		seen: Set<unknown>,
		read: (value: Value) => T,
		keyOf: (value: T) => unknown = (value) => value,
	): T {
		const before = this.#problems.failures;
		const value = read(this);
		if (this.#problems.failures !== before) return value;
		const key = keyOf(value);
		if (seen.has(key)) this.fail('is a duplicate');
		seen.add(key);
		return value;
	}

	fail(message: string): void {
		this.#problems.fail(this.#path, message);
	}

	/** Reports the keys nobody read: of this object first, then of the objects read below it. */
	unknownKeys(): void {
		// An object nobody looked into has no children and is not judged.
		if (isRecord(this.#value) && this.#children.size > 0)
			for (const name of Object.keys(this.#value))
				if (!this.#children.has(`.${name}`))
					this.#problems.fail(`${this.#path}.${name}`, 'is not a known key');
		for (const child of this.#children.values()) child.unknownKeys();
	}

	#object(): Row | null {
		return isRecord(this.#value) ? this.#value : this.#wrong('must be an object', null);
	}

	#child(suffix: string, value: unknown): JsonValue {
		const known = this.#children.get(suffix);
		if (known !== undefined) return known;
		const child = new JsonValue(this.#problems, this.#path + suffix, value);
		this.#children.set(suffix, child);
		return child;
	}

	#wrong<T>(message: string, stub: T): T {
		this.#problems.wrong(this.#path, message);
		return stub;
	}
}
