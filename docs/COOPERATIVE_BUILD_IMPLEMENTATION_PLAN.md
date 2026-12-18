# Cooperative Minecraft building: implementation plan

Status: stages 1-4 implemented in code with automated local coverage; live-server acceptance is pending. Stage 4 adds journaled connection retirement, verified handoff, automatic re-enrollment/reconnection, drain/stop controls, and dynamic capacity to the saved-design executor. Execution still defaults off. No existing live instances were reconfigured or started. See the [construction setup](COOPERATIVE_BUILD_STAGE_3.md) and [stage 4 recovery guide](COOPERATIVE_BUILD_STAGE_4.md).

## Stage tracker

| Stage | Status | Deliverable |
| --- | --- | --- |
| 1. Identity and enrollment | Implemented; automated local tests | One codebase, `.env` roles, external private profiles, boss SQLite/API, unique names, heartbeat/restart handling |
| 2. Reservations and action enforcement | Implemented; automated local tests | Shared protection, signed atomic reservations, cancellation, method/packet gateway, quarantine without unsafe release |
| 3. Geometry, schematic transfer, execution | Implemented; simulated two-worker build passes; live acceptance pending | Boss imports, one planner, creative execution, support DAG/batches, temporary-support cleanup, strict final verification |
| 4. Recovery and scaling | Implemented; simulated recovery/scaling pass; live acceptance pending | Retirement journal, fresh read-only audits, automatic session rotation/reconnect, drain/stop/capacity, four workers plus a fifth |
| 5. Existing-instance migration | Next | Explicit import and overlap review of selected live projects |
| 6. Survival and broader capabilities | Planned | Materials/transport dependencies and expanded state support |

With `TEAM_EXECUTION_ENABLED=true` on the boss and an explicit registry version, workers join through the team runtime and pull ready creative assignments. With it off, they only enroll. Normal verified completion releases ownership; uncertain work requires observed/confirmed retirement, settling, and a fresh read-only audit before release/reassignment. Unsupported NBT/physics/redstone, survival supply, and LAN transport remain unavailable. Construction commands, deduplicated authorized chat, and stage 4 worker/capacity/recovery controls are implemented; project pause/new-world and migration workflows remain later work.

## Intended behavior

One boss owns the current team objective, plans a structure, and schedules work through its coordinator service. Any number of compatible workers can register, subject to a configurable concurrency limit. Workers build verified batches from that same saved design and obey shared protection and reservations.

Boss and worker are roles in the same application and repository, selected with `BOT_ROLE=boss` or `BOT_ROLE=worker` in `.env`. They are not separate boss/student projects. Run one boss process and one process per worker, either from separate profiles in one checkout or from copied worker folders. The boss discovers registered workers and their names; no manually maintained worker-name list is required.

For the user, adding capacity should be:

1. Duplicate a worker folder configured for the team.
2. Run `npm start` inside the new folder.
3. The worker registers automatically, receives a unique identity and Minecraft username, joins the server, and takes an available assignment.

Copying a folder alone does not launch a process or spend API credits. Starting a worker performs registration. Joining a team does not automatically authorize it to create a new project or redesign an existing one.

The recommended long-term launcher uses one installation of the code with several worker profiles. Full folder copies remain supported. This accommodates the existing `mc-i1` through `mc-i4` workflow while allowing fixes to reach workers consistently.

## Evidence from the current four instances

The audit of `H:/minecraft-spam` found:

- `mc-i1`: arshiya; house at `(29,80,-30)`.
- `mc-i2`: simran; schematic at `(12,65,122)` and clearing bounds `x=12..37, y=65..80, z=122..149`.
- `mc-i3`: shreya; 50 by 50 clearing bounds `x=-5..44, y=70..80, z=85..134`.
- `mc-i4`: tanya; 12 by 12 by 16 house at `(12,65,122)`.

Simran's clearing footprint covers Tanya's house. Shreya's clearing volume overlaps its upper portion. These are conflicting recorded jobs, although the audit does not identify every particular block destroyed by another bot.

Each copy has its own `data/memory.db`, and memory/protection scopes include the bot username. All four use the same `@suzuu` chat prefix and allow commands from all players. There is no cross-process work reservation system. The copies also contain old suzuu history, and some source files differ from the main workspace.

## Architecture

