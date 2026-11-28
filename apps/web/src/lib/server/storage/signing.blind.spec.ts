import { describe, expect, it } from 'vitest';
import { StorageError } from './driver.ts';
import { signUrl, verifyUrl } from './signing.ts';

const secret = Buffer.from('s'.repeat(32));
const KEY = 'att/01JABCDEFGHJKMNPQRSTVWXYZ0';
const NOW = Date.UTC(2026, 0, 1);

function sign(o: Partial<Parameters<typeof signUrl>[1]> = {}) {
	return signUrl(secret, {
		method: 'PUT',
		key: KEY,
		expiresAt: NOW + 60_000,
		params: { size: '5', sha256: 'a'.repeat(64) },
		...o
	});
}
const search = (url: string) => new URL(url, 'http://x').searchParams;
const status = (fn: () => unknown) => {
	try {
		fn();
	} catch (e) {
		expect(e).toBeInstanceOf(StorageError);
		return (e as StorageError).status;
	}
	return null;
};

describe('signed urls', () => {
	it('verifies an untouched url; the url is origin-relative under /api/storage/local/', () => {
		const url = sign();
		expect(url.startsWith(`/api/storage/local/${KEY}?`)).toBe(true);
		expect(verifyUrl(secret, 'PUT', KEY, search(url), NOW)).toMatchObject({
			size: '5',
			sha256: 'a'.repeat(64)
		});
	});

	it('param order does not matter', () => {
		const q = search(sign());
		const reversed = new URLSearchParams([...q.entries()].reverse());
		expect(status(() => verifyUrl(secret, 'PUT', KEY, reversed, NOW))).toBeNull();
	});

	it('any change to a param, the method, the key, the secret, the exp or the sig is a 403', () => {
		const url = sign();
		const tampered = (name: string, value: string | null) => {
			const q = search(url);
			if (value === null) q.delete(name);
			else q.set(name, value);
			return q;
		};
		const verify = (q: URLSearchParams, method = 'PUT', key = KEY, s = secret) =>
			status(() => verifyUrl(s, method, key, q, NOW));
		const cases: Array<[string, number | null]> = [
			['size', verify(tampered('size', '6'))],
			['sha256', verify(tampered('sha256', 'b'.repeat(64)))],
			['sha256 removed', verify(tampered('sha256', null))],
			['extra param', verify(tampered('extra', '1'))],
			['exp', verify(tampered('exp', String(NOW + 9e9)))],
			['sig', verify(tampered('sig', 'AAAA'))],
			['sig missing', verify(tampered('sig', null))],
			['exp missing', verify(tampered('exp', null))],
			['method', verify(search(url), 'GET')],
			['key', verify(search(url), 'PUT', KEY.replace(/0$/, '1'))],
			['secret', verify(search(url), 'PUT', KEY, Buffer.from('t'.repeat(32)))]
		];
		for (const [name, code] of cases) expect(code, name).toBe(403);
	});

	it('download params filename and type are signed', () => {
		const url = sign({ method: 'GET', params: { filename: 'a.txt', type: 'text/plain' } });
		expect(status(() => verifyUrl(secret, 'GET', KEY, search(url), NOW))).toBeNull();
		for (const [name, value] of [
			['filename', 'b.txt'],
			['type', 'text/html']
		]) {
			const q = search(url);
			q.set(name, value);
			expect(
				status(() => verifyUrl(secret, 'GET', KEY, q, NOW)),
				name
			).toBe(403);
		}
	});

	it('expiry: valid through exp, 403 after', () => {
		const url = sign();
		expect(status(() => verifyUrl(secret, 'PUT', KEY, search(url), NOW + 60_000))).toBeNull();
		expect(status(() => verifyUrl(secret, 'PUT', KEY, search(url), NOW + 60_001))).toBe(403);
	});
});
