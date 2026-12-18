'use strict';

const crypto = require('crypto');
const { digest, fault, canonical } = require('./protocol');

class ObjectiveIngress {
  constructor({ store, planner, config, logger }) {
    Object.assign(this, { store, planner, config, logger });
    this.pending = new Set();
    store.db.exec(`CREATE TABLE IF NOT EXISTS team_objective_events (
      id TEXT PRIMARY KEY, dedup_key TEXT NOT NULL, created_at INTEGER NOT NULL, state TEXT NOT NULL, result TEXT
    )`);
    // Do not replay old human commands after a restart.
    store.db.exec("UPDATE team_objective_events SET state = 'interrupted' WHERE state = 'planning'");
  }

  submit(input, secret) {
    this.store.session(input, secret);
    if (!this.store.executionEnabled) throw fault(409, 'EXECUTION_DISABLED', 'Enable the team on the boss before accepting in-game build requests.');
    if (!/^[A-Za-z0-9_]{1,16}$/.test(input.speaker || '') || typeof input.message !== 'string' || input.message.length > 512) throw fault(400, 'INVALID_CHAT', 'Chat request is invalid.');
    if (this.store.db.prepare('SELECT id FROM workers WHERE username = ? COLLATE NOCASE').get(input.speaker)) throw fault(403, 'TEAMMATE_CHAT', 'Teammate announcements never create objectives.');
    if (!this.config.chat.allowAllPlayers && !this.config.chat.authorizedPlayers.some((name) => name.toLowerCase() === input.speaker.toLowerCase())) throw fault(403, 'UNAUTHORIZED_PLAYER', 'Player is not authorized by the boss configuration.');
    const prefix = ['@team', this.config.chat.prefix].filter(Boolean).find((entry) => input.message.toLowerCase().startsWith(`${entry.toLowerCase()} `));
    if (!prefix) throw fault(400, 'UNADDRESSED_CHAT', 'Address @team or the configured team chat prefix.');
    const instruction = input.message.slice(prefix.length).trim();
    const key = digest(`${input.speaker.toLowerCase()}\0${instruction}`);
    const previous = this.store.db.prepare('SELECT * FROM team_objective_events WHERE dedup_key = ? AND created_at > ? ORDER BY created_at DESC LIMIT 1').get(key, this.store.now() - 5000);
    if (previous) return { accepted: true, primary: false, objectiveId: previous.id, state: previous.state };
    const id = `chat_${crypto.randomUUID().replace(/-/g, '')}`;
    this.store.db.prepare("INSERT INTO team_objective_events VALUES (?, ?, ?, 'planning', NULL)").run(id, key, this.store.now());
    const promise = (async () => {
      try {
        let result;
        const active = this.store.scheduler.status().filter((project) => !['complete', 'cancelled'].includes(project.state));
        if (/^(?:resume|continue)\b/i.test(instruction)) {
          const requested = instruction.replace(/^(?:resume|continue)\s*/i, '');
          const project = active.find((entry) => entry.projectId === requested) || (active.length === 1 ? active[0] : null);
          if (!project) throw fault(409, 'PROJECT_REQUIRED', 'Choose an existing unfinished project to resume.');
          result = this.store.scheduler.resume({ projectId: project.projectId });
        } else if (/^(?:stop|cancel)\b/i.test(instruction)) {
          for (const item of active) {
            const project = this.store.reservations.project(item.projectId);
            this.store.reservations.changeProject({ projectId: project.id, revision: project.revision, generation: project.generation, action: 'cancel' });
          }
          result = { cancelled: active.map((project) => project.projectId) };
        } else {
          if (!/\b(?:build|make|construct|create|add|place)\b/i.test(instruction)) throw fault(400, 'UNSUPPORTED_OBJECTIVE', 'Team mode currently accepts construction objectives, resume, and stop.');
          if (/\bhere\b/i.test(instruction) && !input.origin) throw fault(409, 'PLAYER_POSITION_REQUIRED', 'A worker must see the requesting player to build here; otherwise provide coordinates in the boss terminal.');
          result = await this.planner.plan({ projectId: id, instruction, origin: input.origin });
        }
        this.store.db.prepare("UPDATE team_objective_events SET state = 'accepted', result = ? WHERE id = ?").run(canonical(result), id);
        this.logger.info(`Team objective ${id}: saved ${JSON.stringify(result)}.`);
      } catch (error) {
        this.store.db.prepare("UPDATE team_objective_events SET state = 'failed', result = ? WHERE id = ?").run(canonical({ error: error.message }), id);
        this.logger.warn(`Team objective ${id} failed: ${error.message}`);
      }
    })();
    this.pending.add(promise);
    promise.finally(() => this.pending.delete(promise));
    return { accepted: true, primary: true, objectiveId: id, state: 'planning' };
  }

  async close() { await Promise.allSettled([...this.pending]); }
}

module.exports = { ObjectiveIngress };
