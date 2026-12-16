# Repository map

The root `package.json` owns the Mineflayer runtime. The test suite is local-only and excluded from the published repository. `src/builder/vendor` contains imported generator code used by the builder and has its own module type declaration. Keep changes to that imported code separate from the bot's adapters in `src/builder`.

| Path | Responsibility |
| --- | --- |
| `src/ai` | Model providers, prompts, and tool calling |
| `src/brain` | Autonomous decisions and the compact world view |
| `src/planning` | Tasks, build plans, execution, and recovery |
| `src/tools` | Gameplay tool implementations and cancellation |
| `src/memory` | SQLite state and learned skills |
| `src/survival` | Emergency survival behaviour |
| `src/builder` | Blueprint adapters and imported generators |
| `skills` | Instructions loaded for bot reasoning |
| `schematics` | WorldEdit building plans |
| `docs` | Configuration, architecture, roadmap, and benchmark references |
| `tests` | Local-only automated scenarios (gitignored, not published) |

Run `npm run audit:layout` to list nested Git directories, mod archives, and package manifests. The audit does not move or delete files. `data`, `logs`, and `node_modules` contain generated runtime files and are excluded from the scan.

Run `npm run benchmark:live` while the Minecraft server is online to measure connection and a small read-only world sample. This benchmark does not place, dig, move, or send chat. It is a connectivity and observation baseline, not a construction quality measurement.
