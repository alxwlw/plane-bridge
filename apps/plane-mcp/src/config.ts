import { type Env, type EnvReader, planeConfig, type PlaneTenant } from '@alxwlw/plane-app/config';

export type Tenant = PlaneTenant & {
	/** UUID, lower case. */
	ownerId: string;
};
export type Config = {
	port: number;
	planeUrl: string;
	/** Plane web address for work-item links; `planeUrl` when not set. */
	planeWebUrl: string;
	allowedHosts: readonly string[];
	tenants: readonly Tenant[];
};

/** The scopes the Plane App asks for, exactly these seven. */
export const PLANE_SCOPES: readonly string[] = [
	'projects:read',
	'projects.states:read',
	'workspaces.members:read',
	'projects.work_items:read',
	'projects.work_items:write',
	'projects.work_items.comments:read',
	'projects.work_items.comments:write',
];

const HOST = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;

/** Throws one Error listing every problem; messages name env vars and JSON paths, never values. */
export const loadConfig = (env: Env, readFile: (path: string) => string): Config => {
	const workspaces = new Set<unknown>();
	return planeConfig(
		{ app: 'plane-mcp', env, readFile },
		{
			own: (vars) => ({
				planeWebUrl: vars.url('PLANE_WEB_URL', 'PLANE_URL'),
				allowedHosts: allowedHosts(vars),
			}),
			tenant: (t) => {
				// The slug the module reads too: one tenant of this app is one workspace.
				t.key('workspace').unique(workspaces, (v) => v.str());
				return { ownerId: t.key('ownerId').uuid() };
			},
		},
	);
};

/** A missing variable reads as '', which `fail` leaves unsaid. */
function allowedHosts(vars: EnvReader): string[] {
	const hosts = vars
		.text('ALLOWED_HOSTS')
		.split(',')
		.map((h) => h.trim().toLowerCase());
	if (!hosts.every((h) => HOST.test(h)))
		vars.fail('ALLOWED_HOSTS', 'must be a comma-separated list of host names without ports');
	return hosts;
}
