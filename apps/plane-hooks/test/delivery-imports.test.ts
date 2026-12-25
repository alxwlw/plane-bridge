import { Glob } from 'bun';
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';

const APP = join(import.meta.dir, '..');
/** The path of an `import … from`, an `export … from`, a bare `import` and an `import('…')`. */
const SPECIFIER = /(?:\bfrom|\bimport)\s*\(?\s*['"]([^'"]+)['"]/g;

/** The paths `source` imports that lead into `delivery/` past its index. */
function pastIndex(source: string): string[] {
	return [...source.matchAll(SPECIFIER)]
		.map((match) => match[1] as string)
		.filter((path) => /(^|\/)delivery\//.test(path) && !/(^|\/)delivery\/index\.ts$/.test(path));
}

describe('the boundary of src/delivery', () => {
	test('nothing outside src/delivery imports past its index', async () => {
		const files = [...new Glob('{src,scripts}/**/*.ts').scanSync(APP)]
			.filter((file) => !file.startsWith('src/delivery/'))
			.sort();
		// The scan sees both trees, nested files included.
		expect(files).toContain('src/github/rollout.ts');
		expect(files.some((file) => file.startsWith('scripts/'))).toBe(true);

		const found: string[] = [];
		for (const file of files) {
			const source = await Bun.file(join(APP, file)).text();
			found.push(...pastIndex(source).map((path) => `${file}: ${path}`));
		}
		expect(found).toEqual([]);
	});

	test('the guard sees an import past the index', () => {
		expect(pastIndex("import { syncTask } from './delivery/sync.ts';")).toEqual([
			'./delivery/sync.ts',
		]);
		expect(pastIndex("export type { DeployFact } from '../delivery/deploy.ts';")).toEqual([
			'../delivery/deploy.ts',
		]);
		expect(pastIndex("const notes = await import('../src/delivery/environment.ts');")).toEqual([
			'../src/delivery/environment.ts',
		]);
		expect(pastIndex("import './delivery/keys.ts';")).toEqual(['./delivery/keys.ts']);
		expect(pastIndex("import { createDelivery } from './delivery/index.ts';")).toEqual([]);
	});
});
