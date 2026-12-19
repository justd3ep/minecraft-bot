'use strict';

const { liveContext } = require('./runtime-context');

const CACHE_TTL_MS = 5000;
const MAX_CELL_COST = 4;

// Historical damage is association, not proof of a permanent hazard. Add a
// bounded, decaying cost rather than forbidding an entire region forever.
function createLearnedRiskCost(bot, { memoryManager, config, now = Date.now } = {}) {
  let cachedAt = -Infinity;
  let cachedKey = '';
  let cachedRevision = -1;
  let cells = new Map();
  let active = false;

  const refresh = (force = false) => {
    const db = memoryManager?.db;
    const context = liveContext(bot, config);
    if (!db?.open || context.gameMode !== 'survival' || config?.learning?.enabled === false) {
      cells = new Map();
      active = false;
      cachedKey = '';
      cachedAt = now();
      return false;
    }
    const revision = memoryManager.experienceBrain?.hazardRevision || 0;
    const server = context.scope.slice(0, context.scope.lastIndexOf('/'));
    const key = `${server}|${context.dimension}|${revision}`;
    const ts = now();
    if (!force && key === cachedKey && revision === cachedRevision && ts - cachedAt < CACHE_TTL_MS) {
      return active;
    }
    const next = new Map();
    try {
      const rows = db.prepare(`SELECT after_json,before_json,health_loss,deaths,created_at FROM brain_experiences
        WHERE substr(scope,1,instr(scope,'/')-1)=? AND game_mode='survival'
        AND kind IN ('health_loss','death') AND created_at>? ORDER BY id DESC LIMIT 256`)
        .all(server, new Date(ts - 86400000).toISOString());
      for (const row of rows) {
        const state = JSON.parse(row.after_json || '{}');
        const before = JSON.parse(row.before_json || '{}');
        const p = state.position || before.position;
        if ((state.dimension || before.dimension) !== context.dimension || !p || ![p.x, p.y, p.z].every(Number.isFinite)) continue;
        const cellKey = `${Math.floor(p.x / 16)},${Math.floor(p.z / 16)}`;
        const entries = next.get(cellKey) || [];
        const age = Math.max(0, ts - Date.parse(row.created_at));
        const cost = Math.min(3, row.health_loss / 12 + row.deaths * 2.5) * Math.pow(0.5, age / 7200000);
        if (cost <= 0.05) continue;
        entries.push({ y: p.y, cost });
        next.set(cellKey, entries);
      }
      cells = next;
      active = cells.size > 0;
    } catch (_) {
      cells = new Map();
      active = false;
    } // Never break navigation for a missing/locked history table.
    cachedAt = ts;
    cachedKey = key;
    cachedRevision = revision;
    return active;
  };

  const costFn = block => {
    // Only re-query SQLite when cache expires or revision/context changed.
    // Callers using attachLearnedRiskCost() refresh once per path search instead.
    if (!costFn._externallySynced) {
      refresh(false);
    }
    if (!active) return 0;
    const p = block?.position || block;
    if (!p || ![p.x, p.y, p.z].every(Number.isFinite)) return 0;
    const evidence = cells.get(`${Math.floor(p.x / 16)},${Math.floor(p.z / 16)}`);
    if (!evidence) return 0;
    let total = 0;
    for (let i = 0; i < evidence.length; i++) {
      if (Math.abs(evidence[i].y - p.y) <= 4) {
        total += evidence[i].cost;
        if (total >= MAX_CELL_COST) return MAX_CELL_COST;
      }
    }
    return total;
  };
  costFn.refresh = refresh;
  costFn.hasActiveCells = () => active;
  costFn._externallySynced = false;
  return costFn;
}

/**
 * Keep learned risk cost synced before each path search and detach it from
 * movements.exclusionAreasStep when empty so mineflayer-pathfinder retains
 * enablePathShortcut optimization.
 */
function attachLearnedRiskCost(bot, movements, options = {}) {
  const costFn = createLearnedRiskCost(bot, options);
  costFn._externallySynced = true;
  const sync = () => {
    const hasCells = costFn.refresh(false);
    const list = movements?.exclusionAreasStep;
    if (!Array.isArray(list)) return hasCells;
    const idx = list.indexOf(costFn);
    if (hasCells && idx === -1) list.push(costFn);
    else if (!hasCells && idx !== -1) list.splice(idx, 1);
    return hasCells;
  };
  sync();
  return { costFn, sync };
}

module.exports = { createLearnedRiskCost, attachLearnedRiskCost };
