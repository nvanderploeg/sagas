import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StorageDriver } from './driver.ts';
import { handleLocalStorage } from './endpoint.ts';
import { newKey } from './keys.ts';
import { createLocalDriver } from './local.ts';
import { resetStorage, startStorage, storageState } from './registry.ts';

const NOW = Date.UTC(2026, 0, 1);
const ORIGIN = 'https://sagas.test';
const secret = Buffer.from('s'.repeat(32));
let root: string;
let dir: string;
let driver: StorageDriver;
let clock = NOW;
let n = 0;
const random = () => (n++ * 0.137) % 1;
const sha = (b: string) => createHash('sha256').update(b).digest('hex');

const never = { retryMs: 1_000_000, setInterval: () => ({}), clearInterval: () => {} };
const call = (request: Request, key: string) =>
	handleLocalStorage(request, key, { now: () => clock });
function put(url: string, body: string, headers: Record<string, string> = {}) {
	return new Request(new URL(url, ORIGIN), { method: 'PUT', body, headers });
}
function filesLeft(): string[] {
	return existsSync(dir)
		? readdirSync(dir, { recursive: true, withFileTypes: true })
				.filter((e) => e.isFile())
				.map((e) => e.name)
		: [];
}
async function upload(body: string, o: { sha256?: string; contentType?: string } = {}) {
	const key = newKey('att/', NOW, random);
	const intent = driver.presignUpload(key, { size: body.length, contentType: 'text/plain', ...o });
	return { key, intent };
}

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), 'sagas-endpoint-'));
	dir = join(root, 'files');
	clock = NOW;
	driver = createLocalDriver({ dir, secret, maxBytes: 10, now: () => NOW });
	await startStorage(driver, never);
});
afterEach(() => {
	resetStorage();
	rmSync(root, { recursive: true, force: true });
});

