# MineAgent

A bot that plays Minecraft on its own. Tell it a goal in plain English, like "build a shelter and get iron tools", and it works toward it: exploring, mining, crafting, fighting, building, and talking in chat.

It's built on Mineflayer. An LLM chooses actions through tool calls (OpenRouter or Nous), a planner splits big goals into smaller tasks, and SQLite keeps its memory between sessions.

It joins as a regular offline-mode client, so you don't need mods or a Microsoft/Mojang account. The server must have online-mode off.

**More documentation:** [Configuration & `.env` reference](docs/CONFIGURATION.md) · [Repository map](docs/REPOSITORY_MAP.md) · [Architecture](docs/ARCHITECTURE_OWNERSHIP.md) · [Skill roadmap](docs/SKILL_ROADMAP.md) · [Benchmark baseline](docs/BENCHMARK_BASELINE.md)

Cooperative building is being implemented in stages. [Construction setup](docs/COOPERATIVE_BUILD_STAGE_3.md) connects boss-owned designs to creative workers; [stage 4 recovery](docs/COOPERATIVE_BUILD_STAGE_4.md) adds verified disconnect/restart recovery, worker controls, and dynamic capacity. One codebase uses `.env` boss/worker roles; workers need no local schematic files or LLM calls. Team execution defaults off and live-server acceptance testing is pending. The existing standalone bot remains the default. See the [stage plan](docs/COOPERATIVE_BUILD_IMPLEMENTATION_PLAN.md).

---

## Survival & Creative Support

The bot reads your live game mode from the server on every task:

- **Survival:** Tracks hunger, health, tool tiers, and hazards; gathers, crafts, smelts, eats, hunts food, and checks required build materials before building.
- **Creative:** Flies via `move_to` when needed, picks items from the creative catalog automatically (keep one empty hotbar slot), verifies every placed block, and omits survival gathering rules from prompts.

Standalone Survival runs local starter, equipment, and food jobs. Hunger can pause an active objective before health becomes critical. New commands interrupt optional gathering. The bot checks a small set of route alternatives on loaded terrain and remembers failed approaches briefly. `SURVIVAL_BOOTSTRAP_ENABLED=false` disables optional starter and camp work. `SURVIVAL_FOOD_RESERVE`, `SURVIVAL_SEARCH_RADIUS`, and `SURVIVAL_EXPLORE_RADIUS` control stock and travel limits.

Wood searches return a mining foothold, and moving toward a log uses supported footing. Failed targets stay excluded for 90 seconds or until the bot moves at least eight blocks, respawns, or changes world/mode. Surface escape tests up to two distinct exits, verifies actual arrival, and reports blocked exits with a suggested wider search. Navigation failures invalidate cached resource searches. Task failures produce one warning while detailed registry diagnostics remain at debug level.

Local defence detects hostiles out to `HOSTILE_DETECTION_RADIUS` (default 32). Visible ranged mobs within 24 blocks and creepers within eight can interrupt work before the first hit. A healthy bot with suitable gear can engage an isolated enemy; creepers, low health and inadequate gear trigger escape instead. Checked escape steps start during task cancellation, followed by short routes without digging, tower placement or large drops. Escape/combat timeouts remain failures; work resumes only once immediate threats are clear. These reflexes use no LLM calls. Server tracking, terrain and available equipment still limit what the bot can detect and survive.

By default, local jobs rebuild missing gear from live inventory and continue through iron tools, worn iron-or-better armour, and at least 20 cooked items before diamond mining. A blocked job can hand off once per life to [early-survival/SKILL.md](skills/early-survival/SKILL.md) after 90 seconds without verified progress or three unproductive search moves. This also covers village scouting and early starter actions. The model receives the current location, biome, missing starter item, and up to six recent tool outcomes, with instructions to choose a concrete resource target or a bounded search and verify its result. Set `SURVIVAL_LOCAL_PROGRESSION_ENABLED=false` for the model-driven starter at spawn. Set `SURVIVAL_AUTO_START_ENABLED=false` to disable automatic advanced progression and the model handoff. Basic upkeep and emergency protection remain active.