```mermaid
flowchart TD
    Human[Human objective] --> Coordinator[Boss: coordinator and one planner]
    Coordinator <--> Store[(Team project database)]
    Coordinator --> Scheduler[Dependency scheduler and reservations]
    Scheduler <--> A[Worker A]
    Scheduler <--> B[Worker B]
    Scheduler <--> C[Worker C]
    Scheduler <--> N[Additional workers]
    A --> Gateway[Enforced world-action gateway]
    B --> Gateway
    C --> Gateway
    N --> Gateway
    Gateway --> World[Minecraft world]
    World --> Verification[Live verification and measured progress]
    Verification --> Coordinator
```

The gateway is a mandatory component installed in every controlled worker. Its shared authority is the coordinator. It is not a separate Minecraft server plugin in the first version.

### Boss / coordinator

- Runs as the boss role of the same application, in a process separate from workers, and remains available when any particular worker disconnects.
- Is the only writer of the shared SQLite project database. Workers use its API rather than opening that database directly or sharing a database file over a network drive.
- Accepts authorized human objectives, owns one planner/API budget per team project, and persists exact design revisions.
- Registers workers, allocates Minecraft login names, validates capabilities, and schedules batches.
- Maintains shared build protection, temporary support records, reservations, and verified results.
- Imports schematic files once and serves persisted target batches over HTTP; workers do not need those source files.
- Does not itself execute Minecraft mutations through an unregistered connection. Scans and final verification use explicitly assigned workers or a registered verifier connection.

Use Node's built-in HTTP server for the JSON API; Express is not an installed dependency. Implemented routes cover registration, heartbeats, status, session stop, explicit safety claims/renewals/stops, and separate boss-controlled authorization/protection/cancellation. Add long polling with the scheduler. WebSockets can be added later if needed. Binding remains loopback only; other computers require a later protected transport implementation.

Workers pin the boss identity returned during enrollment along with the team/world identity. A copied worker never elects itself boss. Prevent duplicate local boss startup with a store/process lock; a second independent boss store is a separate authority and must not silently take over the same workers or project.

### Workers

- Connect to the coordinator before connecting to Minecraft or restoring any task.
- Report server, dimension, game mode, version, position, equipment, inventory summary, and software/protocol capabilities.
- Execute local batches using existing placement, clearing, navigation, and verification code.
- Do not ask a separate LLM to redesign the building, choose a different site, or reinterpret the shared objective.
- Can scan or propose a fix for a blocker. The coordinator authorizes any changed plan before execution.
- Reject gameplay requests from teammate chat. Human requests are forwarded to the coordinator, with deduplication and explicit routing.

## Schematic distribution over HTTP

Only the boss needs the original `.schem`, `.litematic`, or other supported schematic file. A worker with an empty schematic directory must still be able to build its assigned portion. Sending a filename, local drive path, or Minecraft chat message is not schematic distribution.

### Import and persisted design

1. The boss loads the selected asset using the existing schematic parsers and validates its format, size, palette, block states, and supported block-entity data. Unsupported states or NBT become explicit preflight blockers; never silently drop them.
2. Resolve origin, rotation, mirror, dimensions, and world scope once. Save an immutable normalized design containing absolute target coordinates, exact block properties, approved clearing operations, multi-cell groups, and dependency information.
3. Persist that revision before dispatch. Record a source digest for provenance and a separate content hash of the canonical executable design, including its transforms and scope. Editing the source file does not alter work already in flight; importing changes creates a new revision.
4. Derive bounded batches from this saved design and schedule only supported workers. Source air cells do not grant blanket clearing permission: inspection, protection checks, and explicit authorized clear targets still apply.

Preserve the original asset for future re-import, but resuming an imported project must use its persisted normalized design, not require the original path to remain present. No absolute boss filesystem path becomes a worker dependency.

### Proposed API contract

All endpoints are authenticated and versioned. Validate request sizes and schemas, and authorize every operation against its enrolled worker/session. The worker pulls work from the boss; the boss does not need inbound access to worker computers.

