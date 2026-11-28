import { describe, expect, it } from 'vitest';
import { checkBodySizeLimit, parseStorageConfig } from '../config.ts';

describe('parseStorageConfig', () => {
	it('defaults to local, /data/files and 25 MiB', () => {
		expect(parseStorageConfig({})).toEqual({
			driver: 'local',
			dir: '/data/files',
			prefix: '',
			maxBytes: 26214400,
			secret: undefined
		});
	});

	it.each([
		['SAGAS_STORAGE_DRIVER', 's3'],
		['SAGAS_STORAGE_PREFIX', '../x'],
		['SAGAS_STORAGE_MAX_BYTES', '0'],
		['SAGAS_STORAGE_SECRET', 'too short']
	])('refuses a bad %s, naming it', (name, value) => {
		expect(() => parseStorageConfig({ [name]: value })).toThrow(name);
	});
});

describe('checkBodySizeLimit', () => {
	const MIB = 1024 ** 2;

	it('accepts a limit at least 1 MiB above the cap and refuses less, naming both variables', () => {
		expect(() => checkBodySizeLimit(25 * MIB, '26M')).not.toThrow();
		expect(() => checkBodySizeLimit(25 * MIB, '27000k')).not.toThrow();
		expect(() => checkBodySizeLimit(25 * MIB, 'Infinity')).not.toThrow();
		expect(() => checkBodySizeLimit(25 * MIB, '25M')).toThrow(
			/SAGAS_STORAGE_MAX_BYTES.*BODY_SIZE_LIMIT/
		);
		expect(() => checkBodySizeLimit(25 * MIB, undefined)).toThrow('BODY_SIZE_LIMIT');
	});

	it('refuses a malformed limit, naming it', () => {
		expect(() => checkBodySizeLimit(1, 'lots')).toThrow('BODY_SIZE_LIMIT');
	});
});