The bot saves a camp after checking loaded ground and existing protections. It can leave a table and furnace there, return before dusk, and sleep at the camp bed or wait in its closed shelter. Pending camp furnace batches are checked against the actual furnace when resumed.

On its first Survival day, the local starter gathers available nearby wood and makes missing starter tools and a furnace before scouting for a village. It works through prerequisites from live inventory and stays at its workstation during crafting retry delays. If local prerequisites are unavailable, village scouting can still find supplies. Hunger, threats, dusk, and explicit player tasks keep priority. At a village it takes a limited amount of useful supplies from eligible village chests and tries an unoccupied village bed at night. It stops scouting before dusk and falls back to ordinary food and shelter work if there is no reachable village. `SURVIVAL_VILLAGE_START_ENABLED=false` skips the village trip. `SURVIVAL_VILLAGE_SEARCH_RADIUS` limits travel from where scouting began (384 blocks by default). Before automatic iron mining it needs ready-to-eat food worth `SURVIVAL_FOOD_RESERVE` hunger points. Bread counts for iron mining. The 20 cooked-item and full-armour requirements still apply to diamonds.

Run `/survival` in the terminal to see the current job, camp coordinates, and the latest ten Survival connection runs. Each run records the observed first night, time to first confirmed cooked meal, deaths, and LLM requests during that run. An interrupted night stays unverified. For comparisons, start from equivalent fresh inventories and run through dawn.

The Survival routine reads the biome from loaded chunks and shows it in `/survival`. It samples nearby biome names at spawn, then after ten seconds or sixteen blocks of movement, and logs changes. It uses the biome to prioritize resources, such as a small wood reserve in forests and village scouting in plains and deserts. Resource searches check sixteen blocks first and widen to `SURVIVAL_SEARCH_RADIUS` when no eligible nearby blocks remain. Actual nearby blocks, safe routes, hunger, and dusk determine which action it can take. These decisions do not require model calls.

The complete early-survival guide also stays pinned in the system instructions for every ordinary Survival model request, including requests after history trimming. This standing guidance applies missing prerequisites to the current objective; it never starts a replacement starter task or changes the saved building project. Optional skill matching can be disabled without removing this core Survival guide. Live Creative mode removes it from new requests. Loading the guide adds no API calls.

Mining separates A* search time from travel time: longer walks can continue while making progress, and stalled routes stop. Buried ores can use a bounded supported staircase through permitted natural terrain, with hazard/protection checks. Digging waits briefly for landing rather than starting with an airborne speed penalty; results include the selected tool and expected/elapsed dig time. `collect_blocks` finishes the active ore vein by default (at most 32 extra ores within the safety/time budget), reports known remaining ore, and accepts `finishVein=false` for an exact block count. Server tick rate, tool tier, water and status effects still affect legitimate mining speed.

Food upkeep continues locally in Survival and tops up after cooked food is used. The default target is 20 cooked items (`SURVIVAL_COOKED_FOOD_RESERVE`). The bot cooks stored meat before its next hunt, prepares furnace and fuel, and resumes interrupted batches. It can pause a task for a short food break when its ready food runs out and it has a nearby source. Hunts target free-roaming land food animals and use loaded terrain to skip pens and cages, plus named animals and protected areas. Diamond departure independently requires at least 20 cooked items. Raw meat remains emergency food. Maintenance makes zero LLM calls and backs off when supplies or routes are unavailable.

Crafting checks actual output inventory gain. On modern protocols it refreshes the server's crafting window before picking up the result and after pickup. Ingredient loss alone is a failure: local retries wait 30 seconds, and two unverified attempts for the same item pause automatic crafting while eating/threat protection remains active. A new command or respawn resets this pause. Stripped logs/wood and nether stems use their registered plank recipes.

