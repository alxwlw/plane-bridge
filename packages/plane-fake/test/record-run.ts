// What the tests of the recorder start a run with: time of their own, the applications and `record` over the stand-in.
import { basename, resolve } from 'node:path';

import type { PlaneHttp } from '@alxwlw/plane-app/http';

import { type App, loadApps, record } from '../scripts/record.ts';
import type { Scenario, Tape } from '../src/index.ts';
import { ADDRESS, KEY, type LivePlane, SLUG } from './live-plane.ts';

export const apps = await loadApps(resolve(import.meta.dir, '../../..'));

/** Time that passes only while somebody sleeps. */
export function clock() {
	let at = 0;
	const slept: number[] = [];
	return {
		slept,
		now: () => at,
		sleep: (ms: number) => {
			slept.push(ms);
			at += ms;
			return Promise.resolve();
		},
	};
}

type Options = Partial<Parameters<typeof record>[0]>;

export async function run(plane: LivePlane, over: Options = {}) {
	const lines: string[] = [];
	const tapes = new Map<string, Tape>();
	const kept = new Map<string, Tape>();
	const code = await record({
		apps,
		plane: { url: ADDRESS, workspace: SLUG, key: KEY },
		fetch: plane.fetch,
		write: (file, tape) => tapes.set(file, JSON.parse(JSON.stringify(tape)) as Tape),
		keep: (file, tape) => {
			const to = `/kept/${basename(file)}`;
			kept.set(to, JSON.parse(JSON.stringify(tape)) as Tape);
			return to;
		},
		print: (line) => lines.push(line),
		stop: new AbortController().signal,
		clock: clock(),
		...over,
	});
	return { code, lines, tapes, kept };
}

/** An application with these scenarios, whose client is the transport itself. */
export const appOf = (...scenarios: Scenario<PlaneHttp>[]): App => ({
	client: (http) => http,
	sets: [{ dir: 'recordings', scenarios: scenarios as Scenario<unknown>[] }],
});
