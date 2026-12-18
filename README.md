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

Standalone Survival also runs a local routine once per second: gather nearby tree wood, craft a table and basic tools, upgrade using exposed stone, and maintain a food reserve. Hunger can pause an active objective before health becomes critical; new commands interrupt optional gathering. These routine decisions use no LLM calls. `SURVIVAL_BOOTSTRAP_ENABLED=false` disables optional starter work; `SURVIVAL_FOOD_RESERVE` (hunger points, default 24), `SURVIVAL_SEARCH_RADIUS` (loaded resource blocks, default 64), and `SURVIVAL_EXPLORE_RADIUS` (travel from spawn, default 128) bound supply gathering. Surveys accept up to 64 blocks; unloaded terrain requires exploration. Unreachable targets back off, and registered structures remain protected. This routine is separate from the creative-only team executor.

Local defence detects hostiles out to `HOSTILE_DETECTION_RADIUS` (default 32). Visible ranged mobs within 24 blocks and creepers within eight can interrupt work before the first hit. A healthy bot with suitable gear can engage an isolated enemy; creepers, low health and inadequate gear trigger escape instead. Checked escape steps start during task cancellation, followed by short routes without digging, tower placement or large drops. Escape/combat timeouts remain failures; work resumes only once immediate threats are clear. These reflexes use no LLM calls. Server tracking, terrain and available equipment still limit what the bot can detect and survive.

On a fresh Survival spawn or respawn, `SURVIVAL_AUTO_START_ENABLED=true` (default) starts [early-survival/SKILL.md](skills/early-survival/SKILL.md) as one low-priority model task. Progression now continues through smelted iron, iron pickaxe/axe, a stone or iron shovel, full worn iron-or-better armour, and at least 20 cooked food items before diamond mining. It completes after verified diamond collection. The starter reads the server-confirmed mode and leaves human objectives and reconnect recovery in control. Markdown supplies the checklist without a decomposition API call; gameplay decisions use the normal model budget. Emergency hunger/health protection remains active. Disable automatic Markdown startup with `SURVIVAL_AUTO_START_ENABLED=false`; local upkeep remains separately configurable.

The complete early-survival guide also stays pinned in the system instructions for every ordinary Survival model request, including requests after history trimming. This standing guidance applies missing prerequisites to the current objective; it never starts a replacement starter task or changes the saved building project. Optional skill matching can be disabled without removing this core Survival guide. Live Creative mode removes it from new requests. Loading the guide adds no API calls.

Mining separates A* search time from travel time: longer walks can continue while making progress, and stalled routes stop. Buried ores can use a bounded supported staircase through permitted natural terrain, with hazard/protection checks. Digging waits briefly for landing rather than starting with an airborne speed penalty; results include the selected tool and expected/elapsed dig time. `collect_blocks` finishes the active ore vein by default (at most 32 extra ores within the safety/time budget), reports known remaining ore, and accepts `finishVein=false` for an exact block count. Server tick rate, tool tier, water and status effects still affect legitimate mining speed.

Food upkeep continues locally after the starter finishes. Its default cooked-food target is 20 (`SURVIVAL_COOKED_FOOD_RESERVE`), with restocking below half that target. Diamond departure independently requires at least 20 cooked items; raw meat and bread do not satisfy that quota. Upkeep cooks stored meat before hunting again, prepares furnace/fuel, resumes matching interrupted batches, and stops once supplied. Raw meat remains emergency food. These maintenance decisions use no LLM calls; unavailable resources and blocked furnaces back off within the configured search bounds.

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
