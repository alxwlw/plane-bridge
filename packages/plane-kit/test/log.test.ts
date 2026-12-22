import { describeError, failure, jsonLog } from '@alxwlw/plane-kit/log';
import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { dirname, join } from 'node:path';
import process from 'node:process';

describe('jsonLog', () => {
	test('одна JSON-строка на запись: ts первым, поля записи следом, level сохраняется', () => {
		const lines: string[] = [];
		const log = jsonLog(
			(line) => lines.push(line),
			() => new Date('2026-10-22T12:00:00.000Z'),
		);
		log({ event: 'plane.rejected', level: 'error', reason: 'bad_signature', tenant: 'initech' });
		log({ event: 'plane.accepted', ms: 3, note: undefined });
		expect(lines).toEqual([
			'{"ts":"2026-10-22T12:00:00.000Z","event":"plane.rejected","level":"error","reason":"bad_signature","tenant":"initech"}',
			'{"ts":"2026-10-22T12:00:00.000Z","event":"plane.accepted","ms":3}',
		]);
	});

	test('по умолчанию пишет строку в stdout', () => {
		const written: string[] = [];
		const original = process.stdout.write;
		process.stdout.write = ((chunk: string) => {
			written.push(chunk);
			return true;
		}) as typeof process.stdout.write;
		try {
			jsonLog()({ event: 'x' });
		} finally {
			process.stdout.write = original;
		}
		expect(written).toHaveLength(1);
		expect(written[0]!.endsWith('\n')).toBe(true);
		expect(JSON.parse(written[0]!)).toMatchObject({ event: 'x' });
		expect(Date.now() - Date.parse(JSON.parse(written[0]!).ts)).toBeLessThan(60_000);
	});

	test('сбой записи не пробрасывается', () => {
		const lines: string[] = [];
		const log = jsonLog((line) => {
			lines.push(line);
			throw new Error('EPIPE');
		});
		expect(() => log({ event: 'first' })).not.toThrow();
		expect(() => log({ event: 'second' })).not.toThrow();
		expect(lines.map((line) => JSON.parse(line).event)).toEqual(['first', 'second']);
	});
});

const HERE = /^test\/log\.test\.ts:\d+$/;

function thrown(error: Error): Error {
	try {
		throw error;
	} catch (caught) {
		return caught as Error;
	}
}

/** An error the engine recorded no location on, with the given stack: its name is Error, its message is empty. */
const handmade = (stack: string): Error =>
	Object.assign(Object.create(Error.prototype) as Error, { stack });

/** The line of this file that calls it. */
function here(): number {
	const caller = new Error().stack!.split('\n')[2]!;
	return Number(/:(\d+):\d+\)?$/.exec(caller)![1]);
}

