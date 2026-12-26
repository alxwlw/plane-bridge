import { PlaneApiError } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import { spy } from '../src/index.ts';

class Base {
	readonly #name: string;

	constructor(name: string) {
		this.#name = name;
	}

	async greet(to: string): Promise<string> {
		return `${this.#name} greets ${to}`;
	}

	async name(): Promise<string> {
		return this.#name;
	}

	get shout(): string {
		return this.#name.toUpperCase();
	}
}

class Loud extends Base {
	override async greet(to: string): Promise<string> {
		return (await super.greet(to)).toUpperCase();
	}
}

describe('spy', () => {
	test('calls are journalled once, an override included', async () => {
		const client = new Loud('bot');
		const { calls } = spy(client);
		expect(await client.greet('ada')).toBe('BOT GREETS ADA');
		await client.name();
		expect(calls).toEqual(['greet', 'name']);
		// Neither a getter, nor the constructor, nor what every object has is a method of the client.
		expect(client.shout).toBe('BOT');
		expect(client.constructor).toBe(Loud);
		expect(String(client)).toBe('[object Object]');
		expect(calls).toEqual(['greet', 'name']);
	});

	test('failNext rejects the next calls in turn', async () => {
		const client = new Loud('bot');
		const { calls, failNext } = spy(client);
		const first = new Error('first');
		failNext('name', first);
		failNext('name');
		expect(await client.greet('ada')).toBe('BOT GREETS ADA');
		expect(await client.name().catch((e: unknown) => e)).toBe(first);
		const second = await client.name().catch((e: unknown) => e);
		expect(second).toBeInstanceOf(PlaneApiError);
		expect(second).toMatchObject({ status: 500, method: 'FAKE', path: 'name' });
		expect(await client.name()).toBe('bot');
		expect(calls).toEqual(['greet', 'name', 'name', 'name']);
	});

	test('a method taken through a Proxy still works', async () => {
		const client = new Loud('bot');
		const { calls } = spy(client);
		const proxy = new Proxy(client, {});
		expect(await proxy.greet('ada')).toBe('BOT GREETS ADA');
		const { name } = client;
		expect(await name()).toBe('bot');
		expect(calls).toEqual(['greet', 'name']);
	});
});
