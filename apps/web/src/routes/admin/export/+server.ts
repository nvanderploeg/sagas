import { error } from '@sveltejs/kit';
import { Readable } from 'node:stream';
import { exportBundle } from '#lib/server/admin/export.ts';
import { requireAdminSession, requireSameOrigin } from '#lib/server/admin/guard.ts';
import { getDb } from '#lib/server/db/index.ts';
import { StorageError } from '#lib/server/storage/driver.ts';
import { storageState } from '#lib/server/storage/registry.ts';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ locals, request, url }) => {
	requireAdminSession(locals);
	requireSameOrigin(request, url.origin);
	const form = await request.formData().catch(() => null);
	const files = form?.get('files');
	const state = storageState();
	try {
		const { stream, filename } = exportBundle(getDb(), {
			embedFiles: files === '1' || files === 'on',
			storage: state.available ? state.driver : null
		});
		return new Response(Readable.toWeb(stream) as ReadableStream, {
			headers: {
				'content-type': 'application/zip',
				'content-disposition': `attachment; filename="${filename}"`,
				'cache-control': 'no-store'
			}
		});
	} catch (e) {
		if (e instanceof StorageError) error(e.status, e.message);
		throw e;
	}
};