| Proposed endpoint | Purpose |
| --- | --- |
| `POST /api/v1/workers/register` | Exchange enrollment credentials for a scoped session; return boss/team/world identity, username, and protocol compatibility |
| `POST /api/v1/workers/heartbeat` | Report liveness/capabilities and receive pause, cancellation, or revision notices |
| `GET /api/v1/team/status` | Authenticated boss/worker status; implemented in stage 1 |
| `POST /api/v1/workers/stop` | Idempotent enrollment-session shutdown; implemented in stage 1, not an assignment handoff acknowledgement |
| `POST /api/v1/assignments/claim` | Claim an explicitly authorized batch; scheduler readiness applies to design jobs |
| `POST /api/v1/assignments/next` | Implemented in stage 3; short long-poll for compatible ready dependency work |
| `POST /api/v1/assignments/renew` | Implemented in stage 2; renew an assignment ID/epoch in the current session without widening targets |
| `POST /api/v1/assignments/results` | Implemented in stage 3; accept idempotent exact evidence after drained operations and ordered server acknowledgement |
| `POST /api/v1/assignments/stopped` | Implemented in stage 2; record assignment ID/epoch and drain evidence, retaining quarantine until verified handoff exists |

An assignment envelope includes protocol version, boss/team/world identity, project ID, immutable revision, design hash, cancellation generation, assignment ID, worker/session ID, reservation epoch and expiry, and a digest of the exact payload. Every renewal/result echoes the relevant identity and fencing fields; mismatches are rejected. Lease checks still follow the handoff rules below and do not imply Minecraft enforces these tokens.

The operation portion of a placement batch can look like this; the envelope above is mandatory but omitted here for readability:

```json
{
  "projectId": "castle-01",
  "revision": 1,
  "assignmentId": "batch-42",
  "operations": [
    {
      "op": "place",
      "x": 120,
      "y": 70,
      "z": 250,
      "block": "stone_brick_stairs",
      "properties": { "facing": "north", "half": "bottom", "shape": "straight", "waterlogged": false }
    }
  ]
}
```

Use explicit `clear` operations for authorized removals and atomic groups for linked cells such as doors. Dependencies, support/access reservations, and expected preconditions travel with the batch. Bound transfers by both target count and encoded bytes; keep each atomic group intact or reject it if it exceeds supported limits. Do not resend the entire schematic to every worker or call an LLM to translate each batch.

### Execution, acknowledgement, and resume

The worker validates the envelope, schema, hashes, live world/mode, supported states, and reservation before executing through existing Mineflayer placement/clearing helpers and the mandatory action gateway. A corrupt or incompatible payload causes no world mutation.

Workers report measured cell results rather than accepting a successful HTTP response as proof of construction. Retrying a claim with the same request ID returns its existing assignment; duplicate result event IDs do not double-count progress. The boss persists accepted evidence before acknowledging it, and workers recheck live targets after interruption instead of blindly replaying placements.

On disconnect, the boss retains the revision and progress, quarantines uncertain work, and follows the safe handoff procedure before another worker receives the remaining targets. Boss restart resumes from the same stored design after session invalidation and live verification. Normal transfer, renewal, acknowledgement, and continuation require no LLM requests.

## Automatic identity when code is duplicated

### Separate four identities

| Identity | Purpose | Behavior after copying a folder |
| --- | --- | --- |
| Team ID | Chooses the cooperating group | Remains the same |
| World identity | Server, dimension, and explicit world epoch | Must match the project |
| Installation/worker ID | Identifies one worker installation | New canonical folder on a machine gets a new ID |
| Session ID | Identifies one running process | New on every launch |

Keep runtime identity outside the copied code tree, in the platform's application-data directory. Key a worker profile by machine identity plus the canonical installation directory. Store its private database, identity, and session-lock information there. These are platform-resolved locations, not hardcoded `D:` or `H:` paths.

Consequences:

- Restarting the same installation recovers its worker identity and assigned name.
- Copying the installation to another folder creates a new worker, even if the copied folder contains `.env`, `data/`, or an old identity file.
- Copying it to another computer creates a new worker because that machine has a different local identity.
- Starting the same profile twice is rejected before Minecraft login; it must not kick the original connection or open the same private database twice.
- A junction/symlink resolving to the same canonical installation is treated as the same profile.
- Renaming/moving a folder defaults to a new installation. A deliberate profile-migration operation can preserve identity after the previous session is stopped.
- Explicit profile IDs support multiple workers from one shared code checkout. A duplicate profile ID is rejected rather than silently reused.

### Minecraft usernames

In team worker mode, the coordinator allocates names such as `build_w001`, `build_w002`, and so on, validating the server's username constraints and reserving each name per server. A copied `MC_USERNAME` must not cause a second simultaneous login with the original worker's name.

For the existing four named bots, enrollment can reserve their current names explicitly. Additional copies use automatic allocation. Preserving a manually chosen name requires an explicit profile setting and a successful uniqueness check.

