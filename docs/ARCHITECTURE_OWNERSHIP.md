# Architecture & Subsystem Ownership

This document maps each core responsibility in `d:\vibeCode\minecraft-bot-main` to its authoritative modules.

| Subsystem | Authoritative Modules | Responsibility |
| --- | --- | --- |
| **Bot Runtime & Creative** | `src/bot/connection.js`, `src/bot/plugins.js`, `src/bot/events.js`, `src/bot/creative.js` | Connection lifecycle, pathfinder configuration, live state telemetry, creative flight & single scratch slot selection |
| **Chat Ingress & Companion** | `src/chat/chat-handler.js`, `src/chat/companion-chat.js` | UUID-verified chat routing, duplicate packet suppression, TPA auto-accept, and non-blocking conversational replies |
| **AI Providers & Tool Calling** | `src/ai/openrouter.js`, `src/ai/tool-caller.js`, `src/ai/planner.js`, `src/ai/prompts.js` | OpenRouter/Nous failover with persisted cooldowns, scan caching, prompt history compression, and multi-cycle decomposition |
| **Task Control, Verification & Recovery** | `src/planning/task-manager.js`, `src/planning/executor.js`, `src/planning/completion-verifier.js`, `src/planning/recovery.js`, `src/planning/movement-arbiter.js` | Durable task state, outage pause/resume, unified post-condition verification, 3-cycle no-progress detection, and exclusive movement arbitration |
| **Building, Schematics & Repair** | `src/builder/schematic-library.js`, `src/builder/autobuild-policy.js`, `src/builder/architecture-validator.js`, `src/planning/blueprint-engine.js`, `src/planning/structure-inspector.js`, `src/planning/build-site-anchor.js` | `.schem` / `.nbt` / `.litematic` / `.schematic` loading, directional placement + state correction pass, temporary scaffolding, saved blueprint exact-repair diffs, rollback history, and cross-task build site anchoring |
| **Memory & Self-Learning** | `src/memory/database.js`, `src/memory/memory-manager.js`, `src/memory/voyager-learner.js`, `src/memory/auto-learner.js` | SQLite persistence (`tasks`, `schematic_plans`, `constructed_structures`, `build_edit_history`), typed memory views, and strict verified skill learning |
| **Brain & Survival** | `src/brain/smart-brain.js`, `src/brain/sbl-behaviours.js`, `src/brain/world-model.js`, `src/survival/survival-manager.js` | Priority reflex brain, live world-model summary, emergency movement preemption, and auto-eat/flee/defend handling |
| **Dashboard & Security** | `src/server/dashboard-server.js`, `dashboard/src/App.jsx` | Socket.IO state telemetry, hierarchical checklist UI, spatial/skills explorer, undo control, and optional `DASHBOARD_AUTH_TOKEN` enforcement |
