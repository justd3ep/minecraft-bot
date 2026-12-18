# Cooperative building: stage 3

Stage 3 connects boss-owned designs to creative workers: import/generate once, inspect the selected site, build dependency batches through the action gateway, remove owned temporary supports, then verify every target and opening. Workers obtain bounded HTTP assignments and need no local schematic files or LLM credentials.

Stage 4 recovery is now implemented; see the [recovery/control guide](COOPERATIVE_BUILD_STAGE_4.md). Current processes use protocol/stage 4; this construction setup remains valid.

Automated tests use two worker clients, a shared simulated world, and Mineflayer's actual creative-inventory, generic-placement, and placement-acknowledgement plugins. **A live Minecraft acceptance build has not been run.** Execution defaults off; existing running bots and private databases were not reconfigured. Keep the original standalone instances stopped when testing a team on the same site: their actions do not participate in team reservations.

## Enable a team

Use the [profile setup guide](COOPERATIVE_BUILD_STAGE_1.md) and matching current source for every process. The protocol is version 4. In the boss profile:

```dotenv
BOT_ROLE=boss
MC_HOST=your-server-address
MC_PORT=25565
MC_VERSION=26.1
TEAM_ID=builders
TEAM_WORLD_EPOCH=your-world-epoch
TEAM_ENROLLMENT_TOKEN=<shared-generated-secret>
TEAM_CONTROL_TOKEN=<different-boss-only-secret>
TEAM_EXECUTION_ENABLED=true
AUTHORIZED_PLAYERS=YourMinecraftName
ALLOW_ALL_PLAYERS=false
```

Use the actual version supported by your server/client setup. Imports require an explicit registry version. The enrollment credential belongs in worker profiles too; the control credential must remain boss-only. The control credential enables HTTP administration; an interactive boss terminal already has local authority and does not require it.

Workers keep `BOT_ROLE=worker`, their shared team/world settings and coordinator URL. They use the boss-assigned Minecraft username and authoritative server/version settings. Allow those generated names on the Minecraft whitelist if needed. Separate profiles/folder copies still enroll automatically.

Start the boss, then workers with their chosen `BOT_ENV_FILE` and `npm start`. Enabled workers now join Minecraft through the team runtime. They never load standalone task restoration, survival reflexes, or independent LLM planning. A worker that joins in survival stays online without accepting work so you can put it in creative mode from the Minecraft server console. It then reports the server-confirmed mode/version/dimension and takes compatible work.

With `TEAM_EXECUTION_ENABLED=false` on the boss, workers retain enrollment/status behavior and do not join Minecraft. Connecting other computers remains unavailable; transport is loopback HTTP in this version.

## Give the boss a design

The interactive boss terminal supports plain construction instructions when a creative worker has a fresh position:

```text
build a small stone house here
```

This asks the boss LLM once to select an existing generator and parameters. The boss chooses and saves one exact site; it does not restore another project's conversation or let each worker pick a building. Explicit coordinates are preferable for a controlled test:

```text
plan {"projectId":"house_01","instruction":"build a small stone house","origin":{"x":100,"y":70,"z":200}}
```

Only the boss needs the configured provider/model for `plan` or plain-language requests. There is no automatic model retry/fallback if design selection fails, and no LLM calls for worker enrollment, batch execution, continuation, cleanup, verification, or resumption. Deterministic imports bypass the LLM entirely:

```text
build {"projectId":"platform_01","origin":{"x":100,"y":70,"z":200},"source":{"kind":"blueprint","spec":{"template":"platform","width":8,"length":8,"material":"stone"}}}
build {"projectId":"castle_01","origin":{"x":100,"y":70,"z":200},"source":{"kind":"schematic","filename":"castle.schem"}}
status
resume platform_01
cancel platform_01
```

The schematic stays in the **boss** `schematics/` library. Workers receive absolute coordinates, exact block properties, automatic-object halves, ownership, and dependency information over HTTP. Once imported, the normalized design is persisted independently of the file. `resume <projectId>` uses that saved design and original origin even if the source file has moved or changed. Re-importing the same ID with different geometry/site is rejected.

Team imports support generator blueprints, explicit cell blueprints, Sponge `.schem`, vanilla structure `.nbt`, and a single positive origin-aligned Litematica region. Legacy MCEdit data, multiple/negative-offset Litematica regions, truncated palettes, entity/block-entity contents, and unsupported block states stop preflight. No substitution or silently discarded NBT is accepted. Rotation `0/90/180/270` and mirror `none/x` are available on the import request; orientation, paired cells, and the exact transformed site are saved together.

## In-game objectives

An authorized human can address the team:

```text
@team build a house here
@team resume
@team stop
```

The configured shared chat prefix also works. Workers forward addressed requests to the boss; boss authorization is decisive. Duplicate broadcasts from multiple workers become one objective and one planner request. Messages from reserved worker usernames never create tasks, even if those names appear in an old authorization list.

For `here`, a forwarding worker must see the requesting player. The saved origin is two blocks east/south of that live player position at their feet level; a missing player position is reported as a failed objective instead of silently building at an old project. In the terminal, `here` uses a fresh worker position with the same offset. Use explicit origins for exact placement.