The current installation uses offline authentication. Automatically generated names apply to that supported setup. An online-mode server requires separately configured authenticated Minecraft accounts; code duplication cannot manufacture accounts or entitlements.

### Startup and compatibility checks

1. Load team connection settings without restoring copied runtime tasks.
2. Resolve/create the local profile and acquire its single-session lock.
3. Register with the coordinator using its enrollment token.
4. Validate team, server, world epoch, and protocol/software capabilities.
5. Allocate or recover the Minecraft username.
6. Connect to Minecraft; report the server-confirmed dimension and game mode.
7. Enter `idle` until a compatible assignment is offered.
8. Accept an assignment and its reservation before taking any world action.

If the coordinator is unavailable, a worker waits without mutating the world. It does not fall back to standalone autonomous construction or start another coordinator automatically.

Registration records a build/protocol fingerprint. A copied worker running an incompatible old placement or reservation implementation is refused work with a clear upgrade message. Adding workers does not replace the coordinator's current task or existing assignments.

## Shared memory and private memory

Shared scope: `team + normalized server address + port + dimension + world epoch`.

Private scope remains tied to worker identity. Do not remove username/world scoping from the current personal memory implementation to make sharing appear to work.

| Shared through the coordinator | Kept private per worker |
| --- | --- |
| Exact blueprint/schematic and revision | Inventory, equipment, health, food |
| Original project origin and full bounds | Connection and movement state |
| Component and cell dependencies | Local navigation failures |
| Work queue, assignments, sessions | Local logs and tool timing |
| Reservations and shared protection | Personal learning/runtime database |
| Measured outcomes and unresolved defects | Private model credentials, if any |

A server reset/world replacement at the same address requires a new world epoch. Old reservations and geometry must not silently become work in the replacement world.

Proposed coordinator tables:

- `teams`, `worlds`: configuration, authorization, world epoch.
- `workers`, `worker_sessions`: stable identity, login-name reservation, capabilities, heartbeat, software fingerprint.
- `projects`, `project_revisions`: objective, scope, original origin, immutable normalized design, source digest, design hash, cancellation generation.
- `work_batches`, `batch_dependencies`: concrete cells/operations, requirements, state, prerequisite batches.
- `reservations`: exact target ownership, exclusivity volume where needed, lease epoch, validity window, quarantine status.
- `protected_regions`: shared buildings, player structures, fixtures, temporary support ownership.
- `observations`, `action_results`, `verification_runs`: measured evidence, event IDs, revision/session/assignment association.

Use coordinator-side transactions for claiming work and reservations. Result/event IDs must make repeated network submissions idempotent.

## Assignment and scheduling rules

The scheduler operates on geometry and dependencies, rather than assigning hardcoded roles such as “roof bot” or “stairs bot.” It must support arbitrary blueprints, schematics, interiors, terrain preparation, and repair components.

1. Resolve the objective into one exact design and fixed site.
2. Inspect the intended footprint and existing structures before granting clearing work.
3. Create preparation, placement, dependency, and verification batches.
4. Grant preparation only for approved cells; never broad-clear through another structure merely because it lies inside a large rectangle.
5. Make structural support prerequisites ready before their dependent placements. Treat doors/beds and other multi-cell objects as atomic assignments.
6. Reserve shared dependencies explicitly. A worker cannot remove another worker's support or scaffold while dependent work remains.
7. Prefer spatially separated batches to reduce collisions, occlusion, and travel. Reserve temporary access/standing space where tightly packed work needs it.
8. Schedule only compatible workers: correct world/mode/version, required tools/materials in survival, and supported block-state placement.
9. Finish neighbor-dependent states after adjacent placements are ready; final verification remains strict.
10. Increase worker concurrency only when the dependency graph has independent ready work and the server is keeping up.

A newly registered worker joins the ready-work queue. If the project has no independent work, the worker remains idle; it does not generate a competing design to keep itself busy.

Start with bounded batches, for example up to 128 targets or about 10 seconds of work, and tune against measured server behavior. A batch limit is saved progress, not a failed objective. Rate limits and worker capacity are separate from the planner's API budget.

## Enforce ownership at the action boundary

Prompt instructions alone cannot enforce cooperation. Team mode needs a shared mutation gateway below the tool registry and inside every direct world-action path.

