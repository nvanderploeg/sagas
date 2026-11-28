import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {
	CallToolRequestSchema,
	ListResourcesRequestSchema,
	ListToolsRequestSchema,
	ReadResourceRequestSchema
} from '@modelcontextprotocol/sdk/types.js';
import type { AuthUser } from '../auth/users.ts';
import type { Db } from '../db/client.ts';
import { toolRegistry, type McpDeps } from './tool.ts';
import { registerRealmTools } from './tools/realms.ts';
import { registerQuestTools } from './tools/quests.ts';
import { registerRecurrenceTools } from './tools/recurrences.ts';
import { registerLabourTools } from './tools/labours.ts';
import { registerUserTools } from './tools/users.ts';
import { registerAttributeTools } from './tools/attributes.ts';
import { registerAppraisalTools } from './tools/appraisals.ts';
import { registerSurveyTools } from './tools/survey.ts';
import { registerSentimentTools } from './tools/sentiment.ts';
import { registerOutcomeTools } from './tools/outcomes.ts';
import { registerSkillTools } from './tools/skills.ts';
import { registerMemberTools } from './tools/members.ts';
import { registerScrollTools } from './tools/scrolls.ts';
import { registerAttachmentTools } from './tools/attachments.ts';
import { registerWebhookTools } from './tools/webhooks.ts';
import { registerBoardTools } from './tools/board.ts';
import { listUiResources, readUiResource } from './ui/resources.ts';

const INSTRUCTIONS = `sagas is a labour tracker. Vocabulary:
- Labour: one unit of work, addressed by its Labour key (AM-123, any case). Moving a Labour or renaming its Realm key gives it a new key; old keys stay Aliases that still resolve.
- Realm: a group of Labours with its own key and States. A Realm is private to its members: Membership gives a role (owner, editor or viewer), and a Realm you are not in does not exist for you. An Owner offers a role by username; the invitee sees it in list_offers and accepts. States are its board columns; Closed is built in and always last. A Labour is finished exactly when it is in Closed.
- Substate: an optional subdivision of a State. When a State has Substates, its Labours are always in one.
- Rank: a Labour's position within its State's board column, top first: the order people set on the board. To decide what comes next, run a Survey.
- Parent and Children: a Labour has at most one Parent.
- Recurrence: a Labour template with a cadence in a Realm. Finishing its Labour schedules the next at the next occurrence; each new Labour joins the Recurrence's Quests.
- Quest: a named, ordered set of Labours that belongs to one Realm (which decides who sees and edits it) and may list Labours from any Realm you can see; progress is its Closed Labours over all.
- Agent layer: data for agents, shown to people only in an Advanced view. Any member of a Realm may change its part of it; its writes record no Events.
- Attribute: a field a Realm defines for agents to set on its Labours (a scale, tags or text), with a rubric saying what each value means.
- Appraisal: an agent's Brief (one or two sentences summing up a Labour, returned with every Labour) and References for a Labour, stamped with the hash of the content it read; stale once that content changes.
- Link: evidence, blocks, relates or duplicates between two Labours; separate from Parent. Change with link_labours, read with get_labour.
- Survey: how to answer "what's next", "what matters most" or "what should I pick up". It scores Labours with weights over Attribute keys, tags members and built-in features, for one User and an optional query. It returns Labours by Score, shuffled by a temperature, and is kept with its results. Choose weights from the Realm's notes (get_realm) and Attributes (get_attributes).
- Score: a Labour's weighted sum in one Survey. Scores from different Surveys don't compare.
- Skill: an ability named once for the whole instance (vfx, combat-design). Users hold Skills at levels 1 to 5; Labours need them at levels.
- Sentiment: how a Realm's audience feels about what its Attributes name: for each scale Attribute and each tags member, a volume and a mood from -1 to +1, built from Pulses.
- Pulse: one report into a Sentiment: an amount and a mood about one key, with a note and evidence. Its weight halves every half-life. A Pulse for a key its Realm lacks stays unfiled until an agent files it.
- Affinity: a User's own Sentiment: what they tend to pick or skip, built from the Pulses sagas posts for their Outcomes. Read it with get_sentiment's user; the affinity feature scores Labours by it.
- Outcome: what became of a Labour a Survey returned: picked, skipped or done. report_outcomes records it.
- Scroll: a Markdown page in a Realm's wiki, addressed within its Realm by its Path (ops/release-process): its ancestors' Slugs and its own. Former Paths still resolve. [[path]] in a body links another Scroll; the Scrolls linking to one are its Backlinks.
- Attachment: a file or a URL owned by one Labour or one Scroll, named by its id. Upload a file with begin_upload, a PUT of the bytes to the returned URL, then confirm_upload; add a URL with add_attachment.
Arguments: an id is a JSON number; a string is always a key, a username or a Path. "me" names you wherever a User is asked for.
Every tool acts as the User of your API token (see whoami).
Telling a person about a Labour: name it by its key linked to its url, and sum it up with its brief, or one sentence of your own when it has none. Say it once, and offer the description and the rest instead of reciting them.`;

// Declare `tools` and `resources` without `listChanged`: a stateless server can never send that notification.
// `origin` is this server's public origin, which every `url` in a result starts with.
export function createMcpServer(db: Db, actor: AuthUser, origin: string, deps?: McpDeps): Server {
	const server = new Server(
		{ name: 'sagas', version: '0.1.0' },
		{ capabilities: { tools: {}, resources: {} }, instructions: INSTRUCTIONS }
	);
	const registry = toolRegistry(db, actor, origin, deps);
	registerLabourTools(registry.tools);
	registerRealmTools(registry.tools);
	registerQuestTools(registry.tools);
	registerRecurrenceTools(registry.tools);
	registerUserTools(registry.tools);
	registerAttributeTools(registry.tools);
	registerAppraisalTools(registry.tools);
	registerSurveyTools(registry.tools);
	registerOutcomeTools(registry.tools);
	registerSentimentTools(registry.tools);
	registerSkillTools(registry.tools);
	registerMemberTools(registry.tools);
	registerScrollTools(registry.tools);
	registerAttachmentTools(registry.tools);
	registerWebhookTools(registry.tools);
	registerBoardTools(registry.tools);
	server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: registry.list() }));
	server.setRequestHandler(ListResourcesRequestSchema, () => ({ resources: listUiResources() }));
	server.setRequestHandler(ReadResourceRequestSchema, (request) => {
		const found = readUiResource(request.params.uri);
		if (found === undefined) throw new Error(`No resource at ${request.params.uri}`);
		return found;
	});
	server.setRequestHandler(CallToolRequestSchema, (request) =>
		registry.call(request.params.name, request.params.arguments)
	);
	return server;
}

// Never reuse a server across requests: its tools act as one User, and a stateless transport
// serves one request.
export async function handleMcpRequest(
	db: Db,
	actor: AuthUser,
	origin: string,
	request: Request,
	message: unknown
) {
	const server = createMcpServer(db, actor, origin);
	const transport = new WebStandardStreamableHTTPServerTransport({
		sessionIdGenerator: undefined,
		enableJsonResponse: true
	});
	await server.connect(transport);
	try {
		return await transport.handleRequest(request, { parsedBody: message });
	} finally {
		await server.close();
	}
}
