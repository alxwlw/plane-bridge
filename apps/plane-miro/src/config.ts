import { type Env, planeConfig, type PlaneTenant } from '@alxwlw/plane-app/config';
import type { Locale } from '@alxwlw/plane-kit/locale';

export type Tenant = PlaneTenant & {
	workspaceId: string;
	webhookSecret: string;
	miroTeamId: string;
	/** Enabled per tenant: an Embed block of the card's place goes into the work item description. */
	embed: boolean;
	/** true: the source item stays and the card goes next to it (design §3.1, probe 2026-10-26). */
	keepSource: boolean;
	silenceHours: number;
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
