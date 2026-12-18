# Cooperative building: stage 1 setup

Stage 1 implements boss/worker role selection, authenticated registration, persistent private worker identities, unique reserved Minecraft names, heartbeats, and boss status. Both roles use this repository and `npm start`.

Stages 2-4 are now available; see the [construction guide](COOPERATIVE_BUILD_STAGE_3.md) and [recovery/control guide](COOPERATIVE_BUILD_STAGE_4.md). This profile setup remains valid, while current status reports stage 4.

**With execution off, team roles only enroll.** Stage 3 adds opt-in creative construction: `TEAM_EXECUTION_ENABLED=true` on the boss lets workers connect through the guarded assignment executor. Workers never run an independent LLM or restore copied tasks. The boss can select a generator once for a human objective, while deterministic imports need no LLM. The existing `BOT_ROLE=standalone` application still runs independently as before.

The remaining stages are tracked in the [implementation plan](COOPERATIVE_BUILD_IMPLEMENTATION_PLAN.md). Do not switch the four live standalone instances over expecting cooperative construction yet.

## Prepare two profiles

Copy `.env.example` to `.env.boss.local` and `.env.worker-1.local`. These names are ignored by Git. Set the same `MC_HOST`, `MC_PORT`, `TEAM_ID`, `TEAM_DIMENSION`, and `TEAM_WORLD_EPOCH` for both. Use a new epoch when replacing a world; this stage rejects silently reusing a boss database with a different scope and does not yet provide migration commands.

Generate an enrollment credential once:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Paste that value into `TEAM_ENROLLMENT_TOKEN` in both profiles. Keep it private. Team roles do not require provider keys or model names at this stage.

Boss profile:

```dotenv
BOT_ROLE=boss
TEAM_ID=builders
TEAM_ENROLLMENT_TOKEN=<same-generated-value>
COORDINATOR_BIND=127.0.0.1
COORDINATOR_PORT=8790
TEAM_MAX_ACTIVE_WORKERS=4
```

Worker profile:

```dotenv
BOT_ROLE=worker
TEAM_ID=builders
TEAM_ENROLLMENT_TOKEN=<same-generated-value>
COORDINATOR_URL=http://127.0.0.1:8790
TEAM_PROFILE_ID=worker-1
WORKER_ID=auto
WORKER_USERNAME_MODE=auto
```

`BOSS=true` is accepted as shorthand when `BOT_ROLE` is absent or `boss`. Contradictory settings stop startup. `BOSS=false` alone retains standalone behavior.

## Start the processes

In the boss terminal:

```powershell
$env:BOT_ENV_FILE = ".env.boss.local"
npm start
```

In a separate worker terminal:

```powershell
$env:BOT_ENV_FILE = ".env.worker-1.local"
npm start
```

`BOT_ENV_FILE` selects the file before configuration loads. An explicitly selected missing file stops startup. Existing process environment variables take precedence over file settings, so remove stale role/server overrides if you set them directly in the terminal.

To use multiple workers in the same checkout, create another ignored env profile with a different `TEAM_PROFILE_ID` and launch it in another terminal. To duplicate folders, copy a **worker-configured** folder and start it: its canonical directory creates a different identity even if its profile ID and copied `MC_USERNAME` match the original. Copying does not start a process. Duplicate profiles and duplicate local boss processes are rejected.

Automatic names look like `build_w00001`. Existing named workers can use `WORKER_USERNAME_MODE=manual` with their intended `MC_USERNAME` on first enrollment. Names are reserved case-insensitively and stay attached to the worker identity. Automatic mode ignores copied `MC_USERNAME` values. Stage 3 uses the assigned name at login; configure the Minecraft whitelist for those names when needed.

## Inspect registration

In another terminal, use the actual enrollment credential:

```powershell
$teamHeaders = @{ Authorization = "Bearer <same-generated-value>" }
$teamStatus = Invoke-RestMethod -Uri "http://127.0.0.1:8790/api/v1/team/status" -Headers $teamHeaders
$teamStatus.workers | Format-Table username, state, workerId, lastSeen
```

Current status includes `stage: 4` and the boss's `executionEnabled` setting (false by default). `TEAM_MAX_ACTIVE_WORKERS` initializes construction capacity; `team capacity` changes persist in the boss database. Additional workers may register and wait. Team mode accepts only loopback HTTP addresses; connecting workers on other computers requires a later transport stage.

Stop a process with Ctrl+C. Normal worker shutdown records observed connection retirement and marks its session stopped when the boss is reachable. Crashed workers become offline after 30 seconds without a heartbeat; silence alone does not release uncertain cells. Restarting the boss invalidates old sessions; running workers replay retirement evidence and re-enroll with fresh sessions while preserving worker identity and name. A changed boss identity or incompatible source/protocol is rejected rather than silently adopted.

## Storage and verification

Team state is outside copied code folders. Windows uses the platform-resolved local application-data directory under `MineAgent/team`; Linux uses the state directory and macOS uses Application Support. Worker profiles contain a private SQLite identity store and a single-process lock; boss state contains team scope, reserved names, and sessions. Team logs also live under that external runtime root. Existing `data/memory.db` files are not imported or modified by team startup.

Use `npm run test:team` for the tracked team regression suite. It exercises duplicate/canonical folder identity, locks, role routing, credentials, world/software rejection, session recovery, HTTP limits, outages, and five independent worker processes. These tests use temporary storage and a local test API, not a Minecraft server or paid LLM API.
