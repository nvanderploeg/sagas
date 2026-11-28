import { openAttachment } from '#lib/server/ui/attachment-actions.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = (event) => openAttachment(event);
