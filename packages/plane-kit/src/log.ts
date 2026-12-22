import { isAbsolute, relative } from 'node:path';
import process from 'node:process';

/** Scalars, plus a list of flat records for the startup summary (`tenants`, whose `inputs` is a list). */
export type LogValue =
	| string
	| number
	| boolean
	| null
	| undefined
	| ReadonlyArray<Readonly<Record<string, string | number | readonly string[]>>>;
export type LogEntry = { event: string; level?: 'warn' | 'error' } & Record<string, LogValue>;
export type Log = (entry: LogEntry) => void;

/**
 * One JSON line per entry: { ts, ...entry }. Callers never pass message, description or comment text. The log never
 * throws: a line that cannot be written is dropped.
 */
export function jsonLog(
	write: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
	now: () => Date = () => new Date(),
): Log {
	return (entry) => {
		try {
			write(JSON.stringify({ ts: now().toISOString(), ...entry }));
		} catch {
			// A throwing clock, serialiser or writer must not take the caller down, and there is nowhere to report it.
		}
	};
}

/** A class name or an error code is one word: anything else could be text, so it is not logged. */
const word = (value: unknown): string | undefined =>
	typeof value === 'string' && /^[\w$]{1,64}$/.test(value) ? value : undefined;

/** The `<file>:<line>:<column>` of a frame line, or `undefined` for any other line. */
function location(frame: string): string | undefined {
	if (!frame.startsWith('    at ')) return undefined;
	// `at name (file:1:2)`, `at file:1:2` or `at async file:1:2`; a directory may hold spaces and parentheses.
	const where = frame.endsWith(')')
		? frame.slice(frame.indexOf(' (') + 2, -1)
		: frame.slice('    at '.length).replace(/^async /, '');
	return /:\d+:\d+$/.test(where) ? where : undefined;
}

/**
 * `<path>:<line>` of the first frame that names a file, the path relative to the working directory. The stack starts
 * with the message, which may quote a request and look like frames, so it is read only when it can be told apart:
 * the stack starts with exactly the current name and message, and its first located frame is the one the engine
 * recorded on the error. The first alone would pass a message cut to its first line after the stack was taken, so an
 * error with no recorded location has no place.
 */
function place(error: Error): string | undefined {
	const { stack, name, message } = error;
	const header = message ? `${name}: ${message}\n` : `${name}\n`;
	if (!stack?.startsWith(header)) return undefined;
	const frames = stack
		.slice(header.length)
		.split('\n')
		.flatMap((frame) => location(frame) ?? []);
	const { sourceURL, line, column } = error as Error & {
		sourceURL?: string;
		line?: number;
		column?: number;
	};
	// A frame of a builtin is recorded without a `sourceURL` and written as `native:<line>:<column>`.
	if (frames[0] !== `${sourceURL ?? 'native'}:${line}:${column}`) return undefined;
	const first = frames.find((frame) => isAbsolute(frame));
	return first === undefined ? undefined : relative(process.cwd(), first.replace(/:\d+$/, ''));
}

/**
 * The fields a log line gets about an error: never its message, which may quote a request. There is no `at` without a
 * stack, nor for a stack in the engine's native format (`atob@[native code]`, then `@<file>:<line>:<column>`: `atob`,
 * `crypto.subtle`, `throwIfAborted`, an aborted `fetch`), which does not start with the name and message.
 */
export function failure(error: unknown): { error: string; code?: string; at?: string } {
	try {
		if (!(error instanceof Error)) return { error: 'unknown' };
		const code = word((error as Error & { code?: unknown }).code);
		const at = place(error);
		return { error: word(error.name) ?? 'Error', ...(code && { code }), ...(at && { at }) };
	} catch {
		return { error: 'unknown' };
	}
}

/**
 * `<name>: <message>` of an error for a log line or the inbox. Plane API and GitHub API errors carry method, path and
 * status, and a Plane API request with no answer also the error's code or name; a failed Plane token request carries
 * its status. None carries a response body; anything that is not an Error is `unknown error`.
 */
export function describeError(err: unknown): string {
	try {
		return err instanceof Error ? `${err.name}: ${err.message}` : 'unknown error';
	} catch {
		return 'unknown error';
	}
}