Before each placement, dig, correction, scaffold change, rollback, or mutating interaction, verify:

- Team/world identity, live mode, project revision, cancellation generation, worker session, and reservation epoch still match.
- The operation and exact cell(s) belong to the current assignment.
- Required support and shared protection constraints are still satisfied.
- The lease is valid; an expired/revoked lease stops further actions.

Use a coordinator-issued reservation snapshot for local checks during a batch, with renewal/heartbeat messages between batches. This avoids a network request or LLM call for every block.

Explicit structural-break authorization can authorize a remodel inside the assigned plan. It cannot bypass another worker's reservation or unrelated player protection.

Audit and route all relevant paths, including direct `bot.dig`, `bot.placeBlock`, and `_placeBlockWithOptions` calls. Tool-level checks alone miss calls inside blueprint execution, creative clearing, structural edits, mining, corrections, temporary scaffold cleanup, item interactions, combat explosions, and rollback.

New project-wide edits require a revised plan and invalidation/replanning of affected assignments. A worker cannot widen its target set locally to solve a placement problem.

## Disconnections, expiry, and handoff

Worker states: `registering -> idle -> assigned -> executing -> verifying -> idle`, with `paused`, `draining`, `offline`, and `quarantined` states as needed.

Batch states: `waiting_dependencies -> ready -> leased -> executing -> verifying -> complete`, or `blocked`, `revoking`, `quarantined`, `cancelled`.

Use periodic heartbeats and short renewable leases. On coordinator loss or revocation, the worker stops placing/digging, aborts pending tool actions, and releases movement controls before its lease expires. A cooperative worker disconnects from Minecraft if it cannot maintain authorization.

**Lease expiry alone is not proof that the previous worker stopped.** Minecraft does not enforce coordinator fencing tokens, and previously sent packets can arrive late. An uncertain assignment is quarantined. Reassign it only after a stop acknowledgement or confirmed termination/disconnection of the old controlled session, followed by a settling interval and live target verification. If safe handoff cannot be established, leave that area blocked for operator intervention.

On coordinator restart, recover persisted projects but invalidate old sessions and audit outstanding leases. Do not treat an old result message as authority for a new session. Reassignment starts by checking the live cells and skips only targets that still match.

On project cancellation or a new revision, increment its generation and revoke affected assignments. A new human objective can suspend old work without deleting its geometry or silently redirecting workers into it.

This mechanism controls participating bots. Other players, plugins, explosions, and uncontrolled clients can still change the world; verification detects that drift and triggers a bounded repair/replan.

## Verification and API usage

- Workers report actual block/property results, failures, and remaining targets; successful tool execution alone is insufficient.
- Acceptance requires the expected revision/session/assignment and live verification. Stale or duplicate reports cannot finish a project.
- Cross-batch boundaries, interiors, automatic object halves, and openings are included in the project verifier.
- Reserve final verification regions against concurrent team mutation while they are inspected. Completion applies to a verified revision at a recorded time, rather than promising that external players cannot change it afterward.
- One planner handles design and genuinely new blockers. Registration, work claiming, heartbeats, progress updates, normal batch continuation, and worker handoff require zero LLM calls.
- Group repeated blocker reports before asking the planner. Do not run four independent repair conversations for the same cell.
- In survival, gather/craft/material transport become planned dependencies with their own authorized work areas. Creative workers use live creative capabilities directly.

## Proposed configuration and commands

Role/enrollment settings, optional creative execution, design scheduling, and boss terminal commands are implemented. LAN transport, survival supply, and the proposed operator aliases later in this section remain future work:

```dotenv
# Boss profile: one running process for the team
BOT_ROLE=boss
COORDINATOR_BIND=127.0.0.1
COORDINATOR_PORT=8790
TEAM_ID=builders
TEAM_ENROLLMENT_TOKEN=<local-team-credential>
# Optional, boss only; a different generated secret enables safety administration
TEAM_CONTROL_TOKEN=<boss-only-control-credential>
# Defaults false; requires an explicit MC_VERSION and creative worker game mode
TEAM_EXECUTION_ENABLED=false
TEAM_MAX_ACTIVE_WORKERS=4
```

```dotenv
# Worker profile: safe to reuse when duplicating worker folders
BOT_ROLE=worker
COORDINATOR_URL=http://127.0.0.1:8790
TEAM_ID=builders
TEAM_ENROLLMENT_TOKEN=<local-team-credential>
WORKER_ID=auto
WORKER_USERNAME_MODE=auto
```