Switching between Survival and Creative during construction keeps the same task, saved project, geometry and coordinates. The old tool drains before continuation, mode-specific decisions are discarded, and model-request limits are retained. Survival waits for landing, checks supplies and gathers missing materials; Creative resumes with catalog items and flight. Server/dimension changes still stop old work. A newer human objective supersedes this continuation.

An automatic Survival starter never selects a historical construction project. Saved clearing components use bounded ground/tool-based batches in Survival. Saved schematic execution adapts its capabilities without replacing the plan or forcing reinspection; missing materials and unsupported schematic content remain explicit blockers, and mode-only reinspection preserves the component identity.

`come here` / `follow <name>` resolve player entities independently of facing direction. Explicit come/follow requests pause prior tasks and drain their tools before travelling; optional survival chores yield during navigation/following. Recent positions are remembered per connection/dimension for up to two minutes; movement uses short legs, refreshes moving targets and attempts to reacquire tracking. Old locations are not treated as arrival. If the server has never sent a position, supply `come to 120 64 -30`; coordinate commands run directly without a model request. Navigation distance/time and protection limits still apply.

---

## Part 1 — Set up the Minecraft server

Any Java Edition server works if it accepts **offline mode** (`online-mode=false`).

### Version compatibility

Mineflayer `4.39.1` supports Minecraft Java protocols **`1.8.8` through `26.1`** directly.

| Server version | Server setup | Bot `.env` (`MC_VERSION`) |
| --- | --- | --- |
| `1.8.8` – `26.1` | Vanilla, Paper, Spigot, Purpur, or Aternos | Leave blank (auto-detect) or set e.g. `26.1` |
| `26.4` or newer | Run **Paper** with **ViaVersion** + **ViaBackwards** | `26.1` |

Setting `MC_VERSION=26.4` directly fails with `unsupported protocol version: 26.4`; Paper + ViaVersion + ViaBackwards translates `26.4+` down to `26.1` so the bot can join.

### Offline mode & whitelist

In `server.properties`:

```properties
online-mode=false
white-list=true
```

Then allow the bot from the server console (matching `MC_USERNAME` in `.env`):

```text
whitelist add AI_Bot
```

### Aternos setup

1. Open **Options** and enable **Cracked** (offline authentication is required).
2. If your server is `26.4` or newer, switch **Software** to **Paper**, install **ViaVersion** and **ViaBackwards** under **Plugins**, and restart the server.
3. Add the bot's username to your whitelist if enabled.
4. Copy the server address and port from **Connect** into `MC_HOST` and `MC_PORT`.

---

## Part 2 — Set up the bot (player)

### Requirements & install

- **Node.js 20+**
- An **OpenRouter** API key (or **Nous** API key) and a **tool-capable model**
- An online offline-mode Minecraft server from Part 1

```powershell
git clone <your-repo-url> minecraft-bot
cd minecraft-bot
npm install
```

> If `better-sqlite3` fails to load native bindings on your Node version, run `npm rebuild better-sqlite3` under Node 20 or 22 LTS.

### Configure `.env`

```powershell
Copy-Item .env.example .env
```

Minimal `.env`:

```ini
# Server (from Part 1)
MC_HOST=your-server.aternos.me
MC_PORT=25565
MC_VERSION=26.1
MC_AUTH=offline
MC_USERNAME=AI_Bot

# LLM provider
OPENROUTER_API_KEY=sk-or-v1-...
OPENROUTER_MODEL=openai/gpt-4o-mini

# In-game chat authorization
AUTHORIZED_PLAYERS=YourMinecraftUsername
BOT_CHAT_PREFIX=@AI_Bot
```

- `MC_HOST` accepts `host:port` and splits it automatically.
- `MC_AUTH` must remain `offline`.
- `OPENROUTER_MODEL` is locked to the exact model ID you specify (no random fallback).
- Restart the bot after editing `.env`. See **[docs/CONFIGURATION.md](docs/CONFIGURATION.md)** for every variable, Nous fallback, rate limits, and safety settings.

### Test & run

```powershell
npm run test:connection   # Verify server login and protocol before starting the agent
npm start                 # Start the bot with interactive terminal prompt
```

