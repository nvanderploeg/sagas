# sagas

A labour tracker for a small team, self-hosted as one container against a PostgreSQL database. Sister to workstate: workstate shows agents' live work, sagas holds the labours that work is for. Terms below are binding vocabulary.

## Language

**User**:
A person or agent who can act in sagas. Has a kind of `human` or `agent`. Owners, assignees and audit entries all point at Users. A human signs in with Firebase (Google or an emailed link) and is linked to a Firebase uid; a first sign-in links to the User already holding that verified email, otherwise creates one. Anyone with a Firebase account may sign in. Each User has a Realm limit, 1 by default, on the Realms they may create.

**Agent user**:
A User of kind `agent`. Has no Firebase account and signs in only with API tokens. Can own and be assigned Labours like any human.

**Admin**:
A User who can manage Users: set an email, a Realm limit, create Agent users, assign a Realm's Owner. A User whose verified email is in `ADMIN_EMAILS` is an Admin when they sign in.

**Data bundle**:
A single .zip an Admin exports to move the instance: a consistent snapshot of every table and `manifest.json` (format, app version, schema level, each file's size and sha256). Importing one replaces all data in one transaction. The contract is `docs/data-bundle.md`. A bundle from the SQLite build imports too.

**API token**:
A secret a User creates to call sagas without a browser session, as the MCP server does. The server keeps only its hash. It acts as that User.

**OAuth client**:
An app that registered itself to connect on a User's behalf, such as claude.ai; known by its client id.

**Connection**:
One User's consent to one OAuth client: an access token that is an API token, plus a refresh token. Revoking either revokes the Connection.

**Realm**:
A group of Labours with its own Realm key and State set.

**Membership**:
One User's role in one Realm: `owner`, `editor` or `viewer`. A Realm is private to its active members, Admins included; an Admin may make any User an Owner of any Realm without becoming a member, and still cannot read it. The contract is the `product/realm-access` Scroll.

**Offer**:
A pending Membership an Owner makes to a User by username. Grants nothing until the invitee accepts; declining or withdrawing deletes it.

**Realm limit**:
How many Realms a User may create, 1 by default; an Admin changes it. Creating past it is refused. It counts Realms the User created, not Realms they joined. Agent users cannot create Realms at all.

**Realm key**:
2–6 letters or digits starting with a letter, unique across the instance, stored uppercase. Renaming one keeps the old key as an Alias for every Labour in the Realm.

**Labour**:
One unit of tracked work. Has an internal ID that never changes; every relation (parent, Quest, workstate link) points at that, never at the Labour key.

**Labour key**:
`<Realm key>-<number>` (`AM-123`), the human-facing address of a Labour. Accepted in any case. The number comes from a per-Realm counter that only rises; numbers are never reused.

**Alias**:
A Labour key that a Labour used to have. Resolves to the Labour forever. Moving a Labour to another Realm gives it a new Labour key and makes the old one an Alias.

**Owner**:
The User accountable for a Labour.

**Assignee**:
The User who takes the next step on a Labour. May be empty.

**Label**:
A short lowercase tag on a Labour, such as `bug` or `wayfinder:map`; a `:` separates a namespace from a name. Labels are free-form: using one creates it, and a Labour carries at most 20.

**Comment**:
A Markdown note on a Labour, kept with its author and time. Oldest first; only its author can edit or delete it, and it goes when the Labour does.

**Parent**:
The one Labour another Labour sits under. A Labour has at most one Parent; the parent chain never loops.

**Child**:
A Labour whose Parent is the given Labour.

**State**:
A Realm-defined stage of a Labour: key, label, color, icon, position and whether it is open. A Realm's States are its board columns. States carry no meaning beyond their label, except Closed and open.

**Open**:
A State the Realm marks as ready to move forward. A State that still needs grooming, such as a backlog, is not open, and its Labours are still unfinished. Home lists only a User's Labours in open States. A Survey offers every Labour not Closed, and keeps to open States only when asked. New States start open; Closed is never open.
_Avoid_: using "open" for "not Closed"; say unfinished.

**Next States**:
The States a Realm lists as the usual moves from a State (To do → In Progress; In Progress → To do or Review). Hints only: an agent reads them to pick a move, and the Labour page shows them as buttons under the State field. Any Labour can still be moved to any State.

**Unfinished**:
Not in Closed. A blocker blocks until it is finished, whether or not its State is open.

**Closed**:
The built-in State every Realm has, always last, which cannot be renamed or removed. A Labour is finished exactly when it is in Closed.

**Initial State**:
The State a new Labour lands in. Each Realm picks its own; it can't be Closed.

**Substate**:
An optional subdivision of one State (`In Progress › Code review`), configured per Realm, Closed included. When a State has Substates, a Labour in that State is always in one of them, and the State names a default Substate to land in.

**Rank**:
A Labour's position within its State's board column, set by dragging: the order people give the column. Which Labour to work on next is a Survey's question.

**Quest**:
A named, ordered set of Labours with a description and an Owner. It belongs to one Realm, which decides who sees and edits it, and its Labours may be in any Realm. Its Owner is a member of that Realm. A Labour can be in any number of Quests. Membership is explicit: adding a Labour never adds its Children. A Quest has no State; its progress is its Closed Labours over all its Labours. An Owner or Realm editor may archive a Quest: it leaves the active Quest list and Home but keeps its Labours and can be restored. Archiving is independent of progress.

**Recurrence**:
A schedule in a Realm that creates a Labour from its own title, description, Owner, Assignee and Labels, and adds it to the Quests it lists. It creates the first Labour on its start date. When that Labour is finished, the next is created at the first occurrence after that moment; occurrences that passed while a Labour was unfinished are skipped, so only one is ever unfinished. Occurrences are local midnights in the Recurrence's timezone; a month day past the end of a month falls on its last day. Pausing stops it; deleting it keeps its Labours.

**Scroll**:
A Markdown page in a Realm's wiki. Scrolls form a tree: a Scroll has at most one parent Scroll in the same Realm, and siblings are ordered by drag. The Realm's roles decide who reads and edits them. The contract is `docs/scrolls.md`.
_Avoid_: page, doc, wiki entry

**Slug**:
A Scroll's own lowercase name in its path, unique among its siblings (`release-process`).

**Path**:
A Scroll's address within its Realm: its ancestors' Slugs and its own, joined by `/` (`ops/release-process`). Every Path a Scroll has held keeps resolving to it; a current Path wins over an old one.

**Scroll link**:
`[[path]]` or `[[path|label]]` in a Scroll's body, naming another Scroll of the same Realm by Path.

**Backlink**:
A Scroll that names a Scroll by Scroll link, or a Labour by its key, listed on the page it names. Unlike Mentions, people see Backlinks.

**Attachment**:
A file or a URL owned by one Labour or one Scroll. A file Attachment's bytes live in the Storage driver under its Storage key; a URL Attachment holds only the address and an optional title.
_Avoid_: not to be confused with Reference (agent layer) or Link

**Storage driver**:
The pluggable backend that holds Attachment bytes: local disk or an object store.

**Storage key**:
The opaque name a file Attachment's bytes have in the Storage driver. It is unique, and is queued for deletion when the Attachment goes.

**Agent layer**:
What sagas holds for agents rather than people: Attributes, Appraisals, Links, Mentions, Skills, Sentiment, Affinity, Surveys and Outcomes. Any member of a Realm may change its part of it, whoever set it; each value keeps who set it, through which API token, and when. The contract is the `product/agent-layer` Scroll.

**Advanced view**:
The switch that shows the agent layer beside what it describes. Off by default; the agent layer shows nowhere else.

**Attribute**:
A value a Realm defines for agents to set on its Labours: a `scale` (an integer range), `tags` (members from the Attribute's own list) or `text`. Its rubric says what each value means. A Realm has at most 32.

**Appraisal**:
An agent's reading of one Labour: its Brief and References, stamped with a hash of the content it read. Stale once the Labour's title, description, Labels or Comments change.

**Brief**:
One or two sentences an agent writes about a Labour for other agents to scan.

**Reference**:
A URL or repository path an agent attaches to a Labour.

**Link**:
A typed connection from one Labour to another: `evidence` (it supports the other), `blocks`, `relates` or `duplicates`. Separate from Parent and Children.

**Mention**:
A Labour key or `@username` in a Labour's description or a Comment, kept with when it first appeared there. sagas derives Mentions from the text; nobody writes them.

**Skill**:
An ability named once for the whole instance, such as `vfx`. A User holds Skills at levels 1–5, and a Labour can need Skills at levels.

**Sentiment**:
How a Realm's audience feels about what its Attributes name: for each `scale` Attribute and each `tags` member, a volume and a mood from −1 to +1, built from Pulses.

**Pulse**:
One report into a Sentiment or an Affinity: an amount and a mood about one key, with a note and evidence. Its weight halves every half-life; a Pulse without one never fades. A Pulse for a key its Realm lacks is unfiled until an agent files it under one.

**Affinity**:
A User's own Sentiment: what they tend to pick or skip, built from the Pulses sagas posts for their Outcomes.

**Survey**:
How an agent answers what to work on next: a request that scores Labours with weights over Attribute keys, `tags` members and built-in features, for one User and an optional query. It returns Labours by Score, shuffled by a temperature, and is kept with its results for 30 days by default.

**Score**:
A Labour's weighted sum in one Survey. Scores from different Surveys don't compare.
_Avoid_: rank, priority

**Outcome**:
What became of a Labour a Survey returned: `picked`, `skipped` or `done`.

**Feeder**:
An Agent user that posts Pulses from what it watches, such as a Discord server or a forum.

**Librarian**:
The Agent user `librarian`, run by the server, that keeps the agent layer current: it appraises Labours, turns reports into Pulses, files unfiled Pulses and tends each Realm's Attributes. It is the feeder for a Realm's own tickets. It works every Realm with Owner rights and no Membership, but only inside its own pass; a token for the same User gets no such rights. Each Realm gets at most one pass a day, and only once something changed. Without a model it does only the local work. Its role is the `product/librarian` Scroll; how the server runs it is `docs/librarian.md`.

**Pass**:
One run of the Librarian over one Realm, recorded with what it did and whether it left work.

**Webhook**:
A URL a User registers so sagas POSTs it the Events it subscribes to, by Event type and Realm. Its Owner or an Admin manages it. The contract is `docs/webhooks.md`.

**Delivery**:
One signed POST to a Webhook, carrying the next Events it has not received, in seq order. Retried until it succeeds, so a receiver may get the same Events twice.

**Webhook secret**:
The key sagas signs a Webhook's Deliveries with. Shown once; stored encrypted, not hashed, as sagas must read it back to sign.