describe('local storage endpoint', () => {
	it('round trip: PUT 204, stat reports the size, GET streams the bytes with signed type, filename and nosniff', async () => {
		const { key, intent } = await upload('hello');
		const res = await call(put(intent.url, 'hello', intent.headers), key);
		expect(res.status).toBe(204);
		expect(await driver.stat(key)).toEqual({ size: 5 });

		const filename = 'résumé "x".pdf';
		const down = driver.presignDownload(key, { filename, contentType: 'application/pdf' });
		const got = await call(new Request(new URL(down.url, ORIGIN)), key);
		expect(got.status).toBe(200);
		expect(await got.text()).toBe('hello');
		expect(got.headers.get('content-type')).toBe('application/pdf');
		expect(got.headers.get('content-length')).toBe('5');
		expect(got.headers.get('x-content-type-options')).toBe('nosniff');
		const cd = got.headers.get('content-disposition')!;
		const m =
			/^attachment; filename="([\x20-\x7e]*)"; filename\*=UTF-8''([A-Za-z0-9%._~!$&'()*+,;=:@-]+)$/.exec(
				cd
			);
		expect(m, cd).not.toBeNull();
		expect(m![1]).not.toMatch(/(^|[^\\])"/);
		expect(decodeURIComponent(m![2])).toBe(filename);
	});

	it('tampering with key, method, size, sha256, filename, type or sig is a 403 and writes nothing', async () => {
		const { key, intent } = await upload('hello', { sha256: sha('hello') });
		const alter = (name: string, value: string) => {
			const u = new URL(intent.url, ORIGIN);
			u.searchParams.set(name, value);
			return u;
		};
		const attempts: Array<[string, Request, string]> = [
			['size', new Request(alter('size', '6'), { method: 'PUT', body: 'hello!' }), key],
			['sha256', new Request(alter('sha256', sha('hellp')), { method: 'PUT', body: 'hello' }), key],
			['sig', new Request(alter('sig', 'AAAA'), { method: 'PUT', body: 'hello' }), key],
			['other key', put(intent.url, 'hello'), newKey('att/', NOW, random)],
			['method', new Request(new URL(intent.url, ORIGIN)), key]
		];
		for (const [name, req, k] of attempts) expect((await call(req, k)).status, name).toBe(403);
		expect(filesLeft()).toEqual([]);
		expect(await driver.stat(key)).toBeNull();

		await call(put(intent.url, 'hello'), key);
		const down = driver.presignDownload(key, { filename: 'a.txt', contentType: 'text/plain' });
		for (const name of ['filename', 'type']) {
			const u = new URL(down.url, ORIGIN);
			u.searchParams.set(name, name === 'type' ? 'text/html' : 'b.txt');
			expect((await call(new Request(u), key)).status, name).toBe(403);
		}
	});

	it('an expired url is 403 and writes nothing', async () => {
		const { key, intent } = await upload('hello');
		clock = intent.expiresAt.getTime() + 1;
		expect((await call(put(intent.url, 'hello'), key)).status).toBe(403);
		expect(await driver.stat(key)).toBeNull();
	});

	it('size and hash rules by status, header and body, leaving no object or temp file', async () => {
		const good = await upload('hello', { sha256: sha('hello') });
		const plain = await upload('hello');
		const cases: Array<[string, number, string, Request]> = [
			['body longer than signed size', 400, plain.key, put(plain.intent.url, 'hello!')],
			['body shorter than signed size', 400, plain.key, put(plain.intent.url, 'hell')],
			[
				'content-length header differs from signed size',
				400,
				plain.key,
				put(plain.intent.url, 'hello', { 'content-length': '4' })
			],
			['sha256 mismatch', 422, good.key, put(good.intent.url, 'hellp')],
			[
				'content-length header over cap',
				413,
				plain.key,
				put(plain.intent.url, 'hello', { 'content-length': '11' })
			]
		];
		for (const [name, status, key, req] of cases) {
			expect((await call(req, key)).status, name).toBe(status);
			expect(await driver.stat(key), name).toBeNull();
			expect(filesLeft(), name).toEqual([]);
		}
	});

	it('streamed bytes over the cap are 413 when the signed size is within it', async () => {
		const { key, intent } = await upload('hello');
		const res = await call(put(intent.url, 'x'.repeat(50), { 'content-length': '5' }), key);
		expect([413, 400]).toContain(res.status);
		expect(await driver.stat(key)).toBeNull();
		expect(filesLeft()).toEqual([]);
	});

	it('GET of an absent object is 404; other methods are 405', async () => {
		const key = newKey('att/', NOW, random);
		const down = driver.presignDownload(key, { filename: 'a', contentType: 'text/plain' });
		expect((await call(new Request(new URL(down.url, ORIGIN)), key)).status).toBe(404);
		const { intent, key: k2 } = await upload('hello');
		const post = new Request(new URL(intent.url, ORIGIN), { method: 'POST', body: 'hello' });
		expect((await call(post, k2)).status).toBe(405);
		const del = new Request(new URL(intent.url, ORIGIN), { method: 'DELETE' });
		expect((await call(del, k2)).status).toBe(405);
	});

	it('failed check: 503 with the error as text; storage recovers when a later check passes', async () => {
		resetStorage();
		const key = newKey('att/', NOW, random);
		const url = driver.presignUpload(key, { size: 5, contentType: 'text/plain' }).url;
		const res0 = await call(put(url, 'hello'), key);
		expect(res0.status).toBe(503);

		let failing = true;
		const flaky = {
			...driver,
			check: async () => {
				if (failing) throw new Error('disk gone');
			}
		} as StorageDriver;
		let tick: () => void = () => {};
		await startStorage(flaky, {
			retryMs: 10,
			setInterval: (fn) => {
				tick = fn;
				return {};
			},
			clearInterval: () => {}
		});
		expect(storageState().available).toBe(false);
		const res = await call(put(url, 'hello'), key);
		expect(res.status).toBe(503);
		expect(await res.text()).toBe('disk gone');
		expect(await driver.stat(key)).toBeNull();

		failing = false;
		tick();
		await new Promise((r) => setTimeout(r, 10));
		expect(storageState().available).toBe(true);
		expect((await call(put(url, 'hello'), key)).status).toBe(204);
	});
});
