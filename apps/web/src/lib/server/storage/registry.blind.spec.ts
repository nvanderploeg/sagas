import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StorageDriver } from './driver.ts';
import { resetStorage, startStorage, storageState } from './registry.ts';

afterEach(() => resetStorage());

function driverWith(check: () => Promise<void>) {
	return { name: 'local', maxBytes: 10, check } as unknown as StorageDriver;
}

function fakeTimers() {
	const handle = { unref: vi.fn() };
	let tick: (() => void) | null = null;
	return {
		handle,
		fire: () => tick?.(),
		active: () => tick !== null,
		setInterval: vi.fn((fn: () => void, ms: number) => {
			void ms;
			tick = fn;
			return handle;
		}),
		clearInterval: vi.fn((h: unknown) => {
			if (h === handle) tick = null;
		})
	};
}

describe('storage registry', () => {
	it('before start: unavailable with "storage is not started"', () => {
		expect(storageState()).toEqual({
			driver: null,
			available: false,
			error: 'storage is not started'
		});
	});

	it('a failing check never rejects, reports the message, and the injected retry flips it once check passes', async () => {
		let failing = true;
		const driver = driverWith(async () => {
			if (failing) throw new Error('disk gone');
		});
		const t = fakeTimers();
		await expect(
			startStorage(driver, {
				retryMs: 5000,
				setInterval: t.setInterval,
				clearInterval: t.clearInterval
			})
		).resolves.toBeUndefined();
		expect(storageState()).toEqual({ driver, available: false, error: 'disk gone' });
		expect(t.setInterval).toHaveBeenCalledWith(expect.any(Function), 5000);
		expect(t.handle.unref).toHaveBeenCalled();

		t.fire();
		await new Promise((r) => setTimeout(r, 0));
		expect(storageState().available).toBe(false);
		expect(t.active()).toBe(true);

		failing = false;
		t.fire();
		await vi.waitFor(() => expect(storageState().available).toBe(true));
		expect(storageState().error).toBeNull();
		expect(t.clearInterval).toHaveBeenCalledWith(t.handle);
		expect(t.active()).toBe(false);
	});

	it('a passing first check is available at once and starts no retry', async () => {
		const t = fakeTimers();
		const driver = driverWith(async () => {});
		await startStorage(driver, {
			retryMs: 5000,
			setInterval: t.setInterval,
			clearInterval: t.clearInterval
		});
		expect(storageState()).toEqual({ driver, available: true, error: null });
		expect(t.setInterval).not.toHaveBeenCalled();
	});

	it('resetStorage clears state and the retry timer', async () => {
		const t = fakeTimers();
		await startStorage(
			driverWith(async () => {
				throw new Error('x');
			}),
			{ retryMs: 1, setInterval: t.setInterval, clearInterval: t.clearInterval }
		);
		resetStorage();
		expect(t.clearInterval).toHaveBeenCalledWith(t.handle);
		expect(storageState().driver).toBeNull();
	});
});
