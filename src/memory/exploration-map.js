'use strict';

const fs = require('fs');
const path = require('path');
const { Vec3 } = require('vec3');

const chunkCoord = v => Math.floor(v / 16);
const chunkKey = (dim, cx, cz) => `${dim}:${cx}:${cz}`;
const worldMapScope = config => {
  const host = String(config?.minecraft?.host || 'local').trim().toLowerCase();
  const port = config?.minecraft?.port || 25565;
  const epoch = String(config?.team?.worldEpoch || 'default').trim().toLowerCase() || 'default';
  return `${host}:${port}/${epoch}`;
};

/**
 * Persistent Xaero-style fog-of-war chunk map backed by SQLite (`explored_chunks`)
 * with automatic village landmark persistence into `locations`.
 * Scoped by server `host:port/worldEpoch` (not username) so all accounts on the
 * same world share one map; bump TEAM_WORLD_EPOCH when the server seed changes.
 */
class ExplorationMap {
  constructor({ memoryManager = null, config = {}, now = Date.now } = {}) {
    this.memory = memoryManager;
    this.db = memoryManager?.db || null;
    this.config = config;
    this.now = now;
    this.scope = worldMapScope(config);
    this._memoryChunks = new Map();
    this._lastChunkKey = null;
    this._lastMapDumpAt = -Infinity;
    this._hasTable = null;
  }

  _canUseDb() {
    if (!this.db?.open) return false;
    if (this._hasTable === null) {
      try {
        this._hasTable = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='explored_chunks'").get());
      } catch {
        this._hasTable = false;
      }
    }
    return this._hasTable;
  }

  recordPosition(bot, { biome = 'unknown', hasVillage = false, hasHazard = false, hasTrees = false, hasWater = false } = {}) {
    if (!bot?.entity?.position) return null;
    const dim = bot.game?.dimension || 'overworld';
    const pos = bot.entity.position.floored();
    const cx = chunkCoord(pos.x);
    const cz = chunkCoord(pos.z);
    const key = chunkKey(dim, cx, cz);
    const cleanBiome = String(biome || 'unknown').toLowerCase().replace(/^minecraft:/, '');
    const trees = Boolean(hasTrees || /forest|taiga|jungle|grove|mangrove|cherry|birch|dark_oak/.test(cleanBiome));
    const water = Boolean(hasWater || /ocean|river|beach|swamp/.test(cleanBiome));
    const existing = this.getChunk(dim, cx, cz);
    const sameChunk = this._lastChunkKey === key;
    const newFlag = (hasVillage && !existing?.has_village) || (hasHazard && !existing?.has_hazard) ||
      (trees && !existing?.has_trees) || (water && !existing?.has_water);
    if (sameChunk && !newFlag) return existing;

    this._lastChunkKey = key;
    const ts = new Date(this.now()).toISOString();
    const row = {
      scope: this.scope,
      dimension: dim,
      chunk_x: cx,
      chunk_z: cz,
      biome: cleanBiome !== 'unknown' ? cleanBiome : (existing?.biome || 'unknown'),
      surface_y: pos.y,
      has_water: (existing?.has_water || water) ? 1 : 0,
      has_trees: (existing?.has_trees || trees) ? 1 : 0,
      has_village: (existing?.has_village || hasVillage) ? 1 : 0,
      has_hazard: (existing?.has_hazard || hasHazard) ? 1 : 0,
      visit_count: (existing?.visit_count || 0) + (sameChunk ? 0 : 1),
      first_seen_at: existing?.first_seen_at || ts,
      last_seen_at: ts,
    };

    if (this._canUseDb()) {
      this.db.prepare(`INSERT INTO explored_chunks
        (scope,dimension,chunk_x,chunk_z,biome,surface_y,has_water,has_trees,has_village,has_hazard,visit_count,first_seen_at,last_seen_at)
        VALUES (@scope,@dimension,@chunk_x,@chunk_z,@biome,@surface_y,@has_water,@has_trees,@has_village,@has_hazard,@visit_count,@first_seen_at,@last_seen_at)
        ON CONFLICT(scope,dimension,chunk_x,chunk_z) DO UPDATE SET
          biome=CASE WHEN excluded.biome!='unknown' THEN excluded.biome ELSE explored_chunks.biome END,
          surface_y=excluded.surface_y,
          has_water=MAX(explored_chunks.has_water,excluded.has_water),
          has_trees=MAX(explored_chunks.has_trees,excluded.has_trees),
          has_village=MAX(explored_chunks.has_village,excluded.has_village),
          has_hazard=MAX(explored_chunks.has_hazard,excluded.has_hazard),
          visit_count=excluded.visit_count,
          last_seen_at=excluded.last_seen_at`).run(row);
    } else {
      this._memoryChunks.set(key, row);
    }

    if (hasVillage && (!existing?.has_village)) {
      this.rememberVillage(dim, pos);
    }
    return row;
  }

