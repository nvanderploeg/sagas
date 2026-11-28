const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ULID_LENGTH = 26;
const TIME_LENGTH = 10;
const PREFIX = /^[A-Za-z0-9_-]*\/?$/;
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export function ulid(now: number, random: () => number): string {
	let time = Math.floor(now);
	let head = '';
	for (let i = 0; i < TIME_LENGTH; i++) {
		head = ALPHABET[time % 32] + head;
		time = Math.floor(time / 32);
	}
	let tail = '';
	for (let i = 0; i < ULID_LENGTH - TIME_LENGTH; i++) {
		tail += ALPHABET[Math.min(31, Math.floor(random() * 32))];
	}
	return head + tail;
}

export function newKey(prefix: string, now: number, random: () => number): string {
	return prefix + ulid(now, random);
}

export function parseKey(key: string): { prefix: string; ulid: string } | null {
	if (key.length < ULID_LENGTH) return null;
	const prefix = key.slice(0, -ULID_LENGTH);
	const id = key.slice(-ULID_LENGTH);
	if (!PREFIX.test(prefix) || !ULID.test(id)) return null;
	return { prefix, ulid: id };
}
