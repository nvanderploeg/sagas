# Librarian

The server's own Agent user, which keeps every Realm's agent layer current. Its role is the
`product/librarian` Scroll; this is how the server runs it. Code: `apps/web/src/lib/server/librarian/`.

## Identity and access

- It acts as the Agent user `librarian`, which it makes on first use. If a person holds that
  username, or an Admin bans the user, it stays idle and logs why once.
- It works in every Realm, with Owner rights and no Membership. The grant (`asSystem` in
  `domain/access.ts`) holds only inside the Librarian's own in-process calls. A request
  authenticated as `librarian`, through an API token for example, gets only that user's own
  Memberships.
- It writes only the agent layer, so its work records no Events and leaves `updatedAt` alone.

## Schedule

A timer ticks every `LIBRARIAN_TICK_MINUTES` (60), the first time a minute after start. Each tick
runs every due Realm in turn, never-passed Realms first and then the longest waiting. A Realm is
due when it has never had a pass, or when its last pass finished at least `LIBRARIAN_INTERVAL_HOURS`
(24) ago and since then:

- an Event touched the Realm, or Events newer than its last pass were pruned, so it cannot tell;
- a User other than the Librarian posted a Pulse to it;
- the pass ended with work left (`complete: false`); or
- the pass ran in local mode and a model is now configured.

A tick that finds a tick still running skips. A full pass that stops because the provider failed
ends the tick.

## Modes

A full pass needs `ANTHROPIC_API_KEY`. Without it, every pass is local. Both modes do the local
work.

| Step                                                                                                                                   | Local                                                | Full                                          |
| -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | --------------------------------------------- |
| References: every http(s) URL in the title, description and Comments                                                                   | ✓, only where none are set or the Librarian set them | ✓, together with the model's repository paths |
| Refile: unfiled raw keys that plainly name a key (the key itself, a bare member of exactly one `tags` Attribute, a singular or plural) | ✓                                                    | ✓                                             |
| Appraise: Brief, values, needs, Links, and Pulses for reports                                                                          |                                                      | ✓                                             |
| Tend with the model: filing, adding recurring themes as members, merging members                                                       |                                                      | ✓                                             |
| Drop members no Labour has held and no Pulse has named for `LIBRARIAN_MEMBER_IDLE_DAYS` (90)                                           | ✓                                                    | ✓                                             |

Pulse decay and pruning need no pass. Decay is computed when Pulses are read, and the agent
pruner deletes faded Pulses every hour.

## A pass

1. List the Realm's Labours from `listUnappraised`. A Labour whose title, fields or Comments
   changed in the last 10 minutes waits for the next pass, which marks this pass incomplete.
2. In local mode, write text References.
3. Refile what resolves without judgement.
4. In full mode, appraise each listed Labour until `LIBRARIAN_MAX_LABOURS` (100) or
   `LIBRARIAN_MAX_MINUTES` (15) runs out:
   - take `content_hash`, then read the Labour, its Comments, its agent layer and up to 8
     related Labours from a Survey weighting `similarity` and `keywords`;
   - ask the `appraise` model, then keep only what is valid for the Realm;
   - write it with `stamp`, so an edit made meanwhile leaves the Labour unstamped;
   - Link only to the Labours offered as related; post a report's Pulses with
     `ref: "labour:<id>"` and the Labour as evidence.
5. In full mode, when Pulses are still unfiled or the member lists changed since the last pass,
   ask the `tend` model once. A new member needs its raw keys to carry 3 Pulses, or volume at the
   Realm's `loudness`.
6. Drop idle members.
7. Save the pass to `librarian_passes`.

Rules it keeps:

- A value a person set is never changed. A stale value an agent set that the model does not
  confirm is cleared, so the Labour does not come back every pass.
- `mergeMember` and `dropUnusedMembers` leave `revised_at` alone, since no Labour needs
  judging again. A member added by tending revises its Attribute, so its values come back for
  appraisal.
- A model failure that will repeat (a refusal, an answer that does not parse) skips that Labour.
  A failure of the provider (rate limit, outage, bad key) stops the pass incomplete; the next tick
  retries once the interval is up.

## Inference

`Inference` (`librarian/inference.ts`) is the only seam to a model vendor: `complete({ task,
system, prompt, schema })` returns the answer parsed against a Zod schema, with token usage. A
connector for a local model, OpenAI or Google implements it and adds itself to
`createInference`. The schemas use only objects, arrays, strings, numbers, booleans, enums and
nullable fields; the Librarian checks ranges itself.

The Claude connector uses structured outputs. `system` is the same for every request of one
Realm's pass, and is cached.

| Task       | Model                                          | Effort | Refusal fallback       |
| ---------- | ---------------------------------------------- | ------ | ---------------------- |
| `appraise` | `LIBRARIAN_APPRAISE_MODEL`, `claude-haiku-5-5` | medium | None on Haiku          |
| `tend`     | `LIBRARIAN_TEND_MODEL`, `claude-sonnet-5-5`    | high   | `fallbacks: "default"` |

## Tables

### `librarian_passes`

One row per Realm, its last pass.

| Column                      | Meaning                                                                                          |
| --------------------------- | ------------------------------------------------------------------------------------------------ |
| `realm_id`                  | The Realm                                                                                        |
| `seq`                       | The newest Event seq when the pass began                                                         |
| `mode`                      | `local` or `full`                                                                                |
| `started_at`, `finished_at` | Epoch milliseconds                                                                               |
| `complete`                  | False when work was left                                                                         |
| `report`                    | What the pass did: counts, dropped items, failures, token usage and a digest of the member lists |
| `error`                     | Why a full pass stopped, or null                                                                 |

### `librarian_members`

When the Librarian last saw each `tags` member held or named, by `(attribute_id, member)`. A
member is seen the first time the Librarian meets it, so a new member gets the full grace.

## Configuration

| Variable                                           | Default                                 | Meaning                                        |
| -------------------------------------------------- | --------------------------------------- | ---------------------------------------------- |
| `LIBRARIAN_ENABLED`                                | `true`                                  | `false` stops the timer                        |
| `LIBRARIAN_TICK_MINUTES`                           | 60                                      | How often it looks for due Realms              |
| `LIBRARIAN_INTERVAL_HOURS`                         | 24                                      | The least time between two passes over a Realm |
| `LIBRARIAN_MAX_LABOURS`                            | 100                                     | Appraisals per pass                            |
| `LIBRARIAN_MAX_MINUTES`                            | 15                                      | Appraising time per pass                       |
| `LIBRARIAN_MEMBER_IDLE_DAYS`                       | 90                                      | Unused time before a member is dropped         |
| `LIBRARIAN_PROVIDER`                               | `claude`                                | The connector; `claude` is the only one        |
| `ANTHROPIC_API_KEY`                                | unset                                   | Turns on full mode                             |
| `LIBRARIAN_APPRAISE_MODEL`, `LIBRARIAN_TEND_MODEL` | `claude-haiku-5-5`, `claude-sonnet-5-5` | The models per task                            |
