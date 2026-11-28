import { createHmac, timingSafeEqual } from 'node:crypto';
import { StorageError } from './driver.ts';

export const LOCAL_PATH = '/api/storage/local/';

function canonical(
	method: string,
	key: string,
	expiresAt: number,
	params: Record<string, string>
): string {
	const pairs = Object.keys(params)
		.sort()
		.map((name) => `${encodeURIComponent(name)}=${encodeURIComponent(params[name])}`);
	return [method, key, String(expiresAt), ...pairs].join('\n');
}

function mac(secret: Buffer, content: string): Buffer {
	return createHmac('sha256', secret).update(content).digest();
}

export function signUrl(
	secret: Buffer,
	o: { method: 'PUT' | 'GET'; key: string; expiresAt: number; params: Record<string, string> }
): string {
	const sig = mac(secret, canonical(o.method, o.key, o.expiresAt, o.params)).toString('base64url');
	const query = new URLSearchParams(o.params);
	query.set('exp', String(o.expiresAt));
	query.set('sig', sig);
	const path = o.key.split('/').map(encodeURIComponent).join('/');
	return `${LOCAL_PATH}${path}?${query.toString()}`;
}

export function verifyUrl(
	secret: Buffer,
	method: string,
	key: string,
	search: URLSearchParams,
	now: number
): Record<string, string> {
	const sig = search.get('sig');
	const exp = search.get('exp');
	if (!sig || !exp || !/^\d+$/.test(exp)) throw new StorageError(403, 'Bad storage signature');
	const params: Record<string, string> = {};
	for (const [name, value] of search) {
		if (name !== 'sig' && name !== 'exp') params[name] = value;
	}
	const expiresAt = Number(exp);
	const expected = mac(secret, canonical(method, key, expiresAt, params));
	const given = Buffer.from(sig, 'base64url');
	if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
		throw new StorageError(403, 'Bad storage signature');
	}
	if (now > expiresAt) throw new StorageError(403, 'Storage URL expired');
	return params;
}
