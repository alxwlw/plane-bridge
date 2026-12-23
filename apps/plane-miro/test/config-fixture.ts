// Adapted from apps/plane-discord/test/config-fixture.ts.
import type { Config } from '../src/config.ts';

/** The Miro team of the `acme` tenant of configOf (and of FakeMiro's boards by default). */
export const TEAM_ID = '3458764500000000001';

export const configOf = (): Config => ({
	port: 8080,
	planeUrl: 'https://plane.example.com',
	planeWebUrl: 'https://plane.example.com',
	publicUrl: 'https://plane-miro.example.com',
	dbPath: ':memory:',
	miro: { clientId: '3458764500000000099', clientSecret: 'miro-sec' },
	tenants: [
		{
			id: 'acme',
			workspace: 'example-ws',
			workspaceId: '00000000-0000-4000-8000-000000000001',
			auth: { clientId: 'client&id', clientSecret: 'sec', appInstallationId: 'inst' },
			webhookSecret: 'hook',
			miroTeamId: TEAM_ID,
			embed: true,
			keepSource: true,
			silenceHours: 72,
			hiddenProjects: [],
			locale: 'ru',
		},
	],
});

/** Full valid env for the `acme` and `beta` tenants; PLANE_MIRO_DB is left unset on purpose. */
export const env = (): Record<string, string> => ({
	PLANE_MIRO_PLANE_URL: 'https://plane.example.com/',
	PLANE_MIRO_PUBLIC_URL: 'https://plane-miro.example.com',
	PLANE_MIRO_MIRO_CLIENT_ID: '3458764500000000099',
	PLANE_MIRO_MIRO_CLIENT_SECRET: 'miro-secret',
	PLANE_MIRO_ACME_PLANE_SECRET: 'acme-plane-secret',
	PLANE_MIRO_ACME_WEBHOOK_SECRET: 'acme-webhook-secret',
	PLANE_MIRO_BETA_PLANE_SECRET: 'beta-plane-secret',
	PLANE_MIRO_BETA_WEBHOOK_SECRET: 'beta-webhook-secret',
});

/** A readFile that ignores the path and returns the given file content. */
export const read = (file: string) => (): string => file;
