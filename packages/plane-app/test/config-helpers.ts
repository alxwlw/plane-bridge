import { type Env, type EnvReader, planeConfig, type TenantReader } from '../src/config.ts';

export const GOOD_ENV: Env = {
	PLANE_DEMO_PLANE_URL: 'https://plane.example.com/',
	PLANE_DEMO_ACME_PLANE_SECRET: 'acme-secret',
	PLANE_DEMO_BETA_PLANE_SECRET: 'beta-secret',
};
export const ACME = {
	id: 'acme',
	workspace: 'example-ws',
	plane: { clientId: 'cid', appInstallationId: 'placeholder' },
};
export const BETA = { ...ACME, id: 'beta', workspace: 'example-ws-two' };
export const UPPER = 'ABCDEF00-0000-4000-8000-00000000000A';
export const LOWER = 'abcdef00-0000-4000-8000-00000000000a';

type Over = {
	/** Laid over the good environment; `undefined` unsets a variable. */
	env?: Env;
	/** The value of the file's `tenants` key. */
	tenants?: unknown;
	readFile?: (path: string) => string;
	keys?: { workspace: string; clientId: string; appInstallationId: string };
	own?: (env: EnvReader) => object;
	tenant?: (tenant: TenantReader, env: EnvReader) => object;
};

export const load = (over: Over = {}) =>
	planeConfig(
		{
			app: 'plane-demo',
			env: { ...GOOD_ENV, ...over.env },
			readFile: over.readFile ?? (() => JSON.stringify({ tenants: over.tenants ?? [ACME] })),
			...(over.keys === undefined ? {} : { keys: over.keys }),
		},
		{ own: over.own ?? (() => ({})), tenant: over.tenant ?? (() => ({})) },
	);

/** The whole message of the refused config. */
export function errorOf(over: Over): string {
	try {
		load(over);
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	return 'loaded';
}