The immediate chat notice means the request reached the boss, not that a structure is complete. `status` and the authenticated status API show recent objective acceptance/failure separately from the project's construction state. A new objective cannot replace an unfinished design implicitly: resume or explicitly cancel the current project first. Stop/cancel quarantines uncertain work rather than making that area available to another bot.

## Execution and verification

1. **Import:** validate the source, registry, dimensions, exact state properties, pairs, scope, and immutable design hash. Limits are 128 blocks per axis and 32768 final cells, including air/openings.
2. **Inspect:** workers read the footprint and adjacent supports in bounded read-only batches. Unloaded cells are errors, never assumed air. Unknown site obstructions block before any construction. Source air grants no clearing permission.
3. **Prepare:** optional `clearCells` must explicitly list at most 128 coordinates inside the design. Only supported natural solids/ores may be removed; undermining an unapproved cell is blocked. Other player/team protection remains authoritative.
4. **Build:** the boss derives support dependencies and atomic doors/beds, then packs nearby independent units into batches of at most 16 operations. Exact support/access cells are reserved too. Independent workers can contribute while adjacent/conflicting work waits.
5. **Support and cleanup:** suitable structural components may use boss-planned cobblestone columns only in inspected final-air cells inside the design volume. Columns are at most 16 cells high, with at most 256 temporary cells total. Fixtures requiring permanent support cannot use a removable column as that support. Cleanup runs after building and stops if a recorded support changed. Set `allowTemporarySupports=false` on import to prohibit this policy.
6. **Verify:** a separate read-only pass checks all expected blocks, every state property, neighbor-computed connections, interiors, automatic halves, and final air. A missing roof block, wrong facing, unremoved scaffold, or obstruction blocks completion. Status reports `verifiedCells` separately from placed blocks and only reaches `complete` after all final verification jobs pass.

Creative grants can use empty or identifiably owned hotbar slots and plain catalog items. Player items/custom NBT are not overwritten or placed. Placement reuses the existing state-aware placement and clear-path creative movement helpers. A single bounded correction is allowed for an exact newly placed single-cell block with a confirmed wrong state; persistent failures report a blocker instead of looping through AI calls.

Operations are checked at method and outgoing-packet boundaries. Leases are renewed while a batch runs; wrong mode/world/connection, lost coordinator contact, cancellation, or lease deadline aborts work. Inventory provisioning and door/shutter adjustments have dedicated constrained adapters. Combat, arbitrary item use, commands, unadapted physics/redstone/NBT operations, and unknown mutation packets remain blocked.

Normal batch release requires settled operations, an ordered server statistics acknowledgement, and actual evidence for every assigned cell. The barrier tracks earlier native creative requests so a delayed old response cannot acknowledge newer work. Result IDs are idempotent; a stale epoch/session/revision or success flag without world evidence cannot finish a job.

## Resume and remaining limits

`resume` preserves the original design/site and completed jobs. A resolved preflight obstacle can be rescanned, and blocked batches can be retried after their blocker is fixed. It never chooses a new nearby house. Stage 4 automatically reconciles uncertain work after connection retirement, settling, and a fresh read-only audit. Missing termination evidence and unexpected replacements stay quarantined; there is no force-release shortcut.

Initial server-login failures retry without starting assignments, up to the configured limit. Stage 4 adds re-enrollment/reconnection and verified handoff after confirmed disconnects. Some layouts still need explicit permanent supports or a revised state/physics adapter. Survival material supply, LAN workers, migration of existing standalone projects, and live throughput validation remain later work.

## API and tests

Alongside the stage 1/2 routes, stage 3 adds:

| Route | Credential | Purpose |
| --- | --- | --- |
| `POST /api/v1/designs/import` | Boss control | Generate/parse, normalize, persist, and schedule a design |
| `POST /api/v1/designs/plan` | Boss control | One boss LLM selection for an instruction/site |
| `POST /api/v1/designs/resume` | Boss control | Resume saved geometry by project ID |
| `POST /api/v1/workers/live` | Worker session | Report confirmed connection/world/capabilities |
| `POST /api/v1/assignments/next` | Worker session | Short long-poll for ready compatible work |
| `POST /api/v1/assignments/results` | Worker session | Submit exact measured evidence and settled-operation proof |
| `POST /api/v1/objectives/chat` | Worker session + human authorization | Deduplicate addressed in-game objectives |

`GET /api/v1/team/status` includes the stage, execution setting, designs, original origins/hashes, job states, verified-cell counts, shared protection, reservations, and recent objective results. Secrets are omitted.

Run `npm run test:team` for the tracked team suites or `npm test` for the available complete suite. Stage 3 tests exercise two workers building one design with real Mineflayer placement plugins against a simulated world, paired doors/beds, stairs, windows, fixtures/interiors, roof dependencies, temporary support cleanup, strict final scans, source removal, resume identity, request deduplication, wrong mode, state transforms, result idempotency, and ordered acknowledgements. Navigation/transport are simulated in these tests; a controlled live two-worker build is still required before treating the crew as production-ready.
