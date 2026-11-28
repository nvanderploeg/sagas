import type { RequestHandler } from './$types';
import { handleLocalStorage } from '#lib/server/storage/endpoint.ts';

const handler: RequestHandler = ({ request, params }) =>
	handleLocalStorage(request, params.key, { now: Date.now });

export const PUT = handler;
export const GET = handler;
export const fallback = handler;