Use `BOT_ROLE=standalone` for the existing independent bot behavior. The canonical role setting is `BOT_ROLE`; support the requested `BOSS=true` shorthand as an alias for `BOT_ROLE=boss` when `BOT_ROLE` is absent. Reject contradictory role settings. `BOSS=false` alone must not silently enroll a standalone installation as a worker.

Both roles launch through the same `npm start` entry point. Separate folders can each contain their own `.env`. A shared checkout selects separate ignored env files through the process variable `BOT_ENV_FILE`, with a distinct `TEAM_PROFILE_ID` per worker; changing one shared `.env` between running processes is not the profile-management mechanism. Only a worker-configured folder is safe to duplicate and start automatically; copying a boss profile must not create another boss.

Use the same team enrollment credential on boss and workers; keep it out of Git and logs. The separate optional boss control credential authorizes safety project/batch/protection changes and is rejected in worker profiles. Same-computer workers use the loopback URL shown above. Other computers require the later protected transport implementation. Share normalized assignments through HTTP, not a shared drive or hardcoded schematic directory. `TEAM_MAX_ACTIVE_WORKERS` limits workers with active or uncertain assignments, not the number that can register and wait.

Server settings come from the enrolled team and are validated against optional local settings; incompatible values produce an error rather than joining the wrong server. The enrollment token is not an LLM API key. Worker-role execution must never invoke an LLM even if copied legacy environment files contain provider credentials.

The coordinator accepts authorized human chat/terminal objectives. Each worker also gets an individual address based on its assigned name for status and emergency stop. Shared `@suzuu` handling must not deliver a fresh build objective separately to every worker. Teammate announcements never enqueue gameplay tasks.

Implemented operator controls:

- `team status`: workers, current project, assignments, quarantines, and measured progress.
- `team drain <worker>`: stop issuing assignments and let a worker reach a safe idle state.
- `team stop <worker>`: revoke/abort that controlled session; quarantine uncertain work until handoff is safe.
- `team resume-worker <worker>`: return a stopped/draining worker to the pool without changing its identity or project.
- `team capacity <n>`: change active concurrency without changing worker identities or duplicating the project.
- `team recover <projectId>`: retry an eligible blocked read-only audit; it never forces a release.

`resume <projectId>` continues a saved design and `cancel <projectId>` cancels it. Project `team pause`/`team resume` aliases and an explicit `team new-world` migration command remain planned. HTTP administration uses the separate boss control credential.

Enrollment of existing private data is explicit. New copies do not import pending jobs automatically. Existing named workers can adopt their names without adopting another copy's old tasks.

## Repository implementation map

| Proposed area | Work |
| --- | --- |
| `src/team/coordinator.js`, `api.js`, `store.js`, `protocol.js` | Team authority, API validation, coordinator-owned SQLite schema, compatibility rules |
| `src/team/design-store.js`, `batch-codec.js`, existing schematic parsers/library | Boss-side import, canonical geometry/state persistence, source/design/payload hashes, bounded HTTP batch encoding |
| `src/team/boss-planner.js`, `boss-terminal.js`, `objective-ingress.js` | One boss planning operation, deterministic imports, saved-project commands, authorized/deduplicated chat |
| `src/team/worker-runtime.js`, `batch-executor.js`, `placement-policy.js` | Isolated creative connection, constrained inventory/state adapters, measured results, ordered packet barriers |
| `src/team/recovery.js`, profile connection journal | Observed retirement/replay, connection permits, read-only recovery audits, reconciliation, worker controls and persisted capacity |
| `src/team/worker-identity.js`, `worker-client.js`, `worker-runtime.js` | Canonical profile identity, unique login names, registration, heartbeat, assignment executor |
| `src/team/scheduler.js`, `reservations.js` | Dependency batches, transactional claims, leases, revocation, quarantine/handoff |
| `src/team/action-gateway.js` | Mandatory placement/break/interaction authorization and cancellation checks |
| `src/index.js`, `src/utils/config.js` | Explicit standalone/boss/worker boot paths, validated `BOSS=true` alias, and profile configuration |
| `src/chat/chat-handler.js`, `companion-chat.js` | Coordinator-only objective ingress, individual status/stop, teammate-loop prevention |
| `src/planning/task-manager.js`, `executor.js`, `project-runner.js` | Preserve standalone behavior; dispatch team work with revision/assignment identity |
| `src/planning/blueprint-engine.js`, `creative-clear.js`, `structure-inspector.js` | Batch execution and routing direct mutations through the gateway |
| `src/builder/autobuild-policy.js`, `src/bot/creative.js` | Shared placement gateway, scaffold ownership, safe aborts during flight/material selection |
| `src/tools/registry.js`, building/mining/schematic/interaction/combat tools, `src/utils/safety.js` | Enforce reservations throughout mutating tool paths; retain existing player protection |
| `src/planning/construction-verifier.js`, `completion-verifier.js` | Revision-aware combined verification and strict final completion |
| CLI/enrollment scripts and `.env.example` | Dry-run migration, profile creation, planned team commands, portable defaults |

