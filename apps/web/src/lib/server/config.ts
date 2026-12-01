import { resolve } from 'node:path';

export function databaseUrl(): string {
	const url = process.env.DATABASE_URL;
	if (!url) throw new Error('DATABASE_URL is not set');
	return url;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function positiveNumber(name: string, raw: string | undefined, fallback: number): number {
	if (raw === undefined || raw.trim() === '') return fallback;
	const value = Number(raw);
	if (!Number.isFinite(value) || value <= 0) {
		throw new Error(`${name} must be a positive number, got "${raw}"`);
	}
	return value;
}

export const eventRetentionMs =
	positiveNumber('EVENT_RETENTION_DAYS', process.env.EVENT_RETENTION_DAYS, 7) * DAY_MS;

export const surveyRetentionMs =
	positiveNumber('SURVEY_RETENTION_DAYS', process.env.SURVEY_RETENTION_DAYS, 30) * DAY_MS;

export const streamHeartbeatMs = positiveNumber(
	'STREAM_HEARTBEAT_MS',
	process.env.STREAM_HEARTBEAT_MS,
	25_000
);

// Domain of the shared session cookie, such as `.nanzero.com`; unset gives a host-only cookie.
export const authCookieDomain = process.env.AUTH_COOKIE_DOMAIN?.trim() || undefined;

export const firebaseProjectId = process.env.FIREBASE_PROJECT_ID?.trim() || 'runestone-d3a35';

// Public web config the sign-in page hands to the Firebase client SDK.
export const firebaseWebConfig = {
	apiKey: process.env.FIREBASE_WEB_API_KEY?.trim() ?? '',
	authDomain: process.env.FIREBASE_AUTH_DOMAIN?.trim() || `${firebaseProjectId}.firebaseapp.com`,
	projectId: firebaseProjectId,
	appId: process.env.FIREBASE_APP_ID?.trim() || undefined
};

export function parseAdminEmails(raw: string | undefined): Set<string> {
	return new Set(
		(raw ?? '')
			.split(',')
			.map((email) => email.trim().toLowerCase())
			.filter((email) => email !== '')
	);
}

// A signed-in User with one of these verified emails is an Admin.
export const adminEmails = parseAdminEmails(process.env.ADMIN_EMAILS);

export const embeddingModelDir = resolve(process.env.EMBEDDING_MODEL_DIR ?? 'models');

function positiveInteger(name: string, raw: string | undefined, fallback: number): number {
	if (raw === undefined || raw.trim() === '') return fallback;
	const value = Number(raw);
	if (!Number.isInteger(value) || value <= 0) {
		throw new Error(`${name} must be a positive integer, got "${raw}"`);
	}
	return value;
}

export const embeddingThreads = positiveInteger(
	'EMBEDDING_THREADS',
	process.env.EMBEDDING_THREADS,
	2
);

export function parseWebhookKey(raw: string | undefined): Buffer | undefined {
	if (raw === undefined || raw.trim() === '') return undefined;
	const text = raw.trim();
	const key = Buffer.from(text, 'base64');
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text) || key.length !== 32) {
		throw new Error('WEBHOOK_KEY must be 32 bytes in base64');
	}
	return key;
}

export const webhookKey = parseWebhookKey(process.env.WEBHOOK_KEY);

export const webhookMaxPerUser = positiveInteger(
	'WEBHOOK_MAX_PER_USER',
	process.env.WEBHOOK_MAX_PER_USER,
	10
);

export const webhookMax = positiveInteger('WEBHOOK_MAX', process.env.WEBHOOK_MAX, 50);

export const webhookAllowPrivate = process.env.WEBHOOK_ALLOW_PRIVATE === 'true';

export const webhookConcurrency = positiveInteger(
	'WEBHOOK_CONCURRENCY',
	process.env.WEBHOOK_CONCURRENCY,
	4
);

export const webhookDisableAfterMs =
	positiveNumber('WEBHOOK_DISABLE_AFTER_HOURS', process.env.WEBHOOK_DISABLE_AFTER_HOURS, 72) *
	HOUR_MS;

const MIB = 1024 ** 2;

// Caps the upload; the unpacked bundle may be four times this.
export const importMaxBytes = positiveInteger(
	'SAGAS_IMPORT_MAX_BYTES',
	process.env.SAGAS_IMPORT_MAX_BYTES,
	200 * MIB
);

