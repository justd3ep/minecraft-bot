# Live benchmark baseline

Run date: 2026-12-14.

The read-only benchmark connected to the configured Minecraft server, waited for the nearby chunk, and sampled a 5×5×5 area. It made no world edits and sent no chat.

| Measurement | Run 1 | Run 2 |
| --- | ---: | ---: |
| Connection to spawn | 2,517 ms | 2,211 ms |
| Nearby chunk ready after spawn | 112 ms | 212 ms |
| Cells sampled | 125 | 125 |
| Loaded cells | 125 | 125 |
| Solid cells | 59 | 59 |
| Local sample time | 0.97 ms | 0.80 ms |

These are two runs on Minecraft server version 26.1. Connection latency can vary. They establish connectivity and observation performance only. They do not measure navigation, gathering, survival, construction quality, API cost, or task completion. Run `npm run benchmark:live` for another read-only sample.