Also available: `npm run cli` (explicit `--cli` flags) and `npm run dev` (watch mode).

### Authorize in-game players

Only usernames listed in `AUTHORIZED_PLAYERS` can issue gameplay tasks in game (unless `ALLOW_ALL_PLAYERS=true`). Public chat must address the bot (`@AI_Bot ...`, `AI_Bot, ...`, or `/msg AI_Bot ...`); unaddressed chat is ignored for tasks.

---

## Usage

**Terminal prompt:** Type any instruction directly. New prompts immediately cancel and replace the running task (no queue).

```text
collect 16 oak logs and return to base
prepare enough iron for a full set of iron armor
build a 9x9 house with a hip roof facing east
```

Common terminal commands (type `/help` for the full list): `/status`, `/inv`, `/stop`, `/rerun`, `/pause`, `/resume`, `/model [id]`, `/usage`, `/brain [survival|creative]`, `/skills`, `/learnings`, `/learn <rule>`, `/projects`, `/say <message>`, `/reconnect`, `/quit`.

`/brain` also reports verified zero-model procedure replays, shared replays, repeated failures blocked, rejected output claims and audited historical claims. These are evidence of specific feedback being used; growing event counts alone do not demonstrate improved gameplay or train the remote LLM. Compare repeated tasks alongside `/brain curve` and `/usage` to assess success, health loss and request counts.

Experience affects execution through a short retry pause after two matching failures, verified local procedure replay, and bounded path costs for recent damage locations. Changed inventory, position or world state permits a retry; otherwise the pause expires after 30 seconds. Emergency eating/defence remains available. Damage costs decay, expire after a day, stay close to the recorded height and are isolated by server/dimension; they are preferences, not permanent no-go zones.

Newly verified coordinate-free recipes may be retrieved across bots/servers. Shared automatic replays require two successful records plus matching mode, dimension and pickaxe prerequisites; every tool still checks live conditions. Builds, coordinates, entity IDs and old unvalidated recipes do not transfer automatically. A failed replay falls back to planning and records its failure against the source procedure. Source summaries/coordinates are not used to steer the new world.

To inspect historical output claims, run `node scripts/audit-learning.js`. Add `--apply` to create a SQLite backup and mark unverified craft/smelt successes, preserving original outcomes in audit annotations and rebuilding the affected learning aggregates. The audit leaves experience rows and player tasks in place; rerunning it is idempotent.

Reusable skills now require two distinct completed episodes with verified safe progress for every action and an observed result matching the requested item, equipment change, or hunger recovery. The first episode is a candidate, not a learned skill. Identical procedures share a fingerprint across wording changes; duplicate callbacks for one task count once. `/brain voyager` shows promoted skills and pending candidates. Promotion and replay use local SQLite checks and make no extra model requests.

Chat, preferences, fixed player/project/coordinate commands, failed retry sequences, incomplete traces, Creative resource provisioning, and repeated identical commands cannot become reusable skills. Complete procedures of up to 12 supported actions are preserved; longer traces are rejected rather than truncated. Single-operation resource quantities can be parameterized; multi-step recipes retain their proven quantities. Resource collection, crafting, smelting, eating, and equipment changes have outcome contracts; building geometry and combat/escort behavior remain in their existing project/controller systems until they have suitable reusable contracts. A construction transcript or a message saying “guarding” is not a learned ability.

Run `node scripts/clean-learned-skills.js` to preview retirement of legacy or invalid procedures. With `--apply`, it first creates a database backup, archives exact records in `retired_skill_records`, removes their active retrieval entries, and moves their JSON exports into `data/retired-skill-exports/`. Experience history and preference memory remain intact. Startup also retires entries without the current two-episode proof; the archive preserves them for inspection. Failed local replays fall back to planning; two failures disable the cached procedure.

