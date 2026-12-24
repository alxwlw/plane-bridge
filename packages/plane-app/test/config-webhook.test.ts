import { describe, expect, test } from 'bun:test';

import type { TenantReader } from '../src/config.ts';
import { ACME, BETA, errorOf, load, LOWER, UPPER } from './config-helpers.ts';

describe('common keys', () => {
	describe('webhook', () => {
		const env = {
			PLANE_DEMO_ACME_WEBHOOK_SECRET: 'acme-hook',
			PLANE_DEMO_BETA_WEBHOOK_SECRET: 'b',
		};
		const tenant = (t: TenantReader) => t.webhook();
		const hooked = { ...ACME, workspaceId: UPPER };

		test('workspaceId in lower case, its own secret, 72 hours of silence', () => {
			expect(load({ env, tenants: [hooked], tenant }).tenants[0]).toMatchObject({
				workspaceId: LOWER,
				webhookSecret: 'acme-hook',
				silenceHours: 72,
			});
		});

		test('workspaceId is a UUID', () => {
			for (const workspaceId of ['placeholder', `${LOWER}0`, 5, undefined])
				expect(errorOf({ env, tenants: [{ ...ACME, workspaceId }], tenant })).toBe(
					'plane-demo: tenants[0].workspaceId must be a UUID',
				);
		});

		test('silenceHours is an integer 1..720', () => {
			for (const silenceHours of [1, 720])
				expect(
					load({ env, tenants: [{ ...hooked, silenceHours }], tenant }).tenants[0],
				).toMatchObject({ silenceHours });
			for (const silenceHours of [0, 721, 1.5, '5', null])
				expect(errorOf({ env, tenants: [{ ...hooked, silenceHours }], tenant })).toBe(
					'plane-demo: tenants[0].silenceHours must be an integer 1..720',
				);
		});

		test('PLANE_SECRET does not stand in for WEBHOOK_SECRET', () => {
			expect(errorOf({ tenants: [hooked], tenant })).toBe(
				'plane-demo: missing env PLANE_DEMO_ACME_WEBHOOK_SECRET',
			);
		});

		test('one workspaceId in two cases is a duplicate, within one call only', () => {
			const twice = [hooked, { ...BETA, workspaceId: LOWER }];
			expect(errorOf({ env, tenants: twice, tenant })).toBe(
				'plane-demo: tenants[1].workspaceId is a duplicate',
			);
			// Both sets of seen values start empty in the next call.
			expect(load({ env, tenants: [hooked], tenant }).tenants).toHaveLength(1);
			expect(load({ env, tenants: [hooked], tenant }).tenants).toHaveLength(1);
		});

		test('webhook: a repeated workspaceId is a duplicate by default', () => {
			const twice = [hooked, { ...BETA, workspaceId: UPPER }];
			for (const read of [tenant, (t: TenantReader) => t.webhook({ sharedWorkspace: false })])
				expect(errorOf({ env, tenants: twice, tenant: read })).toBe(
					'plane-demo: tenants[1].workspaceId is a duplicate',
				);
		});

		test('webhook({ sharedWorkspace: true }): two tenants may name one workspace', () => {
			const shared = (t: TenantReader) => t.webhook({ sharedWorkspace: true });
			const twice = [hooked, { ...BETA, workspaceId: LOWER }];
			expect(load({ env, tenants: twice, tenant: shared }).tenants).toMatchObject([
				{ id: 'acme', workspaceId: LOWER },
				{ id: 'beta', workspaceId: LOWER },
			]);
			expect(errorOf({ env, tenants: [{ ...ACME, workspaceId: 'x' }], tenant: shared })).toBe(
				'plane-demo: tenants[0].workspaceId must be a UUID',
			);
		});
	});
});
