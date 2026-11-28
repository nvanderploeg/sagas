import type { RequestHandler } from './$types';
import { storageInfo } from '#lib/server/storage/info.ts';
import { storageState } from '#lib/server/storage/registry.ts';

export const GET: RequestHandler = () => Response.json(storageInfo(storageState()));
