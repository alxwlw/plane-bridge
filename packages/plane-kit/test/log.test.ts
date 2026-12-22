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

	test('сбой часов не пробрасывается', () => {
		const log = jsonLog(
			() => {},
			() => {
				throw new Error('clock');
			},
		);
		expect(() => log({ event: 'x' })).not.toThrow();
	});

	test('несериализуемая запись не пробрасывается, следующая пишется', () => {
		const lines: string[] = [];
		const log = jsonLog((line) => lines.push(line));
		expect(() => log({ event: 'first', n: 1n as unknown as number })).not.toThrow();
		log({ event: 'second' });
		expect(lines.map((line) => JSON.parse(line).event)).toEqual(['second']);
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

/** An error with the given stack and recorded location: its name is Error, its message is empty. */
function handmade(
	stack: string,
	sourceURL: string | undefined,
	line: number,
	column: number,
): Error {
	return Object.assign(Object.create(Error.prototype) as Error, { stack, sourceURL, line, column });
}

/** A stack with a frame taken from text that carries the recorded location: only other checks reject it. */
const forged = (head: string): Error =>
	handmade(`${head}    at secret (/tmp/token-abc.ts:1:2)`, '/tmp/token-abc.ts', 1, 2);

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

	test('a name longer than a word may be is not repeated', () => {
		const error = new Error('x');
		error.name = 'A'.repeat(65);
		expect(failure(error).error).toBe('Error');
		error.name = 'A'.repeat(64);
		expect(failure(error).error).toBe('A'.repeat(64));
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
		const stack = 'Error\n    at secret (/tmp/token-abc.ts:9:9)\n    at reduce (native:1:11)';
		expect(failure(handmade(stack, undefined, 1, 11))).toStrictEqual({ error: 'Error' });
	});

	test('no place when the frame differs from the recorded location in the column only', () => {
		const stack = 'Error\n    at secret (/tmp/token-abc.ts:9:2)';
		expect(failure(handmade(stack, '/tmp/token-abc.ts', 9, 9))).toStrictEqual({ error: 'Error' });
	});

	test('no place when the engine recorded no location', () => {
		const error = Object.assign(Object.create(Error.prototype) as Error, {
			message: 'first',
			stack: 'Error: first\n    at secret (/tmp/token-abc.ts:1:2)',
		});
		expect(failure(error)).toStrictEqual({ error: 'Error' });
	});

	test('a line that is not a frame is not the place', () => {
		const stack = 'Error\ndetail /tmp/token-abc.ts:1:2';
		expect(failure(handmade(stack, '/tmp/token-abc.ts', 1, 2))).toStrictEqual({ error: 'Error' });
	});

	test('no place when the stack does not start with the whole current message', () => {
		for (const message of ['', 'fir', 'other']) {
			const error = Object.assign(forged('Error: first\n'), { message });
			expect(failure(error)).toStrictEqual({ error: 'Error' });
		}
		const whole = Object.assign(forged('Error: first\n'), { message: 'first' });
		expect(failure(whole).at).toEndWith('token-abc.ts:1');
	});

	test('no place when the name and message are only further down the stack', () => {
		const error = handmade(
			'Other\n    at secret (/tmp/token-abc.ts:1:2)\nError\n',
			'/tmp/token-abc.ts',
			1,
			2,
		);
		expect(failure(error)).toStrictEqual({ error: 'Error' });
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

	test('a throw inside a builtin keeps the place of its caller', () => {
		let caught: unknown;
		try {
			([] as number[]).reduce((sum, n) => sum + n);
		} catch (error) {
			caught = error;
		}
		expect((caught as Error).stack).toContain('(native:');
		expect(failure(caught).at).toMatch(HERE);
	});

	test('a frame outside the working directory is a relative path', () => {
		const file = join(dirname(process.cwd()), 'other/src/x.ts');
		const error = handmade(`Error\n    at f (${file}:7:3)`, file, 7, 3);
		expect(failure(error).at).toBe('../other/src/x.ts:7');
	});

	test('a directory with spaces and parentheses is kept whole', () => {
		const file = join(process.cwd(), 'my (old) dir/x.ts');
		for (const frame of [`at f (${file}:7:3)`, `at ${file}:7:3`, `at async ${file}:7:3`]) {
			const error = handmade(`Error\n    ${frame}`, file, 7, 3);
			expect(failure(error).at).toBe('my (old) dir/x.ts:7');
		}
	});

	test('a stack with no frame of a file has no place', () => {
		const stack = 'Error\n    at reduce (native:1:11)\n    at parse (unknown)';
		expect(failure(handmade(stack, undefined, 1, 11))).toStrictEqual({ error: 'Error' });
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
