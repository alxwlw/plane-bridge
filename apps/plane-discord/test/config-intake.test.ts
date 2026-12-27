// The `createIn` setting and the scopes that follow from it.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

import { loadConfig, PLANE_SCOPES, scopesOf, usesIntake } from '../src/config.ts';

const EXAMPLE = readFileSync(new URL('../tenants.example.json', import.meta.url), 'utf8');
const ENV: Record<string, string> = {
	PLANE_DISCORD_PLANE_URL: 'https://plane.example.com',
	PLANE_DISCORD_PUBLIC_URL: 'https://plane-discord.example.com',
	PLANE_DISCORD_DISCORD_APPLICATION_ID: '555555555555555555',
	PLANE_DISCORD_DISCORD_PUBLIC_KEY: 'ab'.repeat(32),
	PLANE_DISCORD_DISCORD_BOT_TOKEN: 'bot-token-value',
	PLANE_DISCORD_ACME_PLANE_SECRET: 'client-secret-value',
	PLANE_DISCORD_ACME_WEBHOOK_SECRET: 'webhook-secret-value',
};
const PROJECT = '00000000-0000-4000-8000-000000000003';
const BASE_SCOPES = [
	'projects:read',
	'projects.work_items:read',
	'projects.work_items:write',
	'projects.work_items.comments:read',
	'projects.work_items.comments:write',
	'projects.states:read',
	'projects.members:read',
	'projects.modules:read',
	'workspaces.members:read',
	'agents.runs:read',
	'agents.runs:write',
	'agents.run_activities:read',
	'agents.run_activities:write',
];
const INTAKE_SCOPES = ['projects.intakes:read', 'projects.intakes:write'];

/** The example tenant with `createIn` of its own and of two channels; `undefined` leaves a key out. */
function fileOf(own?: unknown, first?: unknown, second?: unknown): string {
	const file = JSON.parse(EXAMPLE) as { tenants: Array<Record<string, unknown>> };
	const tenant = file.tenants[0]!;
	tenant.createIn = own;
	tenant.channels = [
		{ channelId: '333333333333333333', projectId: PROJECT, createIn: first },
		{ channelId: '333333333333333334', projectId: PROJECT, createIn: second },
	];
	return JSON.stringify(file);
}
const load = (file: string) => loadConfig(ENV, () => file).tenants[0]!;
const createIns = (tenant: ReturnType<typeof load>) => [
	tenant.createIn,
	...tenant.channels.map((c) => c.createIn),
];

describe('createIn', () => {
	test('not named: everything is filed into the project, and the scopes are the thirteen', () => {
		const tenant = load(fileOf());
		expect(createIns(tenant)).toEqual(['project', 'project', 'project']);
		expect(usesIntake(tenant)).toBe(false);
		expect(PLANE_SCOPES).toEqual(BASE_SCOPES);
		expect(scopesOf(tenant)).toEqual(BASE_SCOPES);
	});

	test('a channel without the key takes that of the tenant; one with its own keeps it', () => {
		const tenant = load(fileOf('intake', undefined, 'project'));
		expect(createIns(tenant)).toEqual(['intake', 'intake', 'project']);
		expect(usesIntake(tenant)).toBe(true);
	});

	test('the tenant alone on Intake uses it: a channel without a project files by it', () => {
		const tenant = load(fileOf('intake', 'project', 'project'));
		expect(usesIntake(tenant)).toBe(true);
		expect(scopesOf(tenant)).toEqual([...BASE_SCOPES, ...INTAKE_SCOPES]);
	});

	test('one channel on Intake is enough: the two Intake scopes follow the thirteen', () => {
		const tenant = load(fileOf(undefined, undefined, 'intake'));
		expect(createIns(tenant)).toEqual(['project', 'project', 'intake']);
		expect(usesIntake(tenant)).toBe(true);
		expect(scopesOf(tenant)).toEqual([...BASE_SCOPES, ...INTAKE_SCOPES]);
	});

	test('any other value is refused by its path, and is not repeated', () => {
		const errorOf = (file: string): string => {
			try {
				load(file);
			} catch (error) {
				return (error as Error).message;
			}
			throw new Error('expected loadConfig to throw');
		};
		expect(errorOf(fileOf('inbox', 'inbox'))).toBe(
			'plane-discord: tenants[0].createIn must be one of project, intake; ' +
				'tenants[0].channels[0].createIn must be one of project, intake',
		);
		expect(errorOf(fileOf(null))).toBe(
			'plane-discord: tenants[0].createIn must be one of project, intake',
		);
	});
});
