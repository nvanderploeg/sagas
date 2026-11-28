import type { StorageDriver } from './driver.ts';

export type StorageState = {
	driver: StorageDriver | null;
	available: boolean;
	error: string | null;
};

type Timers = {
	retryMs: number;
	setInterval?: (fn: () => void, ms: number) => { unref?(): void };
	clearInterval?: (handle: unknown) => void;
};

const NOT_STARTED = 'storage is not started';
let state: StorageState = { driver: null, available: false, error: NOT_STARTED };
let generation = 0;
let timer: { handle: unknown; clear: (handle: unknown) => void } | null = null;

function stopRetrying(): void {
	if (timer) timer.clear(timer.handle);
	timer = null;
}

export function storageState(): StorageState {
	return state;
}

export function resetStorage(): void {
	stopRetrying();
	generation++;
	state = { driver: null, available: false, error: NOT_STARTED };
}

export async function startStorage(driver: StorageDriver, o: Timers): Promise<void> {
	stopRetrying();
	const mine = ++generation;
	state = { driver, available: false, error: NOT_STARTED };
	let running = false;

	// A restart or reset bumps `generation`; a check that finishes afterwards must not write state.
	async function attempt(): Promise<void> {
		if (running || generation !== mine) return;
		running = true;
		try {
			await driver.check();
			if (generation !== mine) return;
			state = { driver, available: true, error: null };
			stopRetrying();
		} catch (error) {
			if (generation !== mine) return;
			const message = error instanceof Error ? error.message : String(error);
			state = { driver, available: false, error: message };
		} finally {
			running = false;
		}
	}

	await attempt();
	if (state.available || generation !== mine) return;
	const set = o.setInterval ?? ((fn, ms) => setInterval(fn, ms));
	const handle = set(() => attempt(), o.retryMs);
	handle.unref?.();
	timer = { handle, clear: o.clearInterval ?? ((h) => clearInterval(h as NodeJS.Timeout)) };
}
