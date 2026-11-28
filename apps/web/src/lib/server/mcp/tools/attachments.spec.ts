import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { seedHuman } from '#lib/server/auth/fixtures.ts';
import type { AuthUser } from '#lib/server/auth/users.ts';
import type { Db } from '#lib/server/db/client.ts';
import { attachments } from '#lib/server/db/schema.ts';
import { setAccessEnforced } from '#lib/server/domain/access.ts';
import type { AttachmentStorage } from '#lib/server/domain/attachments.ts';
import { createLocalDriver } from '#lib/server/storage/local.ts';
import { testDb } from '#lib/server/test/db.ts';
import { createMcpServer } from '../server.ts';

const ORIGIN = 'http://sagas.test';
const NOW = new Date(Date.UTC(2026, 0, 1));
const MAX = 1000;
// 1x1 transparent PNG.
const PNG = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
	'base64'
);

let db: Db;
let dir: string;
let storage: AttachmentStorage;
let owner: Client;
let viewer: Client;
let stranger: Client;
const clients: Client[] = [];
let draws = 0;

async function connect(actor: AuthUser): Promise<Client> {
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await createMcpServer(db, actor, ORIGIN, {
		storage: () => storage,
		now: () => NOW,
		random: () => (draws++ * 0.137) % 1
	}).connect(serverSide);
	const client = new Client({ name: 'spec', version: '0' });
	await client.connect(clientSide);
	clients.push(client);
	return client;
}

const call = async (client: Client, name: string, args: Record<string, unknown> = {}) =>
	(await client.callTool({ name, arguments: args })) as CallToolResult;

const text = (result: CallToolResult) =>
	result.content.map((part) => (part.type === 'text' ? part.text : '')).join('');

async function ok(client: Client, name: string, args: Record<string, unknown> = {}) {
	const result = await call(client, name, args);
	expect(result.isError, `${name}: ${text(result)}`).toBeFalsy();
	return result.structuredContent as any;
}

async function fail(client: Client, name: string, args: Record<string, unknown> = {}) {
	const result = await call(client, name, args);
	expect(result.isError, `${name} should fail`).toBe(true);
	return (result.structuredContent as any).error as { code: string; message: string };
}

// begin, PUT through the driver as a client would to the signed URL, confirm.
async function attach(client: Client, on: string, bytes: Buffer, filename: string, mime: string) {
	const { id, upload } = await ok(client, 'begin_upload', {
		on,
		filename,
		size: bytes.length,
		mime
	});
	expect(upload.url.startsWith(`${ORIGIN}/`)).toBe(true);
	await storage.driver!.put(await storedKey(id), Readable.from([bytes]), { size: bytes.length });
	return (await ok(client, 'confirm_upload', { id })).attachment;
}

async function storedKey(id: number): Promise<string> {
	return (await db.select().from(attachments).where(eq(attachments.id, id)))[0].storageKey!;
}

beforeEach(async () => {
	setAccessEnforced(true);
	db = await testDb();
	dir = mkdtempSync(join(tmpdir(), 'sagas-mcp-attachments-'));
	const driver = createLocalDriver({
		dir,
		secret: Buffer.alloc(32, 7),
		maxBytes: MAX,
		now: () => NOW.getTime()
	});
	storage = { driver, available: true, error: null, prefix: 'att/' };
	const ada = await seedHuman(db, 'ada');
	const bob = await seedHuman(db, 'bob');
	const eve = await seedHuman(db, 'eve');
	owner = await connect(ada);
	viewer = await connect(bob);
	stranger = await connect(eve);
	await ok(owner, 'create_realm', { key: 'am', name: 'Atlas' });
	await ok(owner, 'offer_membership', { realm: 'AM', user: 'bob', role: 'viewer' });
	await ok(viewer, 'accept_offer', { realm: 'AM' });
	await ok(owner, 'create_labour', { realm: 'AM', title: 'First' });
	await ok(owner, 'create_scroll', { realm: 'AM', title: 'Guide' });
});

afterEach(async () => {
	setAccessEnforced(false);
	await Promise.all(clients.splice(0).map((client) => client.close()));
	rmSync(dir, { recursive: true, force: true });
});

