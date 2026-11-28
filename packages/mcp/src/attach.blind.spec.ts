import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHelper, type Helper } from './server.ts';
import { ok, tool, toolError } from './testing/stub.ts';
import { createWorldStub, defaultWorld } from './testing/world.ts';

type Put = {
	method: string;
	url: string;
	host: string;
	headers: IncomingHttpHeaders;
	body: Buffer;
};

let dir: string;
let work: string;
let stub: Awaited<ReturnType<typeof createWorldStub>>;
// The helper's sagas URL: forwards MCP posts to the stub and records every PUT. The stub itself
// answers POST only, so uploads need a server that accepts them.
let front: HttpServer;
let frontPort = 0;
let puts: Put[] = [];
let putStatus = 200;
const opened: { helper: Helper; client: Client }[] = [];
const cwd = process.cwd();

const UPLOAD_HEADERS = { 'content-type': 'image/png', 'x-intent': 'signed' };
const PATH = '/api/storage/local/att/K1?sig=abc';

async function open() {
	const helper = await createHelper({
		url: `http://127.0.0.1:${frontPort}`,
		token: 'secret',
		pollMs: 0,
		timeoutMs: 1000,
		configHome: dir,
		warn: () => {}
	});
	const client = new Client({ name: 'agent', version: '0' });
	const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
	await helper.server.connect(serverSide);
	await client.connect(clientSide);
	await client.ping();
	opened.push({ helper, client });
	return client;
}

const attach = (client: Client, args: Record<string, unknown>) =>
	client.callTool({ name: 'attach_file', arguments: args }) as Promise<any>;

const text = (result: any) => result.content.map((c: { text?: string }) => c.text ?? '').join('');

// An absolute upload URL on another loopback host proves the helper does not rewrite it.
function serveUploads(url: string) {
	stub.tools.push(tool('begin_upload'), tool('confirm_upload'));
	stub.handlers.set('begin_upload', () =>
		ok({
			id: 7,
			upload: { method: 'PUT', url, headers: UPLOAD_HEADERS, expiresAt: '2026-01-01T00:15:00.000Z' }
		})
	);
	stub.handlers.set('confirm_upload', (args) =>
		ok({ attachment: { id: args.id, kind: 'file', filename: 'x' } })
	);
}

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), 'sagas-mcp-'));
	work = mkdtempSync(join(tmpdir(), 'sagas-work-'));
	puts = [];
	putStatus = 200;
	stub = await createWorldStub(defaultWorld());
	front = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const body = Buffer.concat(chunks);
		if (req.method === 'PUT') {
			puts.push({
				method: 'PUT',
				url: req.url ?? '',
				host: req.headers.host ?? '',
				headers: req.headers,
				body
			});
			res.writeHead(putStatus).end();
			return;
		}
		const headers = { ...req.headers } as Record<string, string>;
		for (const drop of ['host', 'content-length', 'connection']) delete headers[drop];
		try {
			const forwarded = await fetch(stub.url + (req.url ?? ''), {
				method: req.method,
				headers,
				body: req.method === 'GET' ? undefined : body
			});
			res.writeHead(forwarded.status, Object.fromEntries(forwarded.headers));
			res.end(Buffer.from(await forwarded.arrayBuffer()));
		} catch {
			res.writeHead(502).end();
		}
	});
	await new Promise<void>((resolve) => front.listen(0, '0.0.0.0', resolve));
	frontPort = (front.address() as AddressInfo).port;
	process.chdir(work);
});

afterEach(async () => {
	process.chdir(cwd);
	for (const { helper, client } of opened.splice(0)) {
		await client.close().catch(() => {});
		await helper.close();
	}
	await stub.stop();
	front.closeAllConnections();
	await new Promise((resolve) => front.close(resolve));
	rmSync(dir, { recursive: true, force: true });
	rmSync(work, { recursive: true, force: true });
});

describe('attach_file listing', () => {
	// Offering a tool the server cannot back would fail every call.
	it('is not listed when the remote lacks begin_upload', async () => {
		const without = await (await open()).listTools();
		expect(without.tools.map((t) => t.name)).not.toContain('attach_file');
	});

	it('is listed beside the remote tools when the remote serves begin_upload', async () => {
		serveUploads(PATH);
		const names = (await (await open()).listTools()).tools.map((t) => t.name);
		expect(names).toContain('attach_file');
		expect(names).toContain('begin_upload');
	});
});

