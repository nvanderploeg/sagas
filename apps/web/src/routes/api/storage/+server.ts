import type { RequestHandler } from './$types';
import { storageConfig } from '#lib/server/config.ts';
import { storageState } from '#lib/server/storage/registry.ts';

export const GET: RequestHandler = () =>
	Response.json({
		driver: storageConfig.driver,
		available: storageState().available,
		maxBytes: storageConfig.maxBytes
	});
