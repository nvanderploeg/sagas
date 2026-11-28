import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkBodySizeLimit, parseStorageConfig } from '#lib/server/config.ts';

const MIB = 1024 ** 2;

describe('parseStorageConfig', () => {
	it('defaults', () => {
		expect(parseStorageConfig({})).toEqual({
			driver: 'local',
			dir: '/data/files',
			prefix: '',
			maxBytes: 26214400,
			secret: undefined
		});
		expect(parseStorageConfig({ SAGAS_STORAGE_DRIVER: '' }).driver).toBe('local');
	});

	it('reads values: relative dir resolved absolute, secret is its utf8 bytes', () => {
		const secret = 'k'.repeat(31) + 'é';
		const c = parseStorageConfig({
			SAGAS_STORAGE_DIR: 'files',
			SAGAS_STORAGE_PREFIX: 'att/',
			SAGAS_STORAGE_MAX_BYTES: '1000',
			SAGAS_STORAGE_SECRET: secret
		});
		expect(c).toMatchObject({ dir: resolve('files'), prefix: 'att/', maxBytes: 1000 });
		expect(c.secret).toEqual(Buffer.from(secret, 'utf8'));
	});

	it('refuses each bad value, naming its variable', () => {
		const bad: Array<[string, string]> = [
			['SAGAS_STORAGE_DRIVER', 's3'],
			['SAGAS_STORAGE_PREFIX', 'a/b'],
			['SAGAS_STORAGE_PREFIX', '../x'],
			['SAGAS_STORAGE_MAX_BYTES', '0'],
			['SAGAS_STORAGE_MAX_BYTES', '-5'],
			['SAGAS_STORAGE_MAX_BYTES', '1.5'],
			['SAGAS_STORAGE_MAX_BYTES', 'lots'],
			['SAGAS_STORAGE_SECRET', 'short']
		];
		for (const [name, value] of bad) {
			expect(() => parseStorageConfig({ [name]: value }), `${name}=${value}`).toThrow(name);
		}
	});

	it('accepts a 32 character secret', () => {
		expect(parseStorageConfig({ SAGAS_STORAGE_SECRET: 'x'.repeat(32) }).secret).toHaveLength(32);
	});
});

describe('checkBodySizeLimit', () => {
	it('allows up to limit - 1 MiB and refuses beyond, naming both variables', () => {
		expect(() => checkBodySizeLimit(2 * MIB, '3M')).not.toThrow();
		expect(() => checkBodySizeLimit(2 * MIB + 1, '3M')).toThrow(/SAGAS_STORAGE_MAX_BYTES/);
		expect(() => checkBodySizeLimit(2 * MIB + 1, '3M')).toThrow(/BODY_SIZE_LIMIT/);
	});

	it('unset means 512K, so the default cap is refused', () => {
		expect(() => checkBodySizeLimit(26214400, undefined)).toThrow(/BODY_SIZE_LIMIT/);
	});

	it('parses plain bytes, K, G and Infinity', () => {
		expect(() => checkBodySizeLimit(MIB, String(2 * MIB))).not.toThrow();
		expect(() => checkBodySizeLimit(MIB + 1, String(2 * MIB))).toThrow(/BODY_SIZE_LIMIT/);
		expect(() => checkBodySizeLimit(MIB, '2048K')).not.toThrow();
		expect(() => checkBodySizeLimit(MIB + 1, '2048K')).toThrow(/BODY_SIZE_LIMIT/);
		expect(() => checkBodySizeLimit(2 * 1024 ** 3, '3G')).not.toThrow();
		expect(() => checkBodySizeLimit(2 * 1024 ** 3, 'Infinity')).not.toThrow();
	});

	it('a malformed limit throws naming BODY_SIZE_LIMIT', () => {
		expect(() => checkBodySizeLimit(1, 'big')).toThrow(/BODY_SIZE_LIMIT/);
	});
});
