# Cooperative building: stage 4

Stage 4 adds connection retirement, verified recovery, automatic re-enrollment/reconnection, worker controls, and dynamic capacity. It continues the **same saved design, origin, and dependency tree** after an interruption; it does not generate another house or call an LLM to recover work.

Use the [stage 3 setup](COOPERATIVE_BUILD_STAGE_3.md) to enable creative construction. Every process must run matching current source/protocol 4. Execution still defaults off, and existing live bots were not reconfigured. Automated acceptance includes four simulated workers and a fifth joining, plus restart and disconnect exercises using real Mineflayer placement plugins. Live-server acceptance remains pending.

## What happens after a disconnect

1. The action gateway stops further mutations, aborts pending work, and requests disconnection. A requested disconnect alone is not proof that the socket ended.
2. The worker records the Minecraft protocol client's actual `end` event in its private SQLite journal, with the old session/connection identity. Undelivered retirement events survive a worker-process restart and are replayed idempotently when the boss returns. Credentials remain private and are not included in team status.
3. The boss retires that connection/session and keeps its cells quarantined. Re-enrollment uses a fresh session ID/credential while preserving the worker ID and reserved Minecraft name. A connection permit prevents another login while an earlier recorded connection lacks retirement evidence.
4. Recovery waits until **the later of the old lease expiry and receipt of termination evidence, plus 1.5 seconds**. The wait is a settling interval, not a substitute for stop evidence.
5. A fresh creative connection receives signed **read-only** recovery batches covering the original targets, references, and access cells. The original mutation reservation stays held throughout the audit. Another worker can verify, or the same worker can do so after reconnecting with a fresh connection.
6. Accepted observations and an ordered server acknowledgement reconcile progress. Matching blocks are kept, missing cells are requeued, and subsequent execution checks them live again. Healthy batches already in flight finish before deferred resumption invalidates final scans. Final verification is repeated after recovery.

Recovery readers have a separate bounded read-only allowance. They cannot place blocks, grant items, or clear cells, so recovery remains possible when quarantined owners occupy all construction slots. An expired recovery-reader lease can be replaced without granting mutation access; its old results are rejected. Repeated audit failures stop after a bounded retry budget.

An interrupted structural placement can receive a boss-authorized repair batch for its exact reserved cells. Supported orientation repairs and incomplete door/bed pairs are cleared as scoped operations before the original placement job resumes. Containers/custom item data and unexpected replacements are not blindly removed. A changed cleanup target or an unapproved block remains quarantined for review.

## Boss and worker restarts

The boss retains normalized geometry, hashes, completed jobs, temporary-support records, reservations, recovery evidence, and operator capacity. Old sessions are invalidated on restart and cannot be revived under the same session ID. Workers replay their original retirement evidence using a restricted endpoint, rotate sessions, and reconnect only after the old connection is retired.

No source schematic is reloaded and no planner is called for this flow. A lost result response does not authorize duplicate work: result events remain idempotent, retired assignments cannot renew, and recovered work is checked against the world. Cancellation or revision changes prevent recovery from reactivating the retired objective; cancelled assignments can be audited and released without executing them again.

Initial server login failures retain the existing bounded retry behavior. After a confirmed disconnect, the running worker application can re-enroll/reconnect and contribute again. A stopped OS process must still be started with `npm start`; the boss does not launch arbitrary copied folders itself.

## Controls

In the boss terminal:

```text
team status
team drain build_w00001
team stop build_w00001
team resume-worker build_w00001
team capacity 8
team recover house_01
```

- `drain` lets an authorized current batch finish but issues no new work to that worker.
- `stop` revokes its active assignments and requests a stop. The response is not a claim that termination has already been observed. Normal notice/lease deadlines still apply.
- `resume-worker` returns an enrolled worker to the active pool; it does not change the project or bypass missing retirement evidence.
- `capacity` changes future construction concurrency without revoking current batches or changing worker identities. It persists in the boss database. `TEAM_MAX_ACTIVE_WORKERS` is the initial setting; use this command to change an established runtime limit.
- `recover` retries blocked read-only recovery for the selected saved project after its blocker is resolved. It cannot release cells without an audit, skip active readers, or bypass the retry limit.

Copying and starting another **worker-configured** folder continues to allocate a new worker/name automatically. There is no manual worker-name list and no second codebase. More registered workers can wait than the active capacity permits. Extra workers contribute only where dependencies and reservations allow independent work; speed does not scale linearly with their count.

## A crash with no retirement receipt

If a process disappears without recording an observed connection end, the boss cannot infer a server disconnect from silence or lease expiry. Those cells stay held. This is intentional: Minecraft does not enforce the coordinator's fencing tokens.

First stop the old process and independently establish that its Minecraft connection ended. Then an operator can record that fact using the **boss-only control credential**, the exact identifiers from `recovery.connections` in team status, and a short description of the evidence:

```powershell
$teamHeaders = @{ Authorization = "Bearer <TEAM_CONTROL_TOKEN>" }
$termination = @{
  connectionId = "<old-connection-id>"
  workerId = "<worker-id>"
  sessionId = "<old-session-id>"
  confirmedDisconnected = $true
  evidence = "Stopped the old worker and confirmed its disconnect in the server console."
} | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:8790/api/v1/recovery/confirm-termination" -Headers $teamHeaders -ContentType "application/json" -Body $termination
```

This records operator-supplied termination evidence; it does **not** kill an inaccessible process or discover a server-side disconnect itself. It still returns `cellsReleased: false`: settling and fresh live verification must follow. There is no force-release endpoint. Missing legacy connection identity, foreign replacement blocks, or unresolved audit failures require review rather than guessing that work is safe to resume.

## API/status

| Route | Credential | Purpose |
| --- | --- | --- |
| `POST /api/v1/workers/connection-permit` | Current worker session | Refuse another login until earlier recorded connections are retired |
| `POST /api/v1/workers/connection-opened` | Current worker session | Track a new controlled connection before accepting world work |
| `POST /api/v1/workers/connection-ended` | Original session | Replay an actual socket-end receipt; never grant work |
| `POST /api/v1/team/worker-control` | Boss control | Set `worker` name/ID to `active`, `draining`, or `stopped` |
| `POST /api/v1/team/capacity` | Boss control | Persist the `capacity` limit |
| `POST /api/v1/recovery/confirm-termination` | Boss control | Record scoped operator termination evidence |
| `POST /api/v1/recovery/retry` | Boss control | Retry an eligible saved project's blocked recovery audit |

Recovery work uses the existing assignment/result transport. Its signatures bind the recovery case, original assignment/epoch/connection, verifier session, exact read set, and fresh lease. Status exposes `recovery.cases`, `recovery.connections`, and `recovery.controls`; credentials are omitted. Cases progress through `awaiting_stop`, `settling`, `auditing`, and `done`, or remain `blocked` with a reason.

## Validation and remaining work

`npm run test:team` includes disconnect-after-partial-placement, fresh read-only handoff, boss restart, automatic application recovery, durable worker restart receipts, four workers plus a fifth joining, full-capacity quarantine recovery, drain/stop, persisted capacity, cancelled objectives, structural/pair repair, foreign replacements, and authorization tests. The complete available suite runs with `npm test`.

These tests use a simulated Minecraft world and actual Mineflayer placement/inventory plugins. Navigation, real server transport/timing, plugin behavior, and uncontrolled external changes still require live validation. The scheme controls cooperating clients and records evidence; it is not a Minecraft server plugin or a guarantee that other players cannot later change a verified building. Migration of existing standalone copies/projects is stage 5; survival supply scheduling is stage 6.
