import { expect, test } from 'bun:test';

import { readBounded } from '../src/body.ts';

const bytes = (text: string) => new TextEncoder().encode(text);

/** A body without content-length; `cancelled` tells whether the reader dropped the stream. */
function streamed(chunks: string[], headers: Record<string, string> = {}) {
	const state = { cancelled: false };
	let next = 0;
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			const chunk = chunks[next++];
			if (chunk === undefined) controller.close();
			else controller.enqueue(bytes(chunk));
		},
		cancel() {
			state.cancelled = true;
		},
	});
	return { req: new Request('http://x/', { method: 'POST', body, headers }), state };
}

test('тело из нескольких кусков собирается целиком и по порядку', async () => {
	const { req } = streamed(['ab', 'cde', 'f']);
	expect(await readBounded(req, 100)).toEqual(bytes('abcdef'));
});

test('тело ровно max принято, на байт больше — null', async () => {
	const fits = streamed(['abcde', 'fghij']);
	expect(await readBounded(fits.req, 10)).toEqual(bytes('abcdefghij'));
	expect(fits.state.cancelled).toBe(false);

	const larger = streamed(['abcde', 'fghij', 'k', 'l']);
	expect(await readBounded(larger.req, 10)).toBeNull();
	expect(larger.state.cancelled).toBe(true);
});

test('объявленный content-length больше max → null, тело не прочитано', async () => {
	const req = new Request('http://x/', {
		method: 'POST',
		body: 'a',
		headers: { 'content-length': '11' },
	});
	expect(await readBounded(req, 10)).toBeNull();
	expect(req.bodyUsed).toBe(false);
});

test('content-length не число → тело читается потоком', async () => {
	for (const declared of ['abc', 'Infinity']) {
		const { req } = streamed(['abc'], { 'content-length': declared });
		expect(req.headers.get('content-length')).toBe(declared);
		expect(await readBounded(req, 10)).toEqual(bytes('abc'));
	}
});

test('запрос без тела → пустой массив', async () => {
	expect(await readBounded(new Request('http://x/'), 10)).toEqual(new Uint8Array());
});