  rememberVillage(dimension, pos) {
    const cx = chunkCoord(pos.x);
    const cz = chunkCoord(pos.z);
    const epoch = String(this.config?.team?.worldEpoch || 'default').trim().toLowerCase() || 'default';
    const name = epoch === 'default'
      ? `village_${dimension}_${cx}_${cz}`
      : `village_${epoch}_${dimension}_${cx}_${cz}`;
    try {
      if (this.memory?.saveLocation) {
        this.memory.saveLocation({
          name,
          category: 'village',
          dimension,
          x: pos.x,
          y: pos.y,
          z: pos.z,
          notes: `Auto-saved discovered village (world=${this.scope})`,
        });
      }
    } catch {
      // Landmark bookmarking is best-effort.
    }
  }

  getChunk(dimension, cx, cz) {
    if (this._canUseDb()) {
      return this.db.prepare(
        'SELECT * FROM explored_chunks WHERE scope=? AND dimension=? AND chunk_x=? AND chunk_z=?'
      ).get(this.scope, dimension, cx, cz) || null;
    }
    return this._memoryChunks.get(chunkKey(dimension, cx, cz)) || null;
  }

  isExplored(dimension, x, z) {
    return Boolean(this.getChunk(dimension, chunkCoord(x), chunkCoord(z)));
  }

  listVillages(dimension = 'overworld') {
    if (this._canUseDb()) {
      return this.db.prepare(
        'SELECT chunk_x, chunk_z, surface_y, biome, last_seen_at FROM explored_chunks WHERE scope=? AND dimension=? AND has_village=1 ORDER BY last_seen_at DESC'
      ).all(this.scope, dimension);
    }
    return [...this._memoryChunks.values()].filter(r => r.dimension === dimension && r.has_village);
  }

  findNearestVillage(bot) {
    const dim = bot?.game?.dimension || 'overworld';
    const villages = this.listVillages(dim);
    if (!villages.length || !bot?.entity?.position) return null;
    const pos = bot.entity.position;
    const nearest = [...villages].sort((a, b) =>
      Math.hypot(a.chunk_x * 16 + 8 - pos.x, a.chunk_z * 16 + 8 - pos.z) -
      Math.hypot(b.chunk_x * 16 + 8 - pos.x, b.chunk_z * 16 + 8 - pos.z))[0];
    return {
      x: nearest.chunk_x * 16 + 8,
      y: nearest.surface_y ?? Math.round(pos.y),
      z: nearest.chunk_z * 16 + 8,
      biome: nearest.biome,
      lastSeenAt: nearest.last_seen_at,
    };
  }

  getStats(dimension = 'overworld') {
    if (this._canUseDb()) {
      return this.db.prepare(
        'SELECT COUNT(*) AS chunks, SUM(has_village) AS villages, SUM(has_hazard) AS hazards FROM explored_chunks WHERE scope=? AND dimension=?'
      ).get(this.scope, dimension) || { chunks: 0, villages: 0, hazards: 0 };
    }
    const rows = [...this._memoryChunks.values()].filter(r => r.dimension === dimension);
    return {
      chunks: rows.length,
      villages: rows.filter(r => r.has_village).length,
      hazards: rows.filter(r => r.has_hazard).length,
    };
  }