export type StorageConfig = {
	driver: 'local';
	dir: string;
	prefix: string;
	maxBytes: number;
	secret: Buffer | undefined;
};

export function parseStorageConfig(env: Record<string, string | undefined>): StorageConfig {
	const driver = env.SAGAS_STORAGE_DRIVER?.trim() ?? '';
	if (driver !== '' && driver !== 'local') {
		throw new Error(`SAGAS_STORAGE_DRIVER must be "local", got "${driver}"`);
	}
	const prefix = env.SAGAS_STORAGE_PREFIX ?? '';
	if (prefix !== '' && !/^[A-Za-z0-9_-]+\/?$/.test(prefix)) {
		throw new Error(
			`SAGAS_STORAGE_PREFIX must match [A-Za-z0-9_-]+ with an optional "/", got "${prefix}"`
		);
	}
	const secret = env.SAGAS_STORAGE_SECRET;
	if (secret && secret.length < 32) {
		throw new Error('SAGAS_STORAGE_SECRET must be at least 32 characters');
	}
	return {
		driver: 'local',
		dir: resolve(env.SAGAS_STORAGE_DIR?.trim() || '/data/files'),
		prefix,
		maxBytes: positiveInteger('SAGAS_STORAGE_MAX_BYTES', env.SAGAS_STORAGE_MAX_BYTES, 25 * MIB),
		secret: secret ? Buffer.from(secret, 'utf8') : undefined
	};
}

export const storageConfig = parseStorageConfig(process.env);

const BODY_LIMIT_UNITS: Record<string, number> = { '': 1, K: 1024, M: MIB, G: 1024 * MIB };

// adapter-node refuses a request body over BODY_SIZE_LIMIT; a file at the cap needs headroom.
export function checkBodySizeLimit(maxBytes: number, raw: string | undefined): void {
	const text = raw?.trim() || '512K';
	let limit = Infinity;
	if (text !== 'Infinity') {
		const match = /^(\d+)([KMGkmg]?)$/.exec(text);
		if (!match) {
			throw new Error(`BODY_SIZE_LIMIT must be bytes, K, M, G or Infinity, got "${text}"`);
		}
		limit = Number(match[1]) * BODY_LIMIT_UNITS[match[2].toUpperCase()];
	}
	if (maxBytes > limit - MIB) {
		throw new Error(
			`SAGAS_STORAGE_MAX_BYTES (${maxBytes}) must be at least 1 MiB below BODY_SIZE_LIMIT (${text})`
		);
	}
}

export type LibrarianConfig = {
	enabled: boolean;
	tickMs: number;
	intervalMs: number;
	maxLabours: number;
	maxMs: number;
	idleMemberMs: number;
	provider: 'claude';
	apiKey: string | null;
	models: { appraise: string; tend: string };
};

export function parseLibrarianConfig(env: NodeJS.ProcessEnv): LibrarianConfig {
	const provider = env.LIBRARIAN_PROVIDER?.trim() || 'claude';
	if (provider !== 'claude') {
		throw new Error(`LIBRARIAN_PROVIDER must be claude, got "${provider}"`);
	}
	return {
		enabled: env.LIBRARIAN_ENABLED?.trim() !== 'false',
		tickMs: positiveNumber('LIBRARIAN_TICK_MINUTES', env.LIBRARIAN_TICK_MINUTES, 60) * 60_000,
		intervalMs:
			positiveNumber('LIBRARIAN_INTERVAL_HOURS', env.LIBRARIAN_INTERVAL_HOURS, 24) * HOUR_MS,
		maxLabours: positiveInteger('LIBRARIAN_MAX_LABOURS', env.LIBRARIAN_MAX_LABOURS, 100),
		maxMs: positiveNumber('LIBRARIAN_MAX_MINUTES', env.LIBRARIAN_MAX_MINUTES, 15) * 60_000,
		idleMemberMs:
			positiveNumber('LIBRARIAN_MEMBER_IDLE_DAYS', env.LIBRARIAN_MEMBER_IDLE_DAYS, 90) * DAY_MS,
		provider,
		apiKey: env.ANTHROPIC_API_KEY?.trim() || null,
		models: {
			appraise: env.LIBRARIAN_APPRAISE_MODEL?.trim() || 'claude-haiku-5-5',
			tend: env.LIBRARIAN_TEND_MODEL?.trim() || 'claude-sonnet-5-5'
		}
	};
}

export const librarianConfig = parseLibrarianConfig(process.env);
