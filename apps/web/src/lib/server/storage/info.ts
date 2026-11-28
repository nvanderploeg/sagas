import { storageConfig } from '../config.ts';
import type { StorageState } from './registry.ts';

export const storageInfo = (state: StorageState) => ({
	driver: state.driver?.name ?? storageConfig.driver,
	available: state.available,
	maxBytes: state.driver?.maxBytes ?? storageConfig.maxBytes
});
