import { Readable } from 'node:stream';
import { StorageError } from './driver.ts';
import { storageState } from './registry.ts';

// RFC 5987 attr-char: everything encodeURIComponent leaves except these.
function encodeRfc5987(value: string): string {
	return encodeURIComponent(value).replace(
		/['()*]/g,
		(c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
	);
}

function contentDisposition(filename: string): string {
	const fallback = filename.replace(/[^\x20-\x7e]|["\\%]/g, '_');
	return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeRfc5987(filename)}`;
}

function refusal(error: StorageError): Response {
	return new Response(error.message, { status: error.status });
}

export async function handleLocalStorage(
	request: Request,
	key: string,
	o: { now: () => number }
): Promise<Response> {
	const method = request.method;
	if (method !== 'PUT' && method !== 'GET') {
		return new Response('Method not allowed', { status: 405, headers: { allow: 'GET, PUT' } });
	}
	const { driver, available, error } = storageState();
	if (!driver || !available) {
		return new Response(error ?? 'storage is unavailable', { status: 503 });
	}
	try {
		if (!driver.verify) throw new StorageError(403, 'Bad storage signature');
		const params = driver.verify(method, key, new URL(request.url).searchParams, o.now());
		return method === 'PUT' ? await upload(request, key, params) : await download(key, params);
	} catch (thrown) {
		if (thrown instanceof StorageError) return refusal(thrown);
		throw thrown;
	}
}

async function upload(
	request: Request,
	key: string,
	params: Record<string, string>
): Promise<Response> {
	const driver = storageState().driver!;
	if (!/^\d+$/.test(params.size ?? '')) throw new StorageError(400, 'Bad size');
	const size = Number(params.size);
	if (size > driver.maxBytes) throw new StorageError(413, 'File is over the size limit');
	const declared = request.headers.get('content-length');
	if (declared !== null) {
		const length = Number(declared);
		if (length > driver.maxBytes) throw new StorageError(413, 'File is over the size limit');
		if (length !== size) throw new StorageError(400, 'Content-Length does not match the size');
	}
	const body = request.body ? Readable.fromWeb(request.body as never) : Readable.from([]);
	await driver.put(key, body, { size, sha256: params.sha256 });
	return new Response(null, { status: 204 });
}

async function download(key: string, params: Record<string, string>): Promise<Response> {
	const driver = storageState().driver!;
	const info = await driver.stat(key);
	const stream = info && (await driver.get(key));
	if (!info || !stream) return new Response('Not found', { status: 404 });
	return new Response(Readable.toWeb(stream) as ReadableStream, {
		status: 200,
		headers: {
			'content-type': params.type ?? 'application/octet-stream',
			'content-length': String(info.size),
			'x-content-type-options': 'nosniff',
			'content-disposition': contentDisposition(params.filename ?? 'download')
		}
	});
}
