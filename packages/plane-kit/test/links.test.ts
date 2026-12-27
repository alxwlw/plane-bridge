import { describe, expect, test } from 'bun:test';
import { moduleUrl, workItemUrl } from '../src/links.ts';

describe('workItemUrl', () => {
	test('joins the web address, workspace and key without double slashes', () => {
		expect(workItemUrl('https://plane.example.com', 'example-ws', 'LAB-41')).toBe(
			'https://plane.example.com/example-ws/browse/LAB-41/',
		);
		expect(workItemUrl('https://plane.example.com//', 'example-ws', 'LAB-41')).toBe(
			'https://plane.example.com/example-ws/browse/LAB-41/',
		);
	});
	test('keeps the path of a self-hosted Plane under a prefix', () => {
		expect(workItemUrl('https://example.com/plane/', 'ws', 'K-1')).toBe(
			'https://example.com/plane/ws/browse/K-1/',
		);
	});
	test('encodes the workspace and the key', () => {
		expect(workItemUrl('https://plane.example.com', 'a/b', 'K 1')).toBe(
			'https://plane.example.com/a%2Fb/browse/K%201/',
		);
	});
});

describe('moduleUrl', () => {
	test('joins the web address, workspace, project and module without double slashes', () => {
		expect(moduleUrl('https://plane.example.com//', 'example-ws', 'p1', 'm1')).toBe(
			'https://plane.example.com/example-ws/projects/p1/modules/m1/',
		);
		expect(moduleUrl('https://example.com/plane/', 'ws', 'p1', 'm1')).toBe(
			'https://example.com/plane/ws/projects/p1/modules/m1/',
		);
	});
	test('encodes the workspace and the ids', () => {
		expect(moduleUrl('https://plane.example.com', 'a/b', 'p 1', 'm?1')).toBe(
			'https://plane.example.com/a%2Fb/projects/p%201/modules/m%3F1/',
		);
	});
});
