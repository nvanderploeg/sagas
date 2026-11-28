import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import type { SagasClient } from '@sagas/client';

export const ATTACH_FILE = 'attach_file';
export const BEGIN_UPLOAD = 'begin_upload';

export const attachFileTool: Tool = {
	name: ATTACH_FILE,
	description:
		'Attach a file from this machine to a Labour or Scroll: begins the upload, sends the bytes and confirms it. Returns the confirm_upload result. `path` is relative to the helper working directory.',
	inputSchema: {
		type: 'object',
		properties: {
			path: { type: 'string', description: 'Path of the file to upload' },
			on: {
				type: 'string',
				description: 'A Labour key (any case) or `REALM:path` for a Scroll'
			},
			mime: {
				type: 'string',
				description: 'MIME type; by default from the file extension'
			}
		},
		required: ['path', 'on'],
		additionalProperties: false
	},
	annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
};

const MIMES: Record<string, string> = {
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.gif': 'image/gif',
	'.webp': 'image/webp',
	'.txt': 'text/plain',
	'.md': 'text/markdown',
	'.pdf': 'application/pdf',
	'.json': 'application/json'
};

const failure = (text: string): CallToolResult => ({
	isError: true,
	content: [{ type: 'text', text }]
});

type Upload = { method: string; url: string; headers: Record<string, string> };

export async function attachFile(
	client: SagasClient,
	helperUrl: string,
	args: Record<string, unknown>,
	fetcher: typeof fetch = fetch
): Promise<CallToolResult> {
	const { path, on, mime } = args;
	if (typeof path !== 'string' || path === '' || typeof on !== 'string' || on === '') {
		return failure('attach_file needs `path` and `on`, both strings');
	}
	let bytes: Buffer;
	try {
		bytes = await readFile(path);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return failure(`Cannot read ${path}: ${reason}`);
	}
	const type =
		typeof mime === 'string' && mime !== ''
			? mime
			: (MIMES[extname(path).toLowerCase()] ?? 'application/octet-stream');
	const begun = await client.callTool(BEGIN_UPLOAD, {
		on,
		filename: basename(path),
		size: bytes.length,
		mime: type,
		sha256: createHash('sha256').update(bytes).digest('hex')
	});
	if (!begun.ok) return failure(begun.warning);
	if (begun.value.isError) return begun.value;
	const { id, upload } = (begun.value.structuredContent ?? {}) as { id?: number; upload?: Upload };
	if (id === undefined || upload === undefined) {
		return failure('begin_upload returned no upload intent');
	}
	let status: number;
	try {
		const response = await fetcher(new URL(upload.url, helperUrl), {
			method: upload.method,
			headers: upload.headers,
			body: new Uint8Array(bytes)
		});
		status = response.status;
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return failure(`Upload of ${path} failed: ${reason}`);
	}
	if (status < 200 || status > 299) return failure(`Upload of ${path} failed: HTTP ${status}`);
	const confirmed = await client.callTool('confirm_upload', { id });
	return confirmed.ok ? confirmed.value : failure(confirmed.warning);
}