describe('attach_file', () => {
	// Wrong headers, a missing sha256/size, a skipped confirm or a re-shaped result each fail here.
	it('begins, PUTs the bytes with the intent headers, then confirms and returns its result', async () => {
		serveUploads(PATH);
		const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7]);
		writeFileSync(join(work, 'pic.png'), bytes);
		const client = await open();

		const result = await attach(client, { path: 'pic.png', on: 'AM-1' });

		expect(stub.callsTo('begin_upload')).toEqual([
			{
				name: 'begin_upload',
				args: {
					on: 'AM-1',
					filename: 'pic.png',
					size: bytes.length,
					mime: 'image/png',
					sha256: createHash('sha256').update(bytes).digest('hex')
				}
			}
		]);
		expect(puts).toHaveLength(1);
		expect(puts[0].url).toBe(PATH);
		expect(puts[0].body.equals(bytes)).toBe(true);
		expect(puts[0].headers['content-type']).toBe('image/png');
		expect(puts[0].headers['x-intent']).toBe('signed');
		expect(stub.callsTo('confirm_upload')).toEqual([{ name: 'confirm_upload', args: { id: 7 } }]);
		expect(result).toEqual(ok({ attachment: { id: 7, kind: 'file', filename: 'x' } }));
	});

	// A relative URL has no host; fetching it raw throws, and the wrong base misses the server.
	it('resolves a relative upload URL against the configured sagas URL', async () => {
		serveUploads(PATH);
		writeFileSync(join(work, 'a.txt'), 'hi');
		await attach(await open(), { path: 'a.txt', on: 'AM-1' });
		expect(puts).toHaveLength(1);
		expect(puts[0].host).toBe(`127.0.0.1:${frontPort}`);
	});

	// Rewriting an absolute URL onto the sagas host would send the bytes to the wrong server.
	it('uses an absolute upload URL as given', async () => {
		serveUploads(`http://127.0.0.2:${frontPort}${PATH}`);
		writeFileSync(join(work, 'a.txt'), 'hi');
		await attach(await open(), { path: 'a.txt', on: 'AM-1' });
		expect(puts).toHaveLength(1);
		expect(puts[0].host).toBe(`127.0.0.2:${frontPort}`);
	});

	// Sending application/octet-stream for everything would defeat image and text reads.
	it('guesses the MIME type from the extension and lets mime override it', async () => {
		serveUploads(PATH);
		const client = await open();
		const cases: [string, string | undefined, string][] = [
			['n.md', undefined, 'text/markdown'],
			['d.JPG', undefined, 'image/jpeg'],
			['blob.xyz', undefined, 'application/octet-stream'],
			['blob.xyz', 'text/csv', 'text/csv']
		];
		for (const [name, mime, expected] of cases) {
			writeFileSync(join(work, name), 'x');
			stub.calls.length = 0;
			await attach(client, { path: name, on: 'AM-1', ...(mime ? { mime } : {}) });
			expect(stub.callsTo('begin_upload')[0].args.mime, name).toBe(expected);
		}
	});

	it('reads a relative path from the working directory and sends only the base name', async () => {
		serveUploads(PATH);
		mkdirSync(join(work, 'sub'));
		writeFileSync(join(work, 'sub', 'a.txt'), 'abc');
		await attach(await open(), { path: 'sub/a.txt', on: 'AM-1' });
		expect(puts[0].body.toString()).toBe('abc');
		expect(stub.callsTo('begin_upload')[0].args.filename).toBe('a.txt');
	});

	// Calling remote first would leave a pending Attachment behind.
	it('names the path and makes no remote call when the file is missing', async () => {
		serveUploads(PATH);
		const result = await attach(await open(), { path: 'nope.png', on: 'AM-1' });
		expect(result.isError).toBe(true);
		expect(text(result)).toContain('nope.png');
		expect(stub.callsTo('begin_upload')).toEqual([]);
		expect(puts).toEqual([]);
	});

	it('returns a begin_upload error as is without PUT or confirm', async () => {
		serveUploads(PATH);
		const failed = toolError('forbidden', 'You cannot attach here');
		stub.handlers.set('begin_upload', () => failed);
		writeFileSync(join(work, 'a.txt'), 'hi');
		const result = await attach(await open(), { path: 'a.txt', on: 'AM-1' });
		expect(result).toEqual(failed);
		expect(puts).toEqual([]);
		expect(stub.callsTo('confirm_upload')).toEqual([]);
	});

	// Confirming after a failed PUT would bury the cause under a size-mismatch error.
	it('reports a non-2xx PUT with its status and does not confirm', async () => {
		serveUploads(PATH);
		putStatus = 403;
		writeFileSync(join(work, 'a.txt'), 'hi');
		const result = await attach(await open(), { path: 'a.txt', on: 'AM-1' });
		expect(result.isError).toBe(true);
		expect(text(result)).toContain('403');
		expect(puts).toHaveLength(1);
		expect(stub.callsTo('confirm_upload')).toEqual([]);
	});
});
