import { describe, expect, test } from 'bun:test';

import { isHidden } from '../src/visibility.ts';
import { ID, tenantOf } from './notify-world.ts';

const [A, B, C] = [ID(1), ID(2), ID(3)];

describe('isHidden', () => {
	test('hiddenProjects сильнее projects', () => {
		const tenant = { ...tenantOf([]), projects: [A, B], hiddenProjects: [A] };
		expect([A, B, C].map((id) => isHidden(tenant, id))).toEqual([true, false, true]);
	});

	test('projects null — видно всё, кроме hiddenProjects', () => {
		const tenant = { ...tenantOf([]), projects: null, hiddenProjects: [A] };
		expect([A, B, C].map((id) => isHidden(tenant, id))).toEqual([true, false, false]);
	});
});
