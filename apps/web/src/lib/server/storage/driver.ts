import type { Readable } from 'node:stream';

export type UploadIntent = {
	method: 'PUT';
	url: string;
	headers: Record<string, string>;
	expiresAt: Date;
};
export type DownloadIntent = { method: 'GET'; url: string; expiresAt: Date };
export type StorageCapabilities = {
	enforcesSize: boolean;
	verifiesSha256: boolean;
	maxExpiryMs: number;
	needsCors: boolean;
	proxied: boolean;
};
export type ObjectStat = { size: number };

export interface StorageDriver {
	readonly name: 'local';
	readonly maxBytes: number;
	readonly capabilities: StorageCapabilities;
	presignUpload(
		key: string,
		o: { size: number; contentType: string; sha256?: string; expiresInMs?: number }
	): UploadIntent;
	presignDownload(
		key: string,
		o: { filename: string; contentType: string; expiresInMs?: number }
	): DownloadIntent;
	stat(key: string): Promise<ObjectStat | null>;
	delete(key: string): Promise<void>;
	check(): Promise<void>;
	put(key: string, body: Readable, o: { size: number; sha256?: string }): Promise<void>;
	get(key: string): Promise<Readable | null>;
	// A driver that signs its own URLs implements this; it throws StorageError(403) on a bad URL.
	verify?(
		method: string,
		key: string,
		search: URLSearchParams,
		now: number
	): Record<string, string>;
}

export class StorageError extends Error {
	constructor(
		readonly status: 400 | 403 | 404 | 413 | 422 | 503,
		message: string
	) {
		super(message);
	}
}
