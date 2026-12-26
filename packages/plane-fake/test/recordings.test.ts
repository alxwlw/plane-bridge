// The tapes as they lie in the repository, which is public: whatever put a text into one, it is found here.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';

import { Glob } from 'bun';
import { expect, test } from 'bun:test';

import { loadApps, type Take, takesOf } from '../scripts/record.ts';
import { allowed, foreign } from '../src/clean.ts';
import { rehearsed } from '../src/contract.ts';
import { readTape, sharedDir } from '../src/index.ts';

const root = resolve(import.meta.dir, '../../..');
const takes = takesOf(await loadApps(root));

/** What is wrong with the files of the directories of recordings under `base`: a line for each finding. */
async function findings(base: string, owners: readonly Take[]): Promise<string[]> {
	const found: string[] = [];
	const files = ['packages/plane-fake/recordings/**/*', 'apps/*/test/recordings/**/*'];
	for (const file of files.flatMap((glob) => [
		...new Glob(glob).scanSync({ cwd: base, dot: true }),
	])) {
		const take = owners.find((one) => one.file === join(base, file));
		const tape = take === undefined ? null : readTape(take.file);
		if (take === undefined || tape === null) found.push(`${file}: the tape of no scenario`);
		else {
			// The list comes from the scenario over the fake: what a tape says of itself allows nothing.
			const { exchanges } = await rehearsed(take.client, take.scenario);
			const texts = foreign(tape, allowed(take.scenario.given, exchanges));
			found.push(...texts.map((text) => `${file}: ${text}`));
		}
	}
	return found.toSorted();
}

test('a recording holds nothing foreign', async () => {
	expect(await findings(root, takes)).toEqual([]);
});

test('a foreign text, and a file no scenario owns, are found', async () => {
	const base = mkdtempSync(join(tmpdir(), 'plane-fake-recordings-'));
	try {
		const moved = takes.map((take) => ({ ...take, file: join(base, relative(root, take.file)) }));
		const projects = moved.find((take) => take.file.includes(relative(root, sharedDir)));
		const own = moved.find((take) => take.file.includes('/plane-hooks/'));
		if (projects === undefined || own === undefined) throw new Error('no scenario of that kind');
		const { exchanges } = await rehearsed(projects.client, projects.scenario);
		const tape = (name: string) => ({
			recorded: { edition: 'PLANE_COMMERCIAL', version: 'v4.1.0', at: '2026-12-26' },
			world: { identifier: 'ZZFAKE' },
			exchanges: exchanges.map((step) => ({ ...step, path: '/projects/', answer: [{ name }] })),
		});
		const files = {
			[projects.file]: tape('ZZFAKE'),
			[own.file]: tape('Jane Roe'),
			[join(dirname(own.file), 'of-nobody.json')]: tape('ZZFAKE'),
			[join(dirname(projects.file), 'deeper/notes.txt')]: 'Jane Roe',
		};
		for (const [file, content] of Object.entries(files)) {
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, JSON.stringify(content));
		}
		expect(await findings(base, moved)).toEqual([
			`${relative(base, own.file)}: Jane Roe`,
			'apps/plane-hooks/test/recordings/of-nobody.json: the tape of no scenario',
			'packages/plane-fake/recordings/deeper/notes.txt: the tape of no scenario',
		]);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});
