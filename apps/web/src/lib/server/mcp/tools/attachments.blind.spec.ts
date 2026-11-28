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
import { setAccessEnforced } from '#lib/server/domain/access.ts';
import { attachments } from '#lib/server/db/schema.ts';
import { createLocalDriver } from '#lib/server/storage/local.ts';
import type { StorageDriver } from '#lib/server/storage/driver.ts';
import { testDb } from '#lib/server/test/db.ts';
import { createMcpServer } from '../server.ts';

const ORIGIN = 'http://sagas.test';
const NOW = new Date(Date.UTC(2026, 0, 1));
const MAX = 1000;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

let db: Db;
let dir: string;
let driver: StorageDriver;
let storageUp = true;
let owner: Client;
let viewer: Client;
let stranger: Client;
const clients: Client[] = [];

async function connect(actor: AuthUser): Promise<Client> {
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await createMcpServer(db, actor, ORIGIN, {
		storage: () => ({
			driver,
			available: storageUp,
			error: storageUp ? null : 'storage is down',
			prefix: 'att/'
		}),
		now: () => NOW,
		random: () => 0.5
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

// The client's PUT to the signed URL, done against the driver.
async function put(id: number, bytes: Buffer) {
	const row = (await db.select().from(attachments).where(eq(attachments.id, id)))[0];
	await driver.put(row.storageKey!, Readable.from([bytes]), { size: bytes.length });
}

async function attach(client: Client, on: string, filename: string, mime: string, bytes: Buffer) {
	const begun = await ok(client, 'begin_upload', { on, filename, size: bytes.length, mime });
	await put(begun.id, bytes);
	return (await ok(client, 'confirm_upload', { id: begun.id })).attachment;
}

const begin = { on: 'AM-1', filename: 'b.txt', size: 1, mime: 'text/plain' };

beforeEach(async () => {
	setAccessEnforced(true);
	storageUp = true;
	db = await testDb();
	dir = mkdtempSync(join(tmpdir(), 'sagas-mcp-att-'));
	driver = createLocalDriver({
		dir,
		secret: Buffer.alloc(32, 7),
		maxBytes: MAX,
		now: () => NOW.getTime()
	});
	const ada = await seedHuman(db, 'ada');
	const vic = await seedHuman(db, 'vic');
	const eve = await seedHuman(db, 'eve');
	owner = await connect(ada);
	viewer = await connect(vic);
	stranger = await connect(eve);
	await ok(owner, 'create_realm', { key: 'am', name: 'Atlas' });
	await ok(owner, 'offer_membership', { realm: 'AM', user: 'vic', role: 'viewer' });
	await ok(viewer, 'accept_offer', { realm: 'AM' });
	await ok(owner, 'create_labour', { realm: 'AM', title: 'Plan' });
	await ok(owner, 'create_scroll', { realm: 'AM', title: 'Runbook', slug: 'runbook' });
});

afterEach(async () => {
	setAccessEnforced(false);
	await Promise.all(clients.splice(0).map((client) => client.close()));
	rmSync(dir, { recursive: true, force: true });
});

describe('upload round trip', () => {
	// Listing rows at begin, or confirming without the bytes, fails here.
	it('lists an Attachment only once confirmed, serialised without storage internals', async () => {
		const begun = await ok(owner, 'begin_upload', {
			on: 'am-1',
			filename: 'notes.txt',
			size: 5,
			mime: 'text/plain'
		});
		expect(begun.upload.method).toBe('PUT');
		expect(await ok(owner, 'list_attachments', { on: 'AM-1' })).toEqual({ attachments: [] });

		await put(begun.id, Buffer.from('hello'));
		const { attachment } = await ok(owner, 'confirm_upload', { id: begun.id });
		const { attachments: listed } = await ok(owner, 'list_attachments', { on: 'AM-1' });

		expect(listed.map((a: { id: number }) => a.id)).toEqual([begun.id]);
		expect(attachment).toMatchObject({
			id: begun.id,
			kind: 'file',
			filename: 'notes.txt',
			mime: 'text/plain',
			size: 5
		});
		expect(typeof attachment.createdAt).toBe('string');
		expect(Number.isNaN(Date.parse(attachment.createdAt))).toBe(false);
		for (const hidden of ['storageKey', 'status', 'expiresAt']) {
			expect(attachment).not.toHaveProperty(hidden);
		}
	});

	// A REALM:path owner resolved as a Labour would attach to the wrong thing or fail.
	it('attaches to a Scroll addressed by REALM:path', async () => {
		const attachment = await attach(owner, 'AM:runbook', 'a.txt', 'text/plain', Buffer.from('x'));
		const { attachments: onScroll } = await ok(owner, 'list_attachments', { on: 'AM:runbook' });
		expect(onScroll.map((a: { id: number }) => a.id)).toEqual([attachment.id]);
		expect((await ok(owner, 'list_attachments', { on: 'AM-1' })).attachments).toEqual([]);
	});

	it('removes an Attachment so it no longer lists or reads', async () => {
		const attachment = await attach(owner, 'AM-1', 'a.txt', 'text/plain', Buffer.from('x'));
		const removed = await ok(owner, 'remove_attachment', { id: attachment.id });
		expect(removed.attachment.id).toBe(attachment.id);
		expect((await ok(owner, 'list_attachments', { on: 'AM-1' })).attachments).toEqual([]);
		expect((await fail(owner, 'read_attachment', { id: attachment.id })).code).toBe('not_found');
	});
});

describe('read_attachment', () => {
	// Text-only output fails the block assertion; a wrong mimeType or re-encoded bytes fail the rest.
	it('returns a png as an image content block of the stored bytes', async () => {
		const attachment = await attach(owner, 'AM-1', 'pic.png', 'image/png', PNG);
		const result = await call(owner, 'read_attachment', { id: attachment.id });
		expect(result.isError).toBeFalsy();
		const image = result.content.find((part) => part.type === 'image') as any;
		expect(image).toBeDefined();
		expect(image.mimeType).toBe('image/png');
		expect(Buffer.from(image.data, 'base64').equals(PNG)).toBe(true);
		const data = result.structuredContent as any;
		expect(data.attachment.id).toBe(attachment.id);
		expect(data.download.url).toBeTypeOf('string');
		expect(data).not.toHaveProperty('text');
	});

	// Ignoring offset/limit returns the whole body; omitting total hides truncation from the agent.
	it('returns text honouring offset and limit, with the full total', async () => {
		const attachment = await attach(
			owner,
			'AM-1',
			'a.txt',
			'text/plain',
			Buffer.from('0123456789')
		);
		const slice = await ok(owner, 'read_attachment', { id: attachment.id, offset: 2, limit: 3 });
		expect(slice).toMatchObject({ text: '234', offset: 2, total: 10 });
		const whole = await ok(owner, 'read_attachment', { id: attachment.id });
		expect(whole).toMatchObject({ text: '0123456789', offset: 0, total: 10 });
	});

	// Inlining bytes of a pdf, or inventing a download for a URL, are the wrong shapes.
	it('returns only the attachment and download for another file type, only the attachment for a URL', async () => {
		const file = await attach(owner, 'AM-1', 'a.pdf', 'application/pdf', Buffer.from('%PDF'));
		const read = await ok(owner, 'read_attachment', { id: file.id });
		expect(read.attachment.id).toBe(file.id);
		expect(read.download.url).toBeTypeOf('string');
		expect(read).not.toHaveProperty('text');

		const { attachment } = await ok(owner, 'add_attachment', {
			on: 'AM-1',
			url: 'https://example.com/spec',
			title: 'Spec'
		});
		const link = await ok(owner, 'read_attachment', { id: attachment.id });
		expect(link.attachment).toMatchObject({ kind: 'url', url: 'https://example.com/spec' });
		expect(link).not.toHaveProperty('download');
	});
});

describe('absolute URLs', () => {
	// A relative signed URL is useless to an agent that cannot guess the origin.
	it('resolves the upload and download URLs against the server origin', async () => {
		const begun = await ok(owner, 'begin_upload', {
			on: 'AM-1',
			filename: 'a.txt',
			size: 1,
			mime: 'text/plain'
		});
		expect(begun.upload.url.startsWith(`${ORIGIN}/`)).toBe(true);
		await put(begun.id, Buffer.from('x'));
		await ok(owner, 'confirm_upload', { id: begun.id });
		const read = await ok(owner, 'read_attachment', { id: begun.id });
		expect(read.download.url.startsWith(`${ORIGIN}/`)).toBe(true);
		expect(typeof read.download.expiresAt).toBe('string');
		expect(typeof begun.upload.expiresAt).toBe('string');
	});
});

describe('access', () => {
	// Checking only read access would let a viewer write.
	it('lets a viewer list and read but forbids begin, add and remove', async () => {
		const attachment = await attach(owner, 'AM-1', 'a.txt', 'text/plain', Buffer.from('hi'));
		expect((await ok(viewer, 'list_attachments', { on: 'AM-1' })).attachments).toHaveLength(1);
		expect((await ok(viewer, 'read_attachment', { id: attachment.id })).text).toBe('hi');

		expect((await fail(viewer, 'begin_upload', begin)).code).toBe('forbidden');
		expect(
			(await fail(viewer, 'add_attachment', { on: 'AM-1', url: 'https://example.com' })).code
		).toBe('forbidden');
		expect((await fail(viewer, 'remove_attachment', { id: attachment.id })).code).toBe('forbidden');
	});

	// A forbidden answer would confirm the Realm exists.
	it('answers not_found to a non-member for the owner and for the Attachment', async () => {
		const attachment = await attach(owner, 'AM-1', 'a.txt', 'text/plain', Buffer.from('hi'));
		expect((await fail(stranger, 'list_attachments', { on: 'AM-1' })).code).toBe('not_found');
		expect((await fail(stranger, 'begin_upload', begin)).code).toBe('not_found');
		expect((await fail(stranger, 'read_attachment', { id: attachment.id })).code).toBe('not_found');
		expect((await fail(stranger, 'remove_attachment', { id: attachment.id })).code).toBe(
			'not_found'
		);
	});
});

describe('storage', () => {
	it('reports driver, availability and the byte cap', async () => {
		expect(await ok(viewer, 'storage_info')).toEqual({
			driver: 'local',
			available: true,
			maxBytes: MAX
		});
	});

	// Gating every tool on storage would break link Attachments during an outage.
	it('fails begin_upload and file reads as unavailable while URLs and listing keep working', async () => {
		const existing = await attach(owner, 'AM-1', 'a.txt', 'text/plain', Buffer.from('hi'));
		storageUp = false;

		expect((await fail(owner, 'begin_upload', begin)).code).toBe('unavailable');
		expect((await fail(owner, 'read_attachment', { id: existing.id })).code).toBe('unavailable');
		expect((await ok(owner, 'storage_info')).available).toBe(false);

		const { attachment } = await ok(owner, 'add_attachment', {
			on: 'AM-1',
			url: 'https://example.com/x'
		});
		expect(attachment.kind).toBe('url');
		const { attachments: listed } = await ok(owner, 'list_attachments', { on: 'AM-1' });
		expect(listed.map((a: { id: number }) => a.id).sort()).toEqual(
			[existing.id, attachment.id].sort()
		);
	});
});

describe('errors callers handle differently', () => {
	it('answers invalid to an unusable url and to an oversize file', async () => {
		expect((await fail(owner, 'add_attachment', { on: 'AM-1', url: 'not a url' })).code).toBe(
			'invalid'
		);
		expect(
			(
				await fail(owner, 'begin_upload', {
					on: 'AM-1',
					filename: 'big.bin',
					size: MAX + 1,
					mime: 'application/octet-stream'
				})
			).code
		).toBe('invalid');
	});

	it('answers not_found to an unknown Attachment id', async () => {
		expect((await fail(owner, 'read_attachment', { id: 999999 })).code).toBe('not_found');
	});
});