describe('upload round trip', () => {
	it('lists an Attachment only once confirmed, and the upload URL is absolute', async () => {
		const begun = await ok(owner, 'begin_upload', {
			on: 'am-1',
			filename: 'notes.txt',
			size: 5,
			mime: 'text/plain'
		});
		// A relative URL would be unusable to a client that knows only the MCP endpoint.
		expect(begun.upload.url.startsWith(`${ORIGIN}/`)).toBe(true);
		expect(begun.upload.method).toBe('PUT');
		expect((await ok(owner, 'list_attachments', { on: 'AM-1' })).attachments).toEqual([]);

		await storage.driver!.put(await storedKey(begun.id), Readable.from([Buffer.from('hello')]), {
			size: 5
		});
		const { attachment } = await ok(owner, 'confirm_upload', { id: begun.id });

		const { attachments } = await ok(owner, 'list_attachments', { on: 'AM-1' });
		expect(attachments).toEqual([attachment]);
		expect(attachment).toMatchObject({ kind: 'file', filename: 'notes.txt', size: 5 });
		expect(new Date(attachment.createdAt).toISOString()).toBe(attachment.createdAt);
	});

	it('attaches to a Scroll named REALM:path', async () => {
		const attachment = await attach(owner, 'AM:guide', Buffer.from('hi'), 'a.txt', 'text/plain');
		expect(attachment.scrollId).not.toBeNull();
		expect(attachment.labourId).toBeNull();
	});
});

describe('read_attachment', () => {
	it('returns a png as an image block with its base64 bytes', async () => {
		const { id } = await attach(owner, 'AM-1', PNG, 'dot.png', 'image/png');
		const result = await call(viewer, 'read_attachment', { id });
		const image = result.content.find((part) => part.type === 'image');
		// An implementation that returned only text would leave an agent unable to see the picture.
		expect(image).toEqual({ type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' });
		expect(result.content[0].type).toBe('text');
		expect((result.structuredContent as any).download.url.startsWith(`${ORIGIN}/`)).toBe(true);
	});

	it('slices text by offset and limit and reports the total', async () => {
		const { id } = await attach(owner, 'AM-1', Buffer.from('0123456789'), 'n.txt', 'text/plain');
		const read = await ok(owner, 'read_attachment', { id, offset: 2, limit: 3 });
		expect(read).toMatchObject({ text: '234', offset: 2, total: 10 });
		expect(read.download.url.startsWith(`${ORIGIN}/`)).toBe(true);
	});

	it('reads a URL Attachment with no download', async () => {
		const { attachment } = await ok(owner, 'add_attachment', {
			on: 'AM-1',
			url: 'https://example.com/spec',
			title: 'Spec'
		});
		const read = await ok(owner, 'read_attachment', { id: attachment.id });
		expect(read.attachment).toMatchObject({ kind: 'url', url: 'https://example.com/spec' });
		expect(read.download).toBeUndefined();
	});
});

describe('access', () => {
	it('lets a viewer list and read but not write, and hides the Realm from a non-member', async () => {
		const { id } = await attach(owner, 'AM-1', Buffer.from('x'), 'x.txt', 'text/plain');
		expect((await ok(viewer, 'list_attachments', { on: 'AM-1' })).attachments).toHaveLength(1);
		await ok(viewer, 'read_attachment', { id });

		const file = { on: 'AM-1', filename: 'y.txt', size: 1, mime: 'text/plain' };
		expect((await fail(viewer, 'begin_upload', file)).code).toBe('forbidden');
		expect(
			(await fail(viewer, 'add_attachment', { on: 'AM-1', url: 'https://example.com' })).code
		).toBe('forbidden');
		expect((await fail(viewer, 'remove_attachment', { id })).code).toBe('forbidden');

		expect((await fail(stranger, 'list_attachments', { on: 'AM-1' })).code).toBe('not_found');
		expect((await fail(stranger, 'read_attachment', { id })).code).toBe('not_found');
	});
});

describe('storage', () => {
	it('reports driver, availability and the size limit', async () => {
		expect(await ok(owner, 'storage_info')).toEqual({
			driver: 'local',
			available: true,
			maxBytes: MAX
		});
	});

	it('fails begin_upload as unavailable while URL Attachments keep working', async () => {
		storage = { driver: null, available: false, error: 'disk offline', prefix: 'att/' };
		expect((await ok(owner, 'storage_info')).available).toBe(false);
		const file = { on: 'AM-1', filename: 'y.txt', size: 1, mime: 'text/plain' };
		expect((await fail(owner, 'begin_upload', file)).code).toBe('unavailable');
		const { attachment } = await ok(owner, 'add_attachment', {
			on: 'AM-1',
			url: 'https://example.com'
		});
		expect((await ok(owner, 'list_attachments', { on: 'AM-1' })).attachments).toEqual([attachment]);
	});
});

describe('remove_attachment', () => {
	it('removes the Attachment from the list', async () => {
		const { id } = await attach(owner, 'AM-1', Buffer.from('x'), 'x.txt', 'text/plain');
		await ok(owner, 'remove_attachment', { id });
		expect((await ok(owner, 'list_attachments', { on: 'AM-1' })).attachments).toEqual([]);
	});
});
