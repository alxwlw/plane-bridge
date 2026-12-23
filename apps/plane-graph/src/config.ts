import { type Env, planeConfig, type PlaneTenant } from '@alxwlw/plane-app/config';
import type { Locale } from '@alxwlw/plane-kit/locale';

/** The default prefix of area labels. */
export const DEFAULT_AREA_PREFIX = 'area:';

export type TenantConfig = PlaneTenant & {
	workspaceId: string;
	webhookSecret: string;
	silenceHours: number;
	readKey: string;
	agentKey: string;
	locale: Locale;
	/** Labels starting with it (case-sensitive) are areas. */
	areaPrefix: string;
};
export type Config = {
	planeUrl: string;
	/** The Plane web address work-item links point to; `planeUrl` is the API and OAuth base. */
	planeWebUrl: string;
	publicUrl: string;
	dbPath: string;
	port: number;
	tenants: ReadonlyMap<string, TenantConfig>;
};

/** Read-only scopes of the Plane App (Plane oauth-scopes page); the install wizard asks for the same list. */
export const PLANE_SCOPES: readonly string[] = [
	'projects:read',
	'projects.work_items:read',
	'projects.work_items.relations:read',
	'projects.states:read',
	'projects.labels:read',
	'projects.modules:read',
];

/** The tenants file of plane-graph keeps the common keys flat. */
const KEYS = {
	workspace: 'workspaceSlug',
	clientId: 'clientId',
	appInstallationId: 'installationId',
};

/** Throws one Error listing every problem; messages name env vars and JSON paths, never values. */
export function loadConfig(env: Env, readFile: (path: string) => string): Config {
	const { tenants, ...config } = planeConfig(
		{ app: 'plane-graph', env, readFile, keys: KEYS },
		{
			own: (vars) => ({
				planeWebUrl: vars.url('PLANE_WEB_URL', 'PLANE_URL'),
				publicUrl: vars.url('PUBLIC_URL'),
				dbPath: vars.optional('DB') ?? '/data/plane-graph.sqlite',
			}),
			tenant: (t) => {
				const webhook = t.webhook();
				const readKey = t.env.text('READ_KEY');
				const agentKey = t.env.text('AGENT_KEY');
				// Two unset keys are equal too: READ_KEY is then already reported as missing, and `fail` says nothing.
				if (readKey === agentKey) t.env.fail('READ_KEY', 'must differ from AGENT_KEY');
				return {
					...webhook,
					readKey,
					agentKey,
					locale: t.locale(),
					areaPrefix: t.key('areaPrefix').or(DEFAULT_AREA_PREFIX, (value) => value.str()),
				};
			},
		},
	);
	return { ...config, tenants: new Map(tenants.map((tenant) => [tenant.id, tenant])) };
}
