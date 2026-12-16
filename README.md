# MineAgent

A bot that plays Minecraft on its own. Tell it a goal in plain English, like "build a shelter and get iron tools", and it works toward it: exploring, mining, crafting, fighting, building, and talking in chat.

It's built on Mineflayer. An LLM chooses actions through tool calls (OpenRouter or Nous), a planner splits big goals into smaller tasks, and SQLite keeps its memory between sessions.

It joins as a regular offline-mode client, so you don't need mods or a Microsoft/Mojang account. The server must have online-mode off.

**More documentation:** [Configuration & `.env` reference](docs/CONFIGURATION.md) · [Repository map](docs/REPOSITORY_MAP.md) · [Architecture](docs/ARCHITECTURE_OWNERSHIP.md) · [Skill roadmap](docs/SKILL_ROADMAP.md) · [Benchmark baseline](docs/BENCHMARK_BASELINE.md)

---

## Survival & Creative Support

The bot reads your live game mode from the server on every task:

- **Survival:** Tracks hunger, health, tool tiers, and hazards; gathers, crafts, smelts, eats, hunts food, and checks required build materials before building.
- **Creative:** Flies via `move_to` when needed, picks items from the creative catalog automatically (keep one empty hotbar slot), verifies every placed block, and omits survival gathering rules from prompts.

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
