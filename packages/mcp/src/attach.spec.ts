import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHelper, type Helper } from './server.ts';
import { createStub, ok, tool, toolError } from './testing/stub.ts';

type Put = { method?: string; url?: string; headers: IncomingHttpHeaders; body: Buffer };

let dir: string;
let stub: ReturnType<typeof createStub>;
let store: HttpServer;
let storeUrl: string;
let puts: Put[];
let putStatus: number;
const opened: { helper: Helper; client: Client }[] = [];

async function open(configHome = dir) {
	const helper = await createHelper({
		url: stub.url,
		token: 'secret',
		pollMs: 0,
		timeoutMs: 1000,
		configHome,
		warn: () => {}
	});
	const client = new Client({ name: 'agent', version: '0' });
	const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
	await helper.server.connect(serverSide);
	await client.connect(clientSide);
	opened.push({ helper, client });
	return client;
}

const attach = async (client: Client, args: Record<string, unknown>) =>
	(await client.callTool({ name: 'attach_file', arguments: args })) as CallToolResult;

const text = (result: CallToolResult) => (result.content[0] as { text: string }).text;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), 'sagas-mcp-attach-'));
	puts = [];
	putStatus = 200;
	store = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on('data', (chunk: Buffer) => chunks.push(chunk));
		req.on('end', () => {
			puts.push({
				method: req.method,
				url: req.url,
				headers: req.headers,
				body: Buffer.concat(chunks)
			});
			res.writeHead(putStatus).end();
		});
	});
	await new Promise<void>((resolve) => store.listen(0, '127.0.0.1', resolve));
	storeUrl = `http://127.0.0.1:${(store.address() as AddressInfo).port}`;
	stub = createStub('secret');
	stub.tools = ['begin_upload', 'confirm_upload'].map((name) => tool(name));
	stub.handlers.set('begin_upload', () =>
		ok({
			id: 7,
			upload: {
				method: 'PUT',
				url: `${storeUrl}/api/storage/local/k1?sig=abc`,
				headers: { 'content-type': 'image/png', 'x-sagas-size': '4' },
				expiresAt: '2026-01-01T00:00:00.000Z'
			}
		})
	);
	stub.handlers.set('confirm_upload', () => ok({ attachment: { id: 7, kind: 'file' } }));
	await stub.start();
});

afterEach(async () => {
	for (const { helper, client } of opened.splice(0)) {
		await client.close().catch(() => {});
		await helper.close();
	}
	await stub.stop();
	await new Promise((resolve) => store.close(resolve));
	rmSync(dir, { recursive: true, force: true });
});

describe('attach_file', () => {
	it('is listed only when the server offers begin_upload', async () => {
		const withUpload = await open();
		expect((await withUpload.listTools()).tools.map((t) => t.name)).toContain('attach_file');

		stub.tools = [tool('whoami')];
		const without = await open(join(dir, 'other'));
		expect((await without.listTools()).tools.map((t) => t.name)).not.toContain('attach_file');
	});

	it('begins, PUTs the bytes with the intent headers, confirms and returns the confirm result', async () => {
		const bytes = Buffer.from([1, 2, 3, 4]);
		writeFileSync(join(dir, 'dot.png'), bytes);
		const client = await open();

		const result = await attach(client, { path: join(dir, 'dot.png'), on: 'AM-1' });

		expect(result.isError).toBeFalsy();
		expect(result.structuredContent).toEqual({ attachment: { id: 7, kind: 'file' } });
		// The server refuses a wrong size, hash or MIME, so each is pinned here.
		expect(stub.callsTo('begin_upload')[0].args).toEqual({
			on: 'AM-1',
			filename: 'dot.png',
			size: 4,
			mime: 'image/png',
			sha256: createHash('sha256').update(bytes).digest('hex')
		});
		expect(puts).toHaveLength(1);
		expect(puts[0]).toMatchObject({ method: 'PUT', url: '/api/storage/local/k1?sig=abc' });
		expect(puts[0].headers['content-type']).toBe('image/png');
		expect(puts[0].headers['x-sagas-size']).toBe('4');
		expect(puts[0].body.equals(bytes)).toBe(true);
		expect(stub.callsTo('confirm_upload')[0].args).toEqual({ id: 7 });
	});

	it('reports a failing PUT with its status and never confirms', async () => {
		writeFileSync(join(dir, 'a.txt'), 'hi');
		putStatus = 403;
		const client = await open();

		const result = await attach(client, { path: join(dir, 'a.txt'), on: 'AM-1' });

		expect(result.isError).toBe(true);
		expect(text(result)).toContain('403');
		expect(stub.callsTo('confirm_upload')).toEqual([]);
	});

	it('fails on a missing file naming the path, before any remote call', async () => {
		const client = await open();
		const path = join(dir, 'nope.png');

		const result = await attach(client, { path, on: 'AM-1' });

		expect(result.isError).toBe(true);
		expect(text(result)).toContain(path);
		expect(stub.callsTo('begin_upload')).toEqual([]);
	});

	it('returns a begin_upload error as the server gave it, without a PUT', async () => {
		writeFileSync(join(dir, 'a.txt'), 'hi');
		stub.handlers.set('begin_upload', () => toolError('unavailable', 'storage is down'));
		const client = await open();

		const result = await attach(client, { path: join(dir, 'a.txt'), on: 'AM-1' });

		expect(result.isError).toBe(true);
		expect(result.structuredContent).toEqual({
			error: { code: 'unavailable', message: 'storage is down' }
		});
		expect(puts).toEqual([]);
	});
});
