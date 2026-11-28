import { describe, expect, it } from 'vitest';
import { newKey, parseKey, ulid } from './keys.ts';

const seeded = () => {
	let n = 0;
	return () => (n++ * 0.137) % 1;
};

describe('keys', () => {
	it('builds prefix + ULID deterministically from injected now/random, later now sorts later', () => {
		const now = Date.UTC(2026, 0, 1);
		const a = ulid(now, seeded());
		expect(a).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
		expect(ulid(now, seeded())).toBe(a);
		expect(ulid(now + 1, seeded()) > a).toBe(true);
		expect(ulid(now, () => 0.9).slice(0, 10)).toBe(a.slice(0, 10));
		expect(newKey('att/', now, seeded())).toBe(`att/${a}`);
	});

	it('parseKey accepts prefix+ULID and rejects anything that could escape the shard layout', () => {
		const id = ulid(Date.UTC(2026, 0, 1), seeded());
		expect(parseKey(id)).toEqual({ prefix: '', ulid: id });
		expect(parseKey(`att/${id}`)).toEqual({ prefix: 'att/', ulid: id });
		for (const bad of [
			`../${id}`,
			`a/b/${id}`,
			`/${id}x`,
			`att/${id}x`,
			`att/${id.slice(1)}`,
			`att/${id.replace(/^./, 'U')}`,
			'',
			'att/..'
		]) {
			expect(parseKey(bad), bad).toBeNull();
		}
	});
});
