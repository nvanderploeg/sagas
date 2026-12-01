import { and, asc, eq, gt, min, ne } from 'drizzle-orm';
import type { Db } from '../db/client.ts';
import {
	eventCounter,
	eventRealms,
	events,
	librarianPasses,
	pulses,
	realms,
	users
} from '../db/schema.ts';
import { asSystem } from '../domain/access.ts';
import { listUnappraised } from '../agent/appraisals.ts';
import { readAttributes } from '../agent/attributes.ts';
import type { LibrarianConfig } from '../config.ts';
import { appraiseLabour, readRealmContext } from './appraise.ts';
import { createClaude } from './claude.ts';
import { addUsage, InferenceError, noUsage, type Inference, type Usage } from './inference.ts';
import { recentlyTouched, refilePulses, tendMembers, writeTextRefs } from './local.ts';
import { membersPrint, tendRealm, type TendOutcome } from './tend.ts';

export const USERNAME = 'librarian';
// A Labour a person touched this recently is left for the next pass.
export const QUIET_MS = 10 * 60 * 1000;

export type LibrarianDeps = {
	config: Pick<LibrarianConfig, 'intervalMs' | 'maxLabours' | 'maxMs' | 'idleMemberMs'>;
	inference: Inference | null;
	now?: () => Date;
};

type Realm = { id: number; key: string; name: string };

export type PassReport = {
	realm: string;
	mode: 'local' | 'full';
	complete: boolean;
	error: string | null;
	refs: number;
	refiled: number;
	droppedMembers: string[];
	appraised: number;
	stamped: number;
	links: number;
	pulses: number;
	waiting: number;
	failed: string[];
	// Parts of a model's answer the Realm could not take, such as a value outside its range.
	dropped: string[];
	tend: Omit<TendOutcome, 'usage'> | null;
	membersPrint: string;
	usage: Usage;
};

export function createInference(config: LibrarianConfig): Inference | null {
	if (config.apiKey === null) return null;
	return createClaude({ apiKey: config.apiKey, models: config.models });
}

let refused = false;

// The Agent user the Librarian acts as, made on first use. Null when the name belongs to a
// person or the Admin banned it, which stops the Librarian.
export async function ensureLibrarian(db: Db): Promise<number | null> {
	const found = (
		await db
			.select({ id: users.id, kind: users.kind, bannedAt: users.bannedAt })
			.from(users)
			.where(eq(users.username, USERNAME))
			.limit(1)
	)[0];
	if (found === undefined) {
		return (
			await db
				.insert(users)
				.values({ kind: 'agent', username: USERNAME, displayName: 'Librarian' })
				.returning({ id: users.id })
		)[0].id;
	}
	if (found.kind === 'agent' && found.bannedAt === null) return found.id;
	if (!refused) {
		refused = true;
		console.error(
			found.kind === 'agent'
				? 'sagas librarian is banned; it stays idle'
				: `sagas librarian cannot run: the username "${USERNAME}" belongs to a person`
		);
	}
	return null;
}

async function lastSeq(db: Db): Promise<number> {
	return (await db.select({ last: eventCounter.last }).from(eventCounter).limit(1))[0]?.last ?? 0;
}