After each completed, failed, or cancelled work task, the bot updates a daily journal in SQLite and `data/journals/<scope-hash>/YYYY-MM-DD.md`. It records observed inventory changes, verification results, health loss, failures, and candidate/verified/paused skill updates. Dates follow the computer’s local calendar; duplicate task callbacks update the same entry, and pure chat is skipped. `/journal` shows today’s entries and file path; `/journal YYYY-MM-DD` reads another day. Journals are historical observations, not commands to replay, and are not automatically injected into model prompts.

Promoted procedures also have a readable `data/voyager-skills/<scope-hash>/<skill-name>/SKILL.md`; versioned JSON exports remain in the scope folder. Later work refreshes their verified episode/failure counts; repeated failures mark reuse as paused. A journal entry never bypasses the two-episode promotion rule. All updates use local evidence and add no LLM requests. `BRAIN_DAILY_JOURNAL=false` disables journaling; `BRAIN_JOURNAL_DIR` changes its folder (otherwise it follows the parent of `BRAIN_SKILLS_DIR`). `BRAIN_WRITE_SKILLS=false` keeps journal entries in SQLite without Markdown/skill exports. SQLite remains intact if a Markdown export fails.

Build memory follows the current request. A fresh “make a house here” request does not inherit an older tower or house site; “resume the house” selects matching saved work. Older projects stay in memory for later resumption. Active sites carry task/project ownership, and incompatible saved conversations and checklists are discarded before replanning. Statements such as “tower build is done” are chat acknowledgements, not requests to rebuild it.

**In-game chat:**

```text
@AI_Bot follow me
@AI_Bot mine 32 iron
@AI_Bot build a wooden bridge
@AI_Bot return to base
@AI_Bot stop
```

---

## Scripts & Troubleshooting

Other npm scripts: `npm test` (runs local gitignored `tests/` if present), `npm run test:objective`, `npm run benchmark:live`, and `npm run audit:layout`. Runtime data lives under `data/` and `logs/` (gitignored).

| Symptom | Fix |
| --- | --- |
| `unsupported protocol version: 26.4` | Use Paper + ViaVersion + ViaBackwards on the server and set `MC_VERSION=26.1`. |
| `Invalid credentials` / verify username failed | Enable **Cracked** (Aternos) or `online-mode=false` in `server.properties`. |
| `ECONNREFUSED` / `ETIMEDOUT` | Check that the server is online and `MC_HOST` / `MC_PORT` match **Connect**. |
| Bot ignores in-game chat | Add your exact username to `AUTHORIZED_PLAYERS`, restart, and prefix with `@AI_Bot` or `/msg`. |
| OpenRouter `400 Provider returned error` / `402` | Retry with `/rerun`, switch to a tool-capable model via `/model <id>`, or add credits. |
| Build paused on `MISSING_BUILD_MATERIALS` or batch limit | In survival, gather/craft the missing blocks, then continue the same project instead of starting over. |

---

## Credits & License

Built on [Mineflayer](https://github.com/PrismarineJS/mineflayer), [mineflayer-pathfinder](https://github.com/PrismarineJS/mineflayer-pathfinder), and [mineflayer-pvp](https://github.com/PrismarineJS/mineflayer-pvp), with procedural generators adapted from [wzhaoMS/minecraft-builder-skill](https://github.com/wzhaoMS/minecraft-builder-skill).

MIT License. Minecraft is a trademark of Mojang/Microsoft; this project is not affiliated with or endorsed by them.

The Markdown playbook now mirrors verified procedures from SQLite and explicit `/learn` user rules. Event templates, task transcripts, attempted recoveries, and model reflections cannot create learned rules. Historical entries without provenance are excluded from prompts and archived under `data/playbook-archive/` when the playbook is synchronized. Explicit preferences remain user instructions; they are not measured learning. Automatic procedure references require the same two-episode proof as the skill library and are removed from the active playbook after repeated reuse failures. Typed procedures are supplied through Voyager, so they are not duplicated in the playbook prompt channel. The terminal suppresses automatic `[PLAYBOOK]` dumps; `/learnings` remains available for inspection. These checks make no additional LLM calls.
