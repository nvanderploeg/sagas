import { error, json } from '@sveltejs/kit';
import {
	IMPORT_CONFIRMATION,
	requireAdminSession,
	requireSameOrigin
} from '#lib/server/admin/guard.ts';
import { BusyError } from '#lib/server/admin/import.ts';
import { BundleError } from '#lib/server/admin/manifest.ts';
import { UploadError, createUploads } from '#lib/server/admin/upload.ts';
import { importMaxBytes } from '#lib/server/config.ts';
import { getDb } from '#lib/server/db/index.ts';
import { StorageError } from '#lib/server/storage/driver.ts';
import { storageState } from '#lib/server/storage/registry.ts';
import type { RequestHandler } from './$types';

let uploads: ReturnType<typeof createUploads> | undefined;

function uploadsFor() {
	uploads ??= createUploads(getDb(), {
		maxBytes: importMaxBytes,
		maxExpandedBytes: importMaxBytes * 4,
		get storage() {
			const state = storageState();
			return state.available ? state.driver : null;
		}
	});
	return uploads;
}

export const POST: RequestHandler = async ({ request, locals, url }) => {
	requireAdminSession(locals);
	requireSameOrigin(request, url.origin);
	if (request.headers.get('x-sagas-confirm') !== IMPORT_CONFIRMATION) {
		error(400, `Type ${IMPORT_CONFIRMATION} to confirm`);
	}
	if (!request.body) error(400, 'Send a chunk of the bundle as the request body');
	const offset = Number(url.searchParams.get('offset'));
	if (!Number.isSafeInteger(offset) || offset < 0) error(400, 'Bad offset');

	try {
		const imported = await uploadsFor().append({
			id: url.searchParams.get('id') ?? '',
			offset,
			body: request.body,
			final: url.searchParams.get('final') === '1'
		});
		return json({ imported });
	} catch (e) {
		if (e instanceof UploadError) error(e.status, e.message);
		if (e instanceof BusyError) error(409, e.message);
		if (e instanceof BundleError) error(422, e.message);
		if (e instanceof StorageError) error(e.status, e.message);
		throw e;
	}
};
