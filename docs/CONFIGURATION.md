# Configuration, Identity & Environment

This page covers the project's identity settings, how configuration is loaded, and every environment variable the bot reads. For server-side setup (Paper, ViaVersion, offline mode), see the [README](../README.md#part-1--set-up-the-minecraft-server).

- [Project name & identity](#project-name--identity)
- [How configuration loads](#how-configuration-loads)
- [Minimal configuration](#minimal-configuration)
- [Server & reconnection](#server--reconnection)
- [OpenRouter](#openrouter)
- [Nous fallback](#nous-fallback)
- [Planner & AI loop](#planner--ai-loop)
- [Learning, memory & skills](#learning-memory--skills)
- [Chat & authorization](#chat--authorization)
- [Safety & gameplay limits](#safety--gameplay-limits)
- [Survival thresholds](#survival-thresholds)
- [Storage, logging & terminal](#storage-logging--terminal)
- [Template vs code defaults](#template-vs-code-defaults)
- [Example profiles](#example-profiles)
- [Secrets & security](#secrets--security)
- [Runtime changes](#runtime-changes)

---

## Project name & identity

| Item | Value |
| --- | --- |
| Package / repository name | `minecraft-ai-player` |
| Display name | **Minecraft AI Player** |
| Runtime | Node.js external client (Mineflayer), not a mod or server plugin |
| Authentication | Offline / cracked servers only |

The bot's in-game identity is controlled by three variables:

| Variable | Default | Notes |
| --- | --- | --- |
| `MC_USERNAME` | `AI_Bot` | 1–16 characters (Minecraft username limit). This is the name shown in-game and used by the whitelist. |
| `BOT_CHAT_PREFIX` | `@<MC_USERNAME>` | Public-chat address prefix. Leave blank to derive it from the username. |
| `CHAT_ALIASES` | empty | Comma-separated extra names the bot answers to, e.g. `BuilderBot,@BuilderBot,bot`. |

Authorization is separate from identity:

| Variable | Default | Notes |
| --- | --- | --- |
| `AUTHORIZED_PLAYERS` | empty | Comma-separated Minecraft usernames allowed to give gameplay tasks over chat. |
| `ALLOW_ALL_PLAYERS` | `false` | When `true`, anyone may command the bot. Use only on private/trusted servers. |

If `AUTHORIZED_PLAYERS` is empty and `ALLOW_ALL_PLAYERS=false`, config validation warns that no player can command the bot through chat.

**Naming rules**

- Public chat must address the bot: `@AI_Bot build a tower`, `AI_Bot, build a tower`, or `/msg AI_Bot build a tower`.
- Plain public text such as `build a tower` is ignored.
- Any configured alias works the same way as the primary prefix.
- Conversational follow-ups can reply, but they do not authorize new gameplay tasks.
- Changing identity variables requires a restart and, on a whitelist server, a matching whitelist entry.

---

## How configuration loads

```text
.env  ──►  dotenv  ──►  src/utils/config.js  ──►  runtime config object
```

- `src/utils/config.js` is authoritative. It reads `.env` from the process working directory, applies defaults, and clamps numeric values to their allowed ranges.
- Blank values fall back to the default unless the variable is required (for example `OPENROUTER_MODEL`).
- Invalid numbers fall back to the default instead of crashing.
- Boolean values accept `true/false`, `1/0`, `yes/no`, `on/off`.
- List values are comma-separated; surrounding spaces are trimmed.
- `MC_AUTH` must remain `offline`; any other value fails validation.
- **Restart the bot after editing `.env`.** The file is read at startup, not watched.

Run connection validation with:

```powershell
npm run test:connection
```

---

## Minimal configuration

```ini
# Server
MC_HOST=your-server.aternos.me
MC_PORT=25565
MC_VERSION=26.1
MC_AUTH=offline
MC_USERNAME=AI_Bot

# Provider
OPENROUTER_API_KEY=sk-or-v1-...
OPENROUTER_MODEL=openai/gpt-4o-mini

# Chat authorization
AUTHORIZED_PLAYERS=YourMinecraftUsername
BOT_CHAT_PREFIX=@AI_Bot
```

Everything else has a working default. The sections below document the rest.

---

## Server & reconnection

| Variable | Default | Range | Purpose |
| --- | --- | --- | --- |
| `MC_HOST` | `localhost` | hostname or `host:port` | Server address. A pasted `host:port` is split automatically. |
| `MC_PORT` | `25565` | 1–65535 | Server port; overridden by an explicit port in `MC_HOST`. |
| `MC_USERNAME` | `AI_Bot` | 1–16 chars | Bot username. |
| `MC_VERSION` | auto-detect | any Mineflayer-supported version | Set `26.1` when the server is newer and translated by ViaVersion. Leave blank to auto-detect. |
| `MC_AUTH` | `offline` | must be `offline` | Enforced offline authentication. |
| `MC_CONNECT_TIMEOUT_MS` | `30000` | ≥ 3000 | Initial connection timeout. |
| `MC_RECONNECT_INITIAL_DELAY_MS` | `5000` | ≥ 1000 | First reconnect delay. |
| `MC_RECONNECT_MAX_DELAY_MS` | `120000` | ≥ 5000 | Maximum backoff delay. |
| `MC_RECONNECT_MAX_ATTEMPTS` | `12` | 0–100 | Reconnect attempts before giving up. |
| `MC_RESUME_TASKS_ON_RECONNECT` | `true` | boolean | Resume a compatible interrupted task after reconnecting. |

**Version note:** Mineflayer `4.39.1` supports Java `1.8.8`–`26.1`. For `26.4+`, run Paper with ViaVersion + ViaBackwards and set `MC_VERSION=26.1`. See the README for the full checklist.

---

## OpenRouter

| Variable | Default | Range | Purpose |
| --- | --- | --- | --- |
| `OPENROUTER_API_KEY` | empty | — | API key. Required when `LLM_PROVIDER=openrouter`. |
| `OPENROUTER_MODEL` | empty | — | Exact model ID. **Required**; no automatic model fallback. Must support tool calling. |
| `OPENROUTER_BASE_URL` | `https://openrouter.ai/api/v1` | URL | OpenAI-compatible base URL. |
| `OPENROUTER_TIMEOUT_MS` | `90000` | 5000–180000 | Per-request timeout. |
| `OPENROUTER_MAX_TOKENS` | `1500` | 128–16384 | Normal provider output allowance. |
| `OPENROUTER_REASONING_EFFORT` | `low` | `default`, `minimal`, `low`, `medium`, `high` | Reasoning budget hint. `low` is the documented normal setting. |
| `OPENROUTER_TEMPERATURE` | `0.2` | 0–2 | Sampling temperature. |
| `OPENROUTER_MAX_RETRIES` | `3` | 0–10 | Provider retry limit. |
| `OPENROUTER_REQUESTS_PER_MINUTE_LIMIT` | inherits `AI_REQUESTS_PER_MINUTE_LIMIT` (`20`) | 1–120 | OpenRouter-specific rate limit override. |
| `OPENROUTER_MIN_REQUEST_INTERVAL_MS` | `0` | 0–60000 | Minimum spacing between requests. |
| `OPENROUTER_APP_NAME` | `Minecraft-AI-Player` | — | Sent as the app name header. |
| `OPENROUTER_SITE_URL` | `http://localhost:3001` | URL | Sent as the site URL header. |

`OPENROUTER_MODEL` must be tool-capable. If the provider returns `400 Provider returned error`, retry or switch models with `/model <id>`. A `402` means the account has no credits.

---

## Nous fallback

The second provider is OpenAI-compatible. Set `LLM_PROVIDER=nous` to make it primary, or leave it on OpenRouter and use fallback.

| Variable | Default | Range | Purpose |
| --- | --- | --- | --- |
| `LLM_PROVIDER` | `openrouter` | `openrouter`, `nous` | Primary provider. |
| `LLM_FALLBACK_ENABLED` | `false` | boolean | Fall back to the other provider on failure. |
| `NOUS_API_KEY` | empty | — | Nous API key. |
| `NOUS_MODEL` | empty | — | Nous model ID; required when Nous is active. |
| `NOUS_BASE_URL` | `https://inference-api.nousresearch.com/v1` | URL | OpenAI-compatible endpoint. |
| `NOUS_TIMEOUT_MS` | inherits `OPENROUTER_TIMEOUT_MS` | 5000–180000 | Nous request timeout. |
| `NOUS_MAX_TOKENS` | inherits `OPENROUTER_MAX_TOKENS` | 128–16384 | Nous output allowance. |
| `NOUS_TEMPERATURE` | inherits `OPENROUTER_TEMPERATURE` | 0–2 | Nous sampling temperature. |
| `NOUS_MAX_RETRIES` | inherits `OPENROUTER_MAX_RETRIES` | 0–10 | Nous retry limit. |
| `NOUS_REQUESTS_PER_MINUTE_LIMIT` | `14` | 1–19 | Nous requests per minute. |
| `NOUS_MIN_REQUEST_INTERVAL_MS` | `4000` | 0–60000 | Minimum spacing between Nous requests. |

The `NOUS_*` timing variables are optional; when blank they follow the equivalent OpenRouter setting.

---

## Planner & AI loop

| Variable | Default | Range | Purpose |
| --- | --- | --- | --- |
| `AI_MAX_TOOL_CALLS_PER_CYCLE` | `10` | 1–30 | Tool calls allowed in one planning cycle. |
| `AI_MAX_STEPS_PER_TASK` | `25` | 1–100 | Planner steps per task. |
| `AI_MAX_REQUESTS_PER_TASK` | `40` | 1–200 | AI decisions per task. |
| `AI_MAX_DECISION_TOKENS` | `4096` | 128–16384 | Ceiling for truncated-output recovery. |
| `AI_MAX_OUTPUT_RECOVERIES` | `2` | 0–4 | Extra attempts when output is cut off. `0` disables recovery. |
| `AI_MAX_OBSERVATION_CALLS` | `6` | 3–30 | Inspections allowed without a successful action. |
| `AI_DECISION_INTERVAL_MS` | `300` | 0–60000 | Delay between decisions. |
| `AI_CONTEXT_HISTORY_LIMIT` | `24` | 4–100 | Conversation messages retained for planning. |
| `AI_REQUESTS_PER_MINUTE_LIMIT` | `20` | 1–120 | Global request rate limit. |
| `AI_LLM_DECOMPOSE` | `false` | boolean | Use the LLM for task decomposition. |
| `AI_MAX_LOCAL_PROJECT_BATCHES` | `64` | 1–256 | Local project batches per execution. |
| `AI_FAST_MODE` | `true` | boolean | Prefer fast local paths. |
| `AI_PRELOAD_WARMUP` | `true` | boolean | Warm provider/planner state at startup. |
| `AI_LOCAL_THOUGHT_CACHE` | `true` | boolean | Cache local thoughts. |
| `AI_LOCAL_FAST_THOUGHTS` | `true` | boolean | Emit fast local thought updates. |
| `AI_PROMPT_CACHE` | `true` | boolean | Cache prompt planning data. |
| `AI_SCOPE_TOOLS_BY_INTENT` | `true` | boolean | Narrow the tool list by intent. |
| `AUTO_LEARN_ENABLED` | `true` | boolean | Enable playbook learning. |
| `AUTO_LEARN_LLM_REFLECT` | `true` | boolean | Allow LLM reflection after tasks. |
| `SKILLS_ENABLED` | `true` | boolean | Load Markdown skills from `skills/`. |
| `TASK_AUTO_RERUN_ON_ERROR` | `true` | boolean | Auto-rerun non-fatal task failures. |
| `TASK_MAX_AUTO_RERUNS` | `2` | 0–10 | Auto-rerun limit. |
| `TASK_RERUN_DELAY_MS` | `3000` | 500–30000 | Delay before an auto-rerun. |

These caps stop runaway loops. Exhausted planning cycles, invalid requests, and repeated identical failures do not auto-rerun.

---

## Learning, memory & skills

| Variable | Default | Range | Purpose |
| --- | --- | --- | --- |
| `EXPERIENCE_BRAIN_ENABLED` | `true` | boolean | Record tool attempts, state changes, rewards, and hazards. |
| `SMART_BRAIN_ENABLED` | `true` | boolean | Enable compact world-model decisions. |
| `VOYAGER_LEARNING_ENABLED` | `true` | boolean | Enable the Voyager skill library. |
| `VOYAGER_CRITIC_RETRY` | `true` | boolean | Retry critic verification when a skill is close to passing. |
| `BRAIN_WRITE_SKILLS` | `true` | boolean | Write `data/brain-skills/<id>/SKILL.md` summaries. |
| `BRAIN_LOCAL_ONLY` | `true` | boolean | Keep learning local; no extra AI reflection calls. |
| `BRAIN_SKILLS_DIR` | `./data/brain-skills` | path | Generated experience skill files. |
| `VOYAGER_SKILLS_DIR` | `./data/voyager-skills` | path | Voyager skill files; derived from the brain skills directory when blank. |
| `LEARNINGS_MD_PATH` | `./data/learnings.md` | path | Human-readable playbook. Runtime data, not committed. |
| `SKILLS_DIR` | `./skills` | path | Drop-in Markdown skill playbooks. |
| `SQLITE_DB_PATH` | `./data/memory.db` | path | SQLite database for tasks, facts, projects, and experience. |

Learning is scoped by server, bot username, dimension, and game mode. Creative prompts exclude survival gathering rules and old coordinate lessons; survival tasks keep survival workflows. Existing Markdown learnings and skills continue to work alongside measured reward learning.

---

## Chat & authorization

| Variable | Default | Range | Purpose |
| --- | --- | --- | --- |
| `AUTHORIZED_PLAYERS` | empty | comma list | Players allowed to give gameplay tasks. |
| `ALLOW_ALL_PLAYERS` | `false` | boolean | Allow anyone to command the bot. |
| `BOT_CHAT_PREFIX` | `@<MC_USERNAME>` | string | Public-chat address prefix. |
| `CHAT_ALIASES` | empty | comma list | Extra names the bot responds to. |
| `CHAT_ANNOUNCE_TASKS` | `false` | boolean | Announce accepted tasks in public chat. |
| `CHAT_COOLDOWN_MS` | `1500` | 0–30000 | Minimum gap between bot chat messages. |
| `CHAT_MAX_MESSAGE_LENGTH` | `180` | 40–256 | Maximum outgoing chat length. |
| `CHAT_CONVERSATION_ENABLED` | `true` | boolean | Allow conversational replies. |
| `CHAT_PUBLIC_CONVERSATION` | `false` | boolean | Reply in public chat instead of whisper. |
| `CHAT_ALLOW_AUTONOMOUS_CHAT` | `true` | boolean | Allow the bot to speak without being addressed. |
| `CHAT_AUTO_ACCEPT_TPA` | `true` | boolean | Accept teleport requests automatically. |
| `CHAT_MENTION_ANYWHERE` | `true` | boolean | Recognize the bot name inside a sentence. |
| `CHAT_FOLLOWUP_WINDOW_MS` | `45000` | 0–300000 | How long a follow-up stays in context. |
| `CHAT_REPLY_COOLDOWN_MS` | `2500` | 0–60000 | Cooldown between conversational replies. |
| `CHAT_REPLY_MAX_TOKENS` | `500` | 64–2048 | Reply generation allowance. |
| `CHAT_REPLY_TEMPERATURE` | `0.65` | 0–1.5 | Reply sampling temperature. |
| `CHAT_CONVERSATION_TURNS` | `10` | 2–30 | Conversation turns retained. |

---

## Safety & gameplay limits

| Variable | Default | Range | Purpose |
| --- | --- | --- | --- |
| `MAX_NAVIGATION_DISTANCE` | `250` | 10–2000 | Maximum single navigation distance. |
| `MAX_MINING_DURATION_MS` | `90000` | 5000–600000 | Mining time budget. |
| `MAX_BUILD_BLOCKS` | `4000` | 1–10000 | Blocks per build request. |
| `PROJECT_BATCH_PLACEMENTS` | `512` | 1–2048 | Placements per saved batch. |
| `MAX_CLEAR_VOLUME` | `32768` | 1–131072 | Maximum clearing volume. |
| `CREATIVE_CLEAR_BATCH_DURATION_MS` | `120000` | 1000–150000 | Creative clearing batch budget. |
| `EDIT_BATCH_DURATION_MS` | `120000` | 1000–150000 | Edit batch budget. |
| `CREATIVE_ACTION_DELAY_MS` | `25` | 0–500 | Delay between creative actions. |
| `BUILD_PLACEMENT_DELAY_MS` | `50` | 0–2000 | Delay between placements. |
| `BUILD_BATCH_DURATION_MS` | `150000` | 1000–150000 | Build batch time budget. |
| `TOOL_EXECUTION_TIMEOUT_MS` | `45000` | 2000–300000 | Per-tool timeout. |
| `ALLOW_BLOCK_BREAKING` | `true` | boolean | Allow the bot to break blocks. |
| `ALLOW_PLAYER_STRUCTURE_BREAKING` | `false` | boolean | Allow breaking player-built structures. |
| `ALLOW_PVP` | `false` | boolean | Allow attacking players. |
| `ALLOW_HOSTILE_COMBAT` | `true` | boolean | Allow fighting hostile mobs. |
| `ALLOW_DROP_ITEMS` | `false` | boolean | Allow dropping items. |

Limits pause saved work; they do not silently convert a partial build into success.

---

## Survival thresholds

| Variable | Default | Range | Purpose |
| --- | --- | --- | --- |
| `LOW_HEALTH_THRESHOLD` | `8` | 1–19 | Health at which the bot becomes cautious. |
| `CRITICAL_HEALTH_THRESHOLD` | `5` | 1–18 | Health at which mining/building pauses for recovery. |
| `LOW_FOOD_THRESHOLD` | `14` | 1–19 | Food level that triggers eating. |
| `AUTO_EAT_ENABLED` | `true` | boolean | Automatic eating. |
| `AUTO_DEFEND_ENABLED` | `true` | boolean | Automatic self-defense. |
| `ALLOW_FOOD_HUNTING` | `true` | boolean | Allow hunting for food. |
| `PROTECTED_ITEMS` | diamond, diamond_pickaxe, diamond_sword, iron_pickaxe, iron_sword, crafting_table, furnace, torch, shield, cooked_beef, bread | comma list | Items that are never auto-dropped. |

Minecraft's maximum health and food are both 20. Thresholds are evaluated against the live server values.

---

## Storage, logging & terminal

| Variable | Default | Range | Purpose |
| --- | --- | --- | --- |
| `SQLITE_DB_PATH` | `./data/memory.db` | path | SQLite database file. |
| `LOG_LEVEL` | `info` | `error`, `warn`, `info`, `debug` | Logging verbosity. |
| `LOG_DIR` | `./logs` | path | Log output directory. |
| `TERMINAL_PROMPT` | `true` | boolean | Enable the interactive terminal prompt. |

API keys are redacted in logs.

---

## Template vs code defaults

`.env.example` is a template with some deliberate recommendations that differ from the code fallback. The code default applies only when a variable is missing or blank.

| Variable | `.env.example` | Code default |
| --- | --- | --- |
| `OPENROUTER_REASONING_EFFORT` | `minimal` | `low` |
| `OPENROUTER_SITE_URL` | `http://localhost:3000` | `http://localhost:3001` |
| `LLM_FALLBACK_ENABLED` | `true` | `false` |
| `CHAT_ANNOUNCE_TASKS` | `true` | `false` |
| `CHAT_PUBLIC_CONVERSATION` | `true` | `false` |
| `AI_DECISION_INTERVAL_MS` | `50` | `300` |
| `NOUS_REQUESTS_PER_MINUTE_LIMIT` | `16` | `14` |
| `NOUS_MIN_REQUEST_INTERVAL_MS` | `3200` | `4000` |

All other variables in `.env.example` match their code defaults. `OPENROUTER_BASE_URL` and `NOUS_BASE_URL` may be left blank to use the built-in endpoints. For predictable behavior, copy the template and set values explicitly instead of relying on blanks.

---

## Example profiles

### A. Local creative test server

Use a flat world in creative to test building without gathering.

```ini
MC_HOST=localhost
MC_PORT=25565
MC_VERSION=26.1
MC_AUTH=offline
MC_USERNAME=BuilderBot

OPENROUTER_API_KEY=sk-or-v1-...
OPENROUTER_MODEL=openai/gpt-4o-mini

AUTHORIZED_PLAYERS=YourName
BOT_CHAT_PREFIX=@BuilderBot
```

The bot reads creative mode from the server and provisions blocks itself. Keep one empty hotbar slot.

### B. Aternos / Paper survival on a newer version

Server side: enable **Cracked**, run **Paper**, install **ViaVersion** and **ViaBackwards**, restart.

```ini
MC_HOST=your-server.aternos.me
MC_PORT=25565
MC_VERSION=26.1
MC_AUTH=offline
MC_USERNAME=AI_Bot

OPENROUTER_API_KEY=sk-or-v1-...
OPENROUTER_MODEL=openai/gpt-4o-mini

AUTHORIZED_PLAYERS=YourName
AUTO_EAT_ENABLED=true
CRITICAL_HEALTH_THRESHOLD=5
```

Do **not** set `MC_VERSION=26.4`; Mineflayer cannot speak that protocol directly.

### C. Free / low-cost model

```ini
OPENROUTER_MODEL=openai/gpt-4o-mini
OPENROUTER_MAX_TOKENS=1200
AI_MAX_REQUESTS_PER_TASK=25
AI_MAX_TOOL_CALLS_PER_CYCLE=6
AI_CONTEXT_HISTORY_LIMIT=12
AI_REQUESTS_PER_MINUTE_LIMIT=12
```

Free models can be rate-limited or reject tool calls. Prefer a model with reliable function calling.

### D. Rate-limit-safe Nous setup

```ini
LLM_PROVIDER=nous
NOUS_API_KEY=...
NOUS_MODEL=...
NOUS_REQUESTS_PER_MINUTE_LIMIT=14
NOUS_MIN_REQUEST_INTERVAL_MS=4000
LLM_FALLBACK_ENABLED=true
OPENROUTER_API_KEY=sk-or-v1-...
OPENROUTER_MODEL=openai/gpt-4o-mini
```

Keep an OpenRouter key configured if fallback is enabled.

---

## Secrets & security

- Never commit `.env`; it is already in `.gitignore`. Use `.env.example` for shareable defaults.
- API keys are redacted from logs, but local log files and SQLite still contain task text and world data.
- `data/` and `logs/` are runtime-only and gitignored.
- `AUTHORIZED_PLAYERS` is the main in-game security boundary. Do not enable `ALLOW_ALL_PLAYERS` on a public server.
- `MC_AUTH` must stay `offline`; this project does not support Microsoft account login.

---

## Runtime changes

Some settings can change without editing `.env`:

| Action | Effect |
| --- | --- |
| `/model <id>` | Switches the active model for the current process. |
| `/reconnect` | Reconnects with the loaded configuration. |
| `/pause`, `/resume`, `/stop` | Controls the current task. |
| `/brain`, `/learnings`, `/skills` | Inspect or reload learning state. |

Everything else — server address, username, API keys, thresholds, and limits — requires a restart. Restarting also clears in-memory prompt/thought caches.
