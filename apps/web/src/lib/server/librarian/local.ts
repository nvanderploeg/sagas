import { and, eq, gt, inArray, isNotNull, or } from 'drizzle-orm';
import type { Db, Handle } from '../db/client.ts';
import {
	appraisals,
	attributes,
	comments,
	labourAttributes,
	labours,
	librarianMembers,
	pulses
} from '../db/schema.ts';
import { listComments } from '../domain/comments.ts';
import { getLabour } from '../domain/lookup.ts';
import type { Actor } from '../domain/write.ts';
import { appraise, HREF_MAX, REFS_MAX, type Reference } from '../agent/appraisals.ts';
import { dropUnusedMembers, type TagsSpec } from '../agent/attributes.ts';
import { filePulses, readSentiment } from '../agent/sentiment.ts';

const URL = /https?:\/\/[^\s<>()[\]{}"'`|\\^]+/g;
const TRAILING = /[.,;:!?*_~]+$/;

export function textUrls(texts: string[]): string[] {
	const seen = new Set<string>();
	for (const text of texts) {
		for (const match of text.matchAll(URL)) {
			const href = match[0].replace(TRAILING, '');
			if (href.length <= HREF_MAX) seen.add(href);
		}
	}
	return [...seen];
}

export async function labourUrls(db: Handle, labourId: number): Promise<string[]> {
	const labour = await getLabour(db, labourId);
	const bodies = (await listComments(db, labourId)).map((comment) => comment.body);
	return textUrls([labour.title, labour.description, ...bodies]);
}

export function mergeRefs(urls: string[], others: Reference[]): Reference[] {
	const refs: Reference[] = urls.map((href) => ({ href, label: null }));
	const seen = new Set(urls);
	for (const ref of others) {
		if (seen.has(ref.href)) continue;
		seen.add(ref.href);
		refs.push(ref);
	}
	return refs.slice(0, REFS_MAX);
}

const sameRefs = (a: Reference[], b: Reference[]) =>
	a.length === b.length &&
	a.every((ref, i) => ref.href === b[i].href && (ref.label ?? null) === (b[i].label ?? null));

// Never overwrite References another User set.
export async function writeTextRefs(db: Db, actor: Actor, labourId: number): Promise<boolean> {
	const current = (
		await db
			.select({ setBy: appraisals.setBy, refs: appraisals.refs })
			.from(appraisals)
			.where(eq(appraisals.labourId, labourId))
			.limit(1)
	)[0];
	if (current?.setBy != null && current.setBy !== actor.id) return false;
	const refs = mergeRefs(await labourUrls(db, labourId), []);
	if (sameRefs(refs, (current?.refs ?? []) as Reference[])) return false;
	await appraise(db, actor, [{ labourId, refs }]);
	return true;
}

export async function recentlyTouched(
	db: Handle,
	labourIds: number[],
	now: Date,
	windowMs: number
): Promise<Set<number>> {
	if (labourIds.length === 0) return new Set();
	const since = new Date(now.getTime() - windowMs);
	const changed = await db
		.select({ id: labours.id })
		.from(labours)
		.where(and(inArray(labours.id, labourIds), gt(labours.updatedAt, since)));
	const commented = await db
		.selectDistinct({ id: comments.labourId })
		.from(comments)
		.where(
			and(
				inArray(comments.labourId, labourIds),
				or(gt(comments.createdAt, since), gt(comments.updatedAt, since))
			)
		);
	return new Set([...changed, ...commented].map((row) => row.id));
}

export type Catalog = { scale: Set<string>; tags: Map<string, Set<string>> };

export async function readCatalog(db: Handle, realmId: number): Promise<Catalog> {
	const rows = await db
		.select({ key: attributes.key, kind: attributes.kind, spec: attributes.spec })
		.from(attributes)
		.where(eq(attributes.realmId, realmId));
	const catalog: Catalog = { scale: new Set(), tags: new Map() };
	for (const row of rows) {
		if (row.kind === 'scale') catalog.scale.add(row.key);
		if (row.kind === 'tags') {
			catalog.tags.set(row.key, new Set((row.spec as TagsSpec).members.map((m) => m.key)));
		}
	}
	return catalog;
}

const variants = (member: string) => {
	const forms = [`${member}s`, `${member}es`];
	if (member.endsWith('es')) forms.push(member.slice(0, -2));
	if (member.endsWith('s')) forms.push(member.slice(0, -1));
	return forms;
};

// Null when filing the raw key takes judgement.
export function resolveKey(rawKey: string, catalog: Catalog): string | null {
	const [attr, member] = rawKey.split(':');
	if (member === undefined) {
		if (catalog.scale.has(attr)) return attr;
		const owners = [...catalog.tags].filter(([, members]) => members.has(attr));
		return owners.length === 1 ? `${owners[0][0]}:${attr}` : null;
	}
	const members = catalog.tags.get(attr);
	if (members === undefined) return null;
	if (members.has(member)) return rawKey;
	const found = variants(member).filter((form) => members.has(form));
	return found.length === 1 ? `${attr}:${found[0]}` : null;
}

export async function refilePulses(db: Db, actor: Actor, realmId: number): Promise<number> {
	const { unfiled } = await readSentiment(db, realmId);
	if (unfiled.length === 0) return 0;
	const catalog = await readCatalog(db, realmId);
	let filed = 0;
	for (const { rawKey } of unfiled) {
		const key = resolveKey(rawKey, catalog);
		if (key !== null) filed += await filePulses(db, actor, realmId, rawKey, key);
	}
	return filed;
}

// A member met for the first time counts as seen then, so it gets the full grace.
export async function tendMembers(
	db: Db,
	actor: Actor,
	realmId: number,
	now: Date,
	idleMs: number
): Promise<string[]> {
	const rows = await db
		.select({ id: attributes.id, key: attributes.key, spec: attributes.spec })
		.from(attributes)
		.where(and(eq(attributes.realmId, realmId), eq(attributes.kind, 'tags')));
	const dropped: string[] = [];
	for (const row of rows) {
		const members = (row.spec as TagsSpec).members.map((member) => member.key);
		const live = new Set<string>();
		for (const { value } of await db
			.select({ value: labourAttributes.value })
			.from(labourAttributes)
			.where(eq(labourAttributes.attributeId, row.id))) {
			for (const key of value as string[]) live.add(key);
		}
		for (const { member } of await db
			.selectDistinct({ member: pulses.member })
			.from(pulses)
			.where(and(eq(pulses.attributeId, row.id), isNotNull(pulses.member)))) {
			live.add(member!);
		}

		const seen = new Map(
			(
				await db
					.select({ member: librarianMembers.member, seenAt: librarianMembers.seenAt })
					.from(librarianMembers)
					.where(eq(librarianMembers.attributeId, row.id))
			).map((entry) => [entry.member, entry.seenAt])
		);
		for (const member of members) {
			if (!live.has(member) && seen.has(member)) continue;
			await db
				.insert(librarianMembers)
				.values({ attributeId: row.id, member, seenAt: now })
				.onConflictDoUpdate({
					target: [librarianMembers.attributeId, librarianMembers.member],
					set: { seenAt: now }
				});
		}
		const gone = [...seen.keys()].filter((member) => !members.includes(member));
		if (gone.length > 0) {
			await db
				.delete(librarianMembers)
				.where(
					and(eq(librarianMembers.attributeId, row.id), inArray(librarianMembers.member, gone))
				);
		}

		const idle = members.filter((member) => {
			const at = seen.get(member);
			return !live.has(member) && at !== undefined && now.getTime() - at.getTime() >= idleMs;
		});
		if (idle.length === 0) continue;
		const removed = await dropUnusedMembers(
			db,
			actor,
			realmId,
			{ key: row.key, members: idle },
			now
		);
		if (removed.length > 0) {
			await db
				.delete(librarianMembers)
				.where(
					and(eq(librarianMembers.attributeId, row.id), inArray(librarianMembers.member, removed))
				);
		}
		dropped.push(...removed.map((member) => `${row.key}:${member}`));
	}
	return dropped;
}