// The rules are docs/librarian.md, Schedule.
export async function dueRealms(
	db: Db,
	librarianId: number,
	now: Date,
	intervalMs: number,
	full: boolean
): Promise<Realm[]> {
	const all = await db
		.select({ id: realms.id, key: realms.key, name: realms.name })
		.from(realms)
		.orderBy(asc(realms.id));
	const passes = new Map(
		(await db.select().from(librarianPasses)).map((pass) => [pass.realmId, pass])
	);
	const counter = await lastSeq(db);
	const oldest = (await db.select({ seq: min(events.seq) }).from(events))[0]?.seq ?? null;

	const due: { realm: Realm; since: number }[] = [];
	for (const realm of all) {
		const pass = passes.get(realm.id);
		if (pass === undefined) {
			due.push({ realm, since: -1 });
			continue;
		}
		if (now.getTime() - pass.finishedAt.getTime() < intervalMs) continue;
		const changed =
			!pass.complete ||
			(pass.mode === 'local' && full) ||
			(pass.seq < counter &&
				(oldest === null ||
					oldest > pass.seq + 1 ||
					(
						await db
							.select({ seq: eventRealms.seq })
							.from(eventRealms)
							.where(and(eq(eventRealms.realmId, realm.id), gt(eventRealms.seq, pass.seq)))
							.limit(1)
					).length > 0)) ||
			(
				await db
					.select({ id: pulses.id })
					.from(pulses)
					.where(
						and(
							eq(pulses.realmId, realm.id),
							gt(pulses.createdAt, pass.startedAt),
							ne(pulses.authorId, librarianId)
						)
					)
					.limit(1)
			).length > 0;
		if (changed) due.push({ realm, since: pass.finishedAt.getTime() });
	}
	return due.sort((a, b) => a.since - b.since).map((entry) => entry.realm);
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function runPass(
	db: Db,
	deps: LibrarianDeps,
	librarianId: number,
	realm: Realm
): Promise<PassReport> {
	const now = deps.now ?? (() => new Date());
	const startedAt = now();
	const deadline = startedAt.getTime() + deps.config.maxMs;
	const seq = await lastSeq(db);
	const actor = { id: librarianId };
	const inference = deps.inference;
	const previous = (
		await db
			.select({ report: librarianPasses.report })
			.from(librarianPasses)
			.where(eq(librarianPasses.realmId, realm.id))
			.limit(1)
	)[0]?.report as Partial<PassReport> | undefined;

	const report: PassReport = {
		realm: realm.key,
		mode: inference === null ? 'local' : 'full',
		complete: true,
		error: null,
		refs: 0,
		refiled: 0,
		droppedMembers: [],
		appraised: 0,
		stamped: 0,
		links: 0,
		pulses: 0,
		waiting: 0,
		failed: [],
		dropped: [],
		tend: null,
		membersPrint: '',
		usage: noUsage()
	};

	await asSystem(librarianId, async () => {
		const listed = (
			await listUnappraised(db, { realmId: realm.id }, { offset: 0, limit: 2 ** 31 - 1 })
		).items;
		const quiet = await recentlyTouched(
			db,
			listed.map((item) => item.labourId),
			startedAt,
			QUIET_MS
		);
		const ready = listed.filter((item) => !quiet.has(item.labourId));
		if (quiet.size > 0) report.complete = false;

		if (inference === null) {
			for (const item of ready) {
				if (item.reason === 'values') continue;
				try {
					if (await writeTextRefs(db, actor, item.labourId)) report.refs += 1;
				} catch (error) {
					report.failed.push(`${item.labourId}: ${message(error)}`);
				}
			}
		}

		report.refiled = await refilePulses(db, actor, realm.id);

		let healthy = true;
		if (inference !== null) {
			const context = await readRealmContext(db, realm);
			for (const item of ready) {
				if (report.appraised >= deps.config.maxLabours || now().getTime() >= deadline) {
					report.complete = false;
					break;
				}
				try {
					const outcome = await appraiseLabour(db, actor, inference, context, item.labourId);
					report.appraised += 1;
					if (outcome.stamped) report.stamped += 1;
					report.links += outcome.links;
					report.pulses += outcome.pulses;
					addUsage(report.usage, outcome.usage);
					report.dropped.push(...outcome.dropped.map((d) => `${item.labourId}: ${d}`));
				} catch (error) {
					if (error instanceof InferenceError && error.retryable) {
						report.complete = false;
						report.error = error.message;
						healthy = false;
						break;
					}
					report.failed.push(`${item.labourId}: ${message(error)}`);
				}
			}
			report.waiting = ready.length - report.appraised;

			if (healthy) {
				const attributes = await readAttributes(db, realm.id);
				try {
					const tend = await tendRealm(
						db,
						actor,
						inference,
						realm,
						context.system,
						previous?.membersPrint !== membersPrint(attributes),
						now()
					);
					if (tend.usage !== null) addUsage(report.usage, tend.usage);
					report.tend = {
						filed: tend.filed,
						added: tend.added,
						merged: tend.merged,
						dropped: tend.dropped
					};
				} catch (error) {
					report.error = message(error);
					if (error instanceof InferenceError && error.retryable) report.complete = false;
				}
			}
		}

		report.droppedMembers = await tendMembers(db, actor, realm.id, now(), deps.config.idleMemberMs);
		report.membersPrint = membersPrint(await readAttributes(db, realm.id));
	});

	const row = {
		seq,
		mode: report.mode,
		startedAt,
		finishedAt: now(),
		complete: report.complete,
		report,
		error: report.error
	};
	await db
		.insert(librarianPasses)
		.values({ realmId: realm.id, ...row })
		.onConflictDoUpdate({ target: librarianPasses.realmId, set: row });
	return report;
}

export async function tick(db: Db, deps: LibrarianDeps): Promise<PassReport[]> {
	const librarianId = await ensureLibrarian(db);
	if (librarianId === null) return [];
	const now = deps.now ?? (() => new Date());
	const due = await dueRealms(
		db,
		librarianId,
		now(),
		deps.config.intervalMs,
		deps.inference !== null
	);
	const reports: PassReport[] = [];
	for (const realm of due) {
		try {
			const report = await runPass(db, deps, librarianId, realm);
			reports.push(report);
			console.info(
				`sagas librarian ${report.mode} pass over ${realm.key}: ${report.appraised} appraised, ${report.refs} refs, ${report.refiled} refiled, ${report.pulses} pulses${report.error === null ? '' : `, stopped: ${report.error}`}`
			);
			if (report.error !== null && report.mode === 'full' && !report.complete) break;
		} catch (error) {
			console.error(`sagas librarian pass over ${realm.key} failed`, error);
		}
	}
	return reports;
}

// The first tick waits `firstMs`, so the embedding model has loaded before a pass surveys for
// related Labours.
export function scheduleLibrarian(
	db: Db,
	deps: LibrarianDeps & { tickMs: number; firstMs?: number }
): () => Promise<void> {
	let running: Promise<unknown> = Promise.resolve();
	let busy = false;
	const run = () => {
		if (busy) return;
		busy = true;
		running = tick(db, deps)
			.catch((error: unknown) => console.error('sagas librarian tick failed', error))
			.finally(() => {
				busy = false;
			});
	};
	let timer: ReturnType<typeof setInterval> | undefined;
	const first = setTimeout(() => {
		run();
		timer = setInterval(run, deps.tickMs);
		timer.unref();
	}, deps.firstMs ?? 60_000);
	first.unref();
	return async () => {
		clearTimeout(first);
		clearInterval(timer);
		await running;
	};
}
