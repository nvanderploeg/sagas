import { describe, expect, it } from 'vitest';
import { gate } from '#lib/server/auth/access.ts';
import { crossSiteFormRefusal } from '#lib/server/auth/csrf.ts';

describe('storage paths and auth', () => {
	it('the signed endpoint needs no session, /api/storage still does', () => {
		expect(gate('/api/storage/local/att/01JABCDEFGHJKMNPQRSTVWXYZ0', { signedIn: false })).toBe(
			'pass'
		);
		expect(gate('/api/storage', { signedIn: false })).toBe('unauthorized');
		expect(gate('/api/storage', { signedIn: true })).toBe('pass');
	});

	it('a cross-origin PUT with a form-like content type reaches the signed endpoint but not /api/storage', () => {
		const put = (path: string) =>
			new Request(`https://sagas.test${path}`, {
				method: 'PUT',
				headers: { 'content-type': 'text/plain', origin: 'https://evil.test' },
				body: 'x'
			});
		const local = '/api/storage/local/att/01JABCDEFGHJKMNPQRSTVWXYZ0';
		expect(crossSiteFormRefusal(put(local), 'https://sagas.test', local)).toBeNull();
		expect(
			crossSiteFormRefusal(put('/api/storage'), 'https://sagas.test', '/api/storage')?.status
		).toBe(403);
	});
});