describe('failure', () => {
	test('names the class and the place, never the message', () => {
		const result = failure(thrown(new TypeError('secret text')));
		expect(result).toStrictEqual({ error: 'TypeError', at: expect.stringMatching(HERE) });
		expect(JSON.stringify(result)).not.toContain('secret');
	});

	test('the line is the one the error was made on', () => {
		const error = new Error('x');
		const next = here();
		expect(failure(error).at).toBe(`test/log.test.ts:${next - 1}`);
	});

	test('keeps a string code only', () => {
		expect(failure(Object.assign(new Error('x'), { code: 'SQLITE_FULL' })).code).toBe(
			'SQLITE_FULL',
		);
		const timeout = failure(new DOMException('x', 'TimeoutError'));
		expect(timeout.error).toBe('TimeoutError');
		expect(timeout).not.toHaveProperty('code');
	});

	test('a name or a code that is not one word is not repeated', () => {
		const error = Object.assign(new Error('x'), { code: 'secret code' });
		error.name = 'secret name';
		expect(failure(error)).toStrictEqual({ error: 'Error', at: expect.stringMatching(HERE) });
	});

	test('a message that looks like a frame is not the place', () => {
		const error = new Error('first\n    at secret (/tmp/token-abc.ts:1:2)');
		const next = here();
		const result = failure(error);
		expect(result.at).toBe(`test/log.test.ts:${next - 1}`);
		expect(JSON.stringify(result)).not.toContain('token-abc');
	});

	test('a message that also occurs in the class name leaves the place', () => {
		expect(failure(new TypeError('Type')).at).toMatch(HERE);
	});

	test('an empty message leaves the place', () => {
		expect(failure(new Error()).at).toMatch(HERE);
	});

	test('no place when the message was replaced after the stack was taken', () => {
		const error = new Error('first\n    at secret (/tmp/token-abc.ts:1:2)');
		expect(error.stack).toContain('token-abc');
		error.message = 'other';
		expect(failure(error)).toStrictEqual({ error: 'Error' });
	});

	test('no place when the message was cut to its first line after the stack was taken', () => {
		const error = new Error('first\n    at secret (/tmp/token-abc.ts:1:2)');
		expect(error.stack).toContain('token-abc');
		error.message = 'first';
		expect(failure(error)).toStrictEqual({ error: 'Error' });
	});

	test('no place when a cut message leaves a frame with the line and column of the real one', () => {
		const error = new Error('first');
		const [, line, column] = /:(\d+):(\d+)\)?$/m.exec(error.stack!)!;
		error.stack = `Error: first\n    at secret (/tmp/token-abc.ts:${line}:${column})`;
		expect(failure(error)).toStrictEqual({ error: 'Error' });
	});

	test('no place when a cut message leaves a frame above a frame of the runtime', () => {
		const error = Object.assign(
			handmade('Error\n    at secret (/tmp/token-abc.ts:9:9)\n    at reduce (native:1:11)'),
			{
				line: 1,
				column: 11,
			},
		);
		expect(failure(error)).toStrictEqual({ error: 'Error' });
	});

	test('no place when the stack does not start with the whole current message', () => {
		const stack = 'Error: first\n    at secret (/tmp/token-abc.ts:1:2)';
		for (const message of ['', 'fir', 'other']) {
			expect(failure(Object.assign(handmade(stack), { message }))).toStrictEqual({
				error: 'Error',
			});
		}
		expect(failure(Object.assign(handmade(stack), { message: 'first' })).at).toEndWith(
			'token-abc.ts:1',
		);
	});

	test('skips the frames of the runtime', () => {
		let caught: unknown;
		try {
			new Database(':memory:').query('select * from missing').all();
		} catch (error) {
			caught = error;
		}
		expect((caught as Error).stack).toContain('bun:sqlite:');
		expect(failure(caught)).toStrictEqual({
			error: 'SQLiteError',
			code: 'SQLITE_ERROR',
			at: expect.stringMatching(HERE),
		});
	});

	test('a frame outside the working directory is a relative path', () => {
		const file = join(dirname(process.cwd()), 'other/src/x.ts');
		expect(failure(handmade(`Error\n    at f (${file}:7:3)`)).at).toBe('../other/src/x.ts:7');
	});

	test('a directory with spaces and parentheses is kept whole', () => {
		const file = join(process.cwd(), 'my (old) dir/x.ts');
		for (const frame of [`at f (${file}:7:3)`, `at ${file}:7:3`, `at async ${file}:7:3`]) {
			expect(failure(handmade(`Error\n    ${frame}`)).at).toBe('my (old) dir/x.ts:7');
		}
	});

	test('a stack with no frame of a file has no place', () => {
		expect(
			failure(handmade('Error\n    at parse (unknown)\n    at reduce (native:1:11)')),
		).toStrictEqual({
			error: 'Error',
		});
	});

	test('an error without a stack has no place', () => {
		const error = new Error('x');
		error.stack = undefined;
		expect(failure(error)).toStrictEqual({ error: 'Error' });
	});

	test('anything that is not an Error is unknown', () => {
		for (const value of ['secret', undefined, { name: 'E', message: 'secret' }]) {
			expect(failure(value)).toStrictEqual({ error: 'unknown' });
		}
	});

	test('never throws', () => {
		for (const key of ['name', 'stack']) {
			const error = new Error('x');
			Object.defineProperty(error, key, {
				get() {
					throw new Error('boom');
				},
			});
			expect(failure(error)).toStrictEqual({ error: 'unknown' });
		}
	});
});

describe('describeError', () => {
	test('names the error class and message', () => {
		expect(describeError(new TypeError('x'))).toBe('TypeError: x');
	});

	test('anything that is not an Error is unknown error', () => {
		expect(describeError(42)).toBe('unknown error');
		expect(describeError({ name: 'E', message: 'm' })).toBe('unknown error');
	});

	test('a throwing getter is unknown error', () => {
		const err = new Error('x');
		Object.defineProperty(err, 'message', {
			get() {
				throw new Error('boom');
			},
		});
		expect(describeError(err)).toBe('unknown error');
	});
});
