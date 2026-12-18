# Cooperative building: stage 2

Stage 2 introduced persisted shared protection, atomic cell reservations, signed leases, cancellation, and an action gateway. This guide describes that foundation; [stage 3](COOPERATIVE_BUILD_STAGE_3.md) connects construction and [stage 4](COOPERATIVE_BUILD_STAGE_4.md) adds verified recovery. Use matching current source in the boss and every worker; the current protocol is version 4, and incompatible copies are refused.

**Execution still defaults off.** Stage 3 adds opt-in Minecraft connections and a guarded executor, extending the conservative adapters described here. A live-server acceptance build remains pending; see its setup guide for the current feature limits.

## Authority and shared storage

The boss's existing SQLite database now stores safety projects, immutable exact batch plans, reservations, held cells, and protected regions. These are authorization records, not yet a generated building design or an autonomous work queue. The boss owns an Ed25519 signing key; enrolled workers pin its public key along with the boss identity. Private keys and worker session credentials are not returned in team status.

Only the boss can authorize project/batch/protection changes. To enable those administrative API endpoints, configure an additional generated credential in the **boss profile only**:

```dotenv
TEAM_CONTROL_TOKEN=<separately-generated-secret>
```

Generate it the same way as the enrollment credential, use at least 24 characters, and keep the two credentials different. Leaving it blank disables administrative endpoints. Worker profiles must leave it blank; startup rejects workers carrying it. Enrollment/session credentials alone cannot authorize targets or remove protection.

The authenticated `GET /api/v1/team/status` response includes the current stage (4), the boss's execution setting, and `safety.projects`, `safety.reservations`, and `safety.protectedRegions`.

## Reservation rules

- A boss-authorized batch declares 1-128 exact `place`, `clear`, or `interact` targets and up to 256 additional support/access cells, within a 12 KB canonical payload limit. Workers claim a batch ID, never arbitrary coordinates supplied by themselves.
- A SQLite transaction claims all cells or none. Target, support, and access conflicts share the same exclusive ownership table. A repeated claim request ID returns the existing assignment without creating another one or restarting its lease.
- Foreign-project and shared player protection block the claim. Explicit structural-break flags cannot bypass them. Same-project protection still grants no action outside the exact batch.
- Each worker can hold only one active or uncertain assignment. `TEAM_MAX_ACTIVE_WORKERS` counts workers with leased or quarantined work; uncertain work continues occupying capacity.
- An eight-second lease binds boss, team, server/world epoch, mode, project revision/generation, worker/session, assignment, reservation epoch, version, and exact plan hash. Renewals cannot change its targets or outlive the worker session heartbeat deadline.
- Signed server time, the request's monotonic start time, and a 500 ms stop margin prevent clock skew, slow replies, replayed renewals, or claim retries from granting extra time. Checking each block requires no HTTP or LLM request.

## Action enforcement

`ActionGateway.attach(bot)` wraps `dig`, placement helpers including `_placeBlockWithOptions`/`_genericPlace`, and supported block interaction. It also checks the outgoing packet boundary so captured high-level methods and delayed callbacks cannot bypass target/epoch checks. Cancel-dig packets remain permitted after revocation so work can stop.

The stage 2 placement adapter is deliberately conservative: matching held blocks, stateless solid blocks, reserved references, and sneaking to prevent support-block interaction. Doors/beds, orientation-dependent blocks, gravity/physics-sensitive blocks, offhand placement, arbitrary item use, combat, inventory mutation, commands/plugin payloads, and unknown packets remain blocked pending audited adapters. Single-cell trapdoor/gate interaction requires an explicit matching target, an empty main hand, and no sneaking. Stage 3 must extend adapters alongside geometry/dependency verification rather than bypass this gate for complex designs.

The gateway rejects altered signatures, wrong world/session/mode, unreserved targets/references, unsupported actions, changed packet targets, expired/replayed snapshots, and old asynchronous operation contexts. Mode/dimension changes revoke the lease. Revocation aborts its signal, clears movement/combat/dig controls, and ends the Minecraft connection when attached. `stopAndDrain()` reports whether tracked operations actually settled; a timeout is never reported as a clean stop.

As an additional integration fence, the standalone connection manager and standalone tool registry refuse team-role execution. There is no environment switch that enables unguarded team building. Those paths remain available normally in standalone mode.

## Cancellation and quarantine

Boss cancellation/revision, added overlapping protection, lease expiration, worker stop, and boss restart quarantine affected reservations. Workers learn revocations through heartbeats or failed renewals; failed coordinator contact also revokes local execution. A connected worker may still act within an already issued lease until it receives the notice or reaches its early stop deadline. This is bounded authorization, not instantaneous server-enforced fencing.

**The stage 2 foundation alone never released quarantined cells.** Stage 4 now adds recorded connection retirement, a settling interval, and read-only live audits before release/handoff. A drained acknowledgement, requested stop, or expired lease alone remains insufficient. Minecraft does not enforce reservation tokens. Missing termination evidence or unresolved blockers keep cells held; there is no force-release API.

## Implemented API/library surface

All routes remain loopback HTTP with existing request size/time limits. No LLM is used for any of these operations.

| Route | Credential | Function |
| --- | --- | --- |
| `POST /api/v1/safety/projects` | Boss control | Authorize an ID and creative/survival mode |
| `POST /api/v1/safety/batches` | Boss control | Persist an immutable exact plan for the current revision/generation |
| `POST /api/v1/safety/protection` | Boss control | Add immutable project/player protection and quarantine conflicts |
| `POST /api/v1/safety/projects/change` | Boss control | Cancel/revise a project and invalidate affected work |
| `POST /api/v1/safety/revoke` | Boss control | Quarantine one assignment |
| `POST /api/v1/assignments/claim` | Worker session | Atomically claim an explicitly authorized batch ID |
| `POST /api/v1/assignments/renew` | Worker session | Renew the same assignment/epoch |
| `POST /api/v1/assignments/stopped` | Original worker session | Record a drained/undrained stop without releasing cells |

The worker client exposes `attachGateway`, `claimBatch`, `renewAssignment`, and `stopAssignment`. Stage 3 adds ready-work polling, design APIs, creative execution, verified results, and human objectives. Stage 4 adds retirement replay and verified recovery; uncertain reservations stay held until those preconditions are satisfied.

## Verification

Run `npm run test:team`. The published team suites cover simultaneous overlapping HTTP claims, protection, immutable plans, bounded capacity, cancellation/revision, session/boss restart, signing, lease retry timing, clock-independent deadlines, captured/raw packet paths, nested placement helpers, offhand/unsupported actions, late callbacks, drain timeout, and coordinator contact loss. Stage 1's five-process enrollment exercise remains included. These tests use temporary databases, a local HTTP API, and instrumented bots; they do not claim live Minecraft validation.
