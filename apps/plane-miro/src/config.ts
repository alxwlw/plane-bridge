import {
	type Env,
	planeConfig,
	type PlaneTenant,
	type WebhookKeys,
} from '@alxwlw/plane-app/config';
import type { Locale } from '@alxwlw/plane-kit/locale';

/** The 10 scopes of the Plane App registration (Global Constraints), sent space-separated as `scope`. */
export const PLANE_SCOPES: readonly string[] = [
	'projects:read',
	'projects.work_items:read',
	'projects.work_items:write',
	'projects.work_items.comments:read',
	'projects.work_items.comments:write',
	'projects.work_items.links:read',
	'projects.work_items.links:write',
	'projects.states:read',
	'projects.members:read',
	'workspaces.members:read',
];

export type Tenant = PlaneTenant &
	WebhookKeys & {
		miroTeamId: string;
		/** Enabled per tenant: an Embed block of the card's place goes into the work item description. */
		embed: boolean;
		/** true: the source item stays and the card goes next to it (design §3.1, probe 2026-10-26). */
		keepSource: boolean;
		hiddenProjects: readonly string[];
		/** The language of every text the tenant sees. */
		locale: Locale;
	};
export type Config = {
	port: number;
	planeUrl: string;
	/** The Plane web address work-item links point to; `planeUrl` is the API and OAuth base. */
	planeWebUrl: string;
	publicUrl: string;
	dbPath: string;
	miro: { clientId: string; clientSecret: string };
	tenants: readonly Tenant[];
};

/** Design §10 "Probe results": a Miro comment dies with its sticker, so the source item stays by default. */
export const KEEP_SOURCE_DEFAULT = true;

const MIRO_TEAM = { re: /^\d{1,24}$/, hint: 'digits only (1-24)' };

/** Throws one Error listing every problem; messages name env vars and JSON paths, never values. */
export const loadConfig = (env: Env, readFile: (path: string) => string): Config => {
	const teams = new Set<unknown>();
	return planeConfig(
		{ app: 'plane-miro', env, readFile },
		{
			own: (vars) => ({
				planeWebUrl: vars.url('PLANE_WEB_URL', 'PLANE_URL'),
				publicUrl: vars.url('PUBLIC_URL'),
				dbPath: vars.optional('DB') ?? '/data/plane-miro.sqlite',
				miro: {
					clientId: vars.text('MIRO_CLIENT_ID'),
					clientSecret: vars.text('MIRO_CLIENT_SECRET'),
				},
			}),
			tenant: (t) => ({
				...t.webhook(),
				locale: t.locale(),
				hiddenProjects: t.hiddenProjects(),
				miroTeamId: t
					.key('miro')
					.key('teamId')
					.unique(teams, (v) => v.str(MIRO_TEAM)),
				embed: t.key('embed').bool(),
				keepSource: t.key('keepSource').or(KEEP_SOURCE_DEFAULT, (v) => v.bool()),
			}),
		},
	);
};
