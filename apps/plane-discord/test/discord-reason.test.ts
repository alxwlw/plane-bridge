import { describe, expect, test } from 'bun:test';
import { DiscordApiError, type DiscordReason } from '../src/discord/rest.ts';

describe('DiscordApiError.reason', () => {
	const cases: [number, number | null, DiscordReason][] = [
		[0, null, 'no_answer'],
		[500, null, 'no_answer'],
		[503, 10003, 'no_answer'],
		[500, 10015, 'no_answer'],
		[429, null, 'busy'],
		[429, 10003, 'busy'],
		[404, 10003, 'no_channel'],
		[400, 10003, 'no_channel'],
		[404, 10015, 'no_webhook'],
		[400, 10015, 'no_webhook'],
		[403, 50007, 'dm_closed'],
		[403, null, 'no_access'],
		[403, 50013, 'no_access'],
		[403, 50001, 'no_access'],
		[400, 50001, 'no_access'],
		[404, null, 'other'],
		[404, 10008, 'other'],
		[400, 50035, 'other'],
		[401, null, 'other'],
	];

	test.each(cases)('status %p, code %p → %p', (status, code, reason) => {
		expect(new DiscordApiError(status, 'POST', '/channels/c1/messages', code).reason).toBe(reason);
	});
});