The `.gitignore` explicitly allows the four `tests/team-*.test.js` suites and their `team-fixtures.cjs` helper; other new local test files remain ignored. `npm run test:team` runs these published suites. Future team coverage must remain included in version control rather than existing only in a local ignored file.

## Implementation sequence and acceptance gates

### 1. Identity, enrollment, and coordinator skeleton — implemented

Implement role-based startup, coordinator persistence/API, external runtime profiles, automatic naming, and single-session locks. Registration is visible through team status but no worker may mutate the world yet.

Implemented with Node HTTP and SQLite, without loading standalone LLM/Minecraft modules on the team boot path. Worker software fingerprints cover source and dependency manifests; copied credentials/model settings cannot activate an LLM in worker mode. Private profiles and team logs are stored outside copied installations. Sessions use separate credentials, timeout, explicit stop, boss identity pinning, and restart invalidation. Stage 1 is enrollment-only; live server/capability confirmation follows the gateway work.

Acceptance: the same codebase starts boss, worker, and standalone profiles with correct role validation. Duplicate a worker-configured folder and start it; it receives a new ID/name and an empty private task state. Restarting the original preserves its ID. Starting the same profile or local boss twice is rejected. Coordinator outage leaves workers idle. Incompatible builds are refused assignments. A copied worker never becomes a boss, even during an outage.

### 2. Reservations and mandatory action enforcement — implemented

Implement shared protection, atomic claims, reservation snapshots, abort propagation, and quarantine. Audit every direct mutation path and remove bypasses in team mode before enabling concurrent work.

Implemented exact target/support/access ownership in SQLite; boss-only batch/protection authorization; signed, session-bounded leases; idempotent claims; generation/revision invalidation; method plus outgoing-packet checks; early local stop, abort/drain evidence, and persistent quarantine. The direct-path audit found building/clearing/repair/scaffolding calls plus interaction/combat/inventory paths; unadapted actions and unknown packets are blocked. Standalone connection/tool entry points reject team roles, and runtime world execution remains disabled until stage 3 integrates and live-tests the gateway. Stop acknowledgement never automatically frees cells. See the stage 2 guide for adapter limits and the bounded revocation-notice window.

Acceptance: two workers cannot claim the same target; a clearing batch cannot cut through the other worker's project; explicit break authorization cannot bypass a foreign lease; revoked/stale sessions and epochs cannot mutate; failed coordinator contact stops further batch actions.

### 3. Shared geometry, scheduling, and verification — implemented; live acceptance pending

Create one project/revision and derive dependency batches from existing generators/schematics. Implement boss-side import/persistence and the bounded HTTP assignment/result contract before local execution, result acceptance, and final verification. Start with two creative workers on a small design.

Implemented boss-only source parsing, canonical final geometry and hashes, transformed state/pair validation, persistent inspection/build/cleanup/verification jobs, support dependencies, spatial batch packing, constrained creative inventory/placement, eight-second renewable leases, ordered server barriers, and idempotent exact results. The boss may select a generator with one LLM planning operation; deterministic imports and all worker continuation use zero LLM calls. Authorized in-game requests are deduplicated at the boss, teammate messages are rejected, and `resume` uses saved geometry without reloading source files or changing site. Boss-planned temporary columns stay inside inspected final-air cells, are explicitly leased, and are removed before strict final air verification.

Automated two-worker construction uses real Mineflayer creative/generic-placement/placement-ack plugins against a simulated world. Tests cover stairs, atomic doors/beds, windows, interiors/fixtures, roof dependencies, temporary supports/cleanup, source removal, wrong mode, stale/duplicate results, strict final defects, and ordered acknowledgement timing. Navigation/server transport are simulated; the live two-worker build and broader server-specific adapters remain acceptance work, not claimed as completed. Ordinary verified batches release cells; expired/cancelled/uncertain sessions remain held for stage 4 recovery.