  /**
   * Pick the nearest unexplored chunk within `maxRadius` blocks of `origin`
   * (skipping chunks marked hazardous), returning a safe world waypoint step.
   */
  pickFrontierTarget(bot, origin = null, { maxRadius = 512, minStep = 24, maxStep = 40, skip = () => false } = {}) {
    if (!bot?.entity?.position) return null;
    const dim = bot.game?.dimension || 'overworld';
    const feet = bot.entity.position.floored();
    const anchor = (origin || bot.entity.position).floored();
    const curCx = chunkCoord(feet.x);
    const curCz = chunkCoord(feet.z);
    const maxChunkRadius = Math.max(2, Math.ceil(maxRadius / 16));

    for (let ring = 1; ring <= maxChunkRadius; ring++) {
      const candidates = [];
      for (let dx = -ring; dx <= ring; dx++) {
        for (let dz = -ring; dz <= ring; dz++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== ring) continue;
          const cx = curCx + dx;
          const cz = curCz + dz;
          const centerX = cx * 16 + 8;
          const centerZ = cz * 16 + 8;
          const distFromOrigin = Math.hypot(centerX - anchor.x, centerZ - anchor.z);
          if (distFromOrigin > maxRadius) continue;
          if (this.getChunk(dim, cx, cz)) continue;
          const target = new Vec3(centerX, feet.y, centerZ);
          if (skip(target, cx, cz)) continue;
          candidates.push({ target, cx, cz, dist: Math.hypot(centerX - feet.x, centerZ - feet.z) });
        }
      }
      if (!candidates.length) continue;
      candidates.sort((a, b) => a.dist - b.dist);
      const chosen = candidates[0];
      // Cap individual walk hops to maxStep so pathfinder stays fast and reliable.
      if (chosen.dist > maxStep) {
        const ratio = Math.max(minStep, maxStep) / chosen.dist;
        return new Vec3(
          Math.round(feet.x + (chosen.target.x - feet.x) * ratio),
          feet.y,
          Math.round(feet.z + (chosen.target.z - feet.z) * ratio)
        );
      }
      return chosen.target;
    }
    return null;
  }

  renderAsciiMap(bot, { radiusChunks = 8 } = {}) {
    const dim = bot?.game?.dimension || 'overworld';
    const feet = bot?.entity?.position?.floored?.() || new Vec3(0, 64, 0);
    const curCx = chunkCoord(feet.x);
    const curCz = chunkCoord(feet.z);
    const rows = new Map();
    if (this._canUseDb()) {
      const list = this.db.prepare(
        'SELECT * FROM explored_chunks WHERE scope=? AND dimension=? AND chunk_x BETWEEN ? AND ? AND chunk_z BETWEEN ? AND ?'
      ).all(this.scope, dim, curCx - radiusChunks, curCx + radiusChunks, curCz - radiusChunks, curCz + radiusChunks);
      for (const r of list) rows.set(chunkKey(dim, r.chunk_x, r.chunk_z), r);
    } else {
      for (const [k, r] of this._memoryChunks) rows.set(k, r);
    }
    const lines = [];
    for (let dz = -radiusChunks; dz <= radiusChunks; dz++) {
      let line = '';
      for (let dx = -radiusChunks; dx <= radiusChunks; dx++) {
        if (dx === 0 && dz === 0) { line += '@'; continue; }
        const r = rows.get(chunkKey(dim, curCx + dx, curCz + dz));
        if (!r) line += ' ';
        else if (r.has_village) line += 'V';
        else if (r.has_hazard) line += '!';
        else if (r.has_water) line += 'W';
        else if (r.has_trees) line += 'T';
        else line += '.';
      }
      lines.push(line);
    }
    return lines.join('\n');
  }

  maybeWriteMapFile(bot, outPath = path.join(process.cwd(), 'logs', 'world-map.txt')) {
    if (process.env.NODE_TEST_CONTEXT || !bot?.entity?.position) return false;
    if (this.now() - this._lastMapDumpAt < 10000) return false;
    this._lastMapDumpAt = this.now();
    try {
      const dim = bot.game?.dimension || 'overworld';
      const stats = this.getStats(dim);
      const villages = this.listVillages(dim).slice(0, 5)
        .map(v => `(${v.chunk_x * 16 + 8}, ${v.surface_y ?? '?'}, ${v.chunk_z * 16 + 8})`).join(', ');
      const text = [
        `World Map (${dim}) | Updated: ${new Date(this.now()).toISOString()}`,
        `Explored chunks: ${stats.chunks || 0} | Villages: ${stats.villages || 0} | Hazards: ${stats.hazards || 0}`,
        `Legend: @=bot V=village !=hazard W=water T=forest .=explored (blank=unexplored)`,
        '',
        this.renderAsciiMap(bot, { radiusChunks: 8 }),
        '',
        ...(villages ? [`Saved villages: ${villages}`] : ['Saved villages: none yet']),
      ].join('\n');
      fs.writeFile(outPath, text, () => {});
      return true;
    } catch {
      return false;
    }
  }
}

module.exports = { ExplorationMap, chunkCoord, worldMapScope };
