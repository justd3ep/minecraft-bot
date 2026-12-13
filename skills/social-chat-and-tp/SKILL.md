---
name: social-chat-and-tp
description: Read Minecraft chat, reply naturally to players, accept TPA requests, and teleport to players.
triggers: [chat, reply, say, message, whisper, tp, tpa, tpaccept, tpdeny, tpahere, teleport]
always: false
enabled: true
---

# Chat, Replies & Teleport Handling

- To inspect what players or the server recently wrote in chat, call `get_recent_chat(limit=15)`.
- To reply in public Minecraft chat, call `send_chat(message)`. Keep replies concise and helpful (1 short sentence).
- To accept or decline an incoming TPA teleport request, call `teleport_action(action="accept")` (`/tpaccept`) or `teleport_action(action="deny")` (`/tpdeny`).
- To teleport to a player who asked you to come over: call `teleport_action(action="tpa", targetPlayer="<name>")` (or `action="tp"` — automatically falls back to `/tpa` if `/tp` requires OP).