Acceptance: both workers contribute to one structure at the same site with zero conflicting operations. Only the boss has the source schematic; workers with empty schematic directories build from HTTP batches. Doors, stairs, windows, interiors, temporary supports, and derived neighbor states pass combined verification. Corrupt hashes, stale revisions, wrong-world payloads, and unsupported states cause no mutation. Source air never clears an unrelated structure. Worker registration, batch transfer, and normal continuation consume no LLM requests.

### 4. Recovery and dynamic worker scaling — implemented; live acceptance pending

Add draining, disconnect recovery, coordinator restart recovery, idempotency, and safe reassignment. Increase to four workers, then add another duplicated folder while building.

Implemented a private durable socket-end outbox, original-session retirement authentication, immutable connection binding, fresh session rotation, connection permits, and operator-confirmed termination when an actual crash leaves no receipt. Expiry or a stop request alone never frees a mutating reservation. After the old authorization window and settling interval, signed read-only audits cover the held targets/support/access cells. The old reservation remains held until accepted live evidence reconciles it. Recovery readers have their own bounded allowance, so full construction quarantine cannot deadlock verification.

Matching progress is retained; missing cells return to the same saved job/site. Supported interrupted structural states and incomplete door/bed pairs receive scoped repair dependencies. Unexpected replacements remain blocked. Cancelled/revised work is audited and released without reactivating its old generation. Deferred resumption waits for healthy in-flight batches and invalidates final verification evidence. Drain/stop/resume-worker controls and persisted runtime capacity are available through the boss terminal/API; all recovery and scaling work uses zero LLM requests.

Automated coverage includes four simulated workers plus a fifth joining, partial construction handoff, retired/late results, durable worker restart receipts, boss restart, full worker-application auto recovery, all construction slots quarantined, scoped pair/state repair, cancellation, foreign replacements, and credential rejection. Tests use actual Mineflayer placement plugins against a simulated world. Live multi-process/server disconnect behavior, server-specific timing/plugins, and the real four-worker build remain acceptance work. A crashed/unreachable worker with no termination evidence still requires operator confirmation followed by verification; no force-release shortcut exists.

Acceptance: the fifth worker joins the same project and claims only ready work; no new design or origin is created. A disconnected worker's area stays quarantined until its old session is confirmed stopped; live verification precedes handoff. A delayed old result cannot finish or modify the new assignment. Retried claims/results do not duplicate assignments or progress. Restarting the boss after moving the source schematic still recovers the saved revision and remaining targets. Changing the source file cannot mutate an active revision.

### 5. Migration of the existing four copies

Stop the four current standalone jobs first. Preserve their private databases/logs, then enroll the worker identities and repair the common-prefix/human-authorization configuration. Import only explicitly selected unfinished projects, one reviewed geometry/site at a time. Flag overlapping footprints for operator review; do not automatically combine conflicting old designs.

Keep the conflicting Simran/Tanya/Shreya jobs suspended while resolving their shared site. The coordinator starts from inspected live state and the selected intended design. Run the two-worker acceptance build before enabling all four on the existing world.

### 6. Survival and more complex construction

Add survival supply/transport scheduling and broader schematic/state support on top of the proven reservation layer. Enable mixed capability pools only when the scheduler can satisfy their requirements safely. Concurrency is configurable, but actual throughput depends on independent work, server load, worker travel, and verification costs; more workers do not guarantee proportional speed.

## Final definition of done

- Copy-and-start enrollment works without manually changing worker IDs, usernames, database paths, or source code.
- One planner and one persisted project tree serve all participating workers.
- One codebase supports `.env` boss/worker roles; workers need neither a separate student application nor local schematic files.
- Boss-only schematic import and bounded HTTP assignment/result exchange survive retries and restarts without redesign or extra LLM calls.
- Concurrent clearing, building, correction, and scaffold cleanup cannot bypass shared reservations.
- Recovery never hands uncertain work directly to a second active worker.
- New workers expand available capacity without resetting the objective or choosing another site.
- Existing standalone mode and private world/user memory remain usable.
- Multi-process regression tests, a two-worker live build, a four-worker live build, and a mid-build join/disconnect exercise pass before declaring the crew ready.
