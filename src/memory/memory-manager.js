'use strict';

const { openDatabase } = require('./database');
const { isTranscriptLine } = require('../utils/command-history');
const { normalizeGameMode } = require('../utils/game-mode');
const fs = require('fs');
const { AsyncLocalStorage } = require('async_hooks');

const RECENT_TASK_CONTEXT_LIMIT = 5;

const CHAT_NOISE_TASK = /^(?:(?:hi|hey|hello|yo|sup|thanks|thank you)[.!]?|(?:status|where are you|what are you doing|who are you|what'?s up)[?.!]?|\/?(?:status|chat|help|usage))$/i;

/** Chat/status chatter is not a prior command and must not become planning context. */
function isChatNoiseTask(task) {
  const text = String(task?.instruction || '').trim();
  return !text || CHAT_NOISE_TASK.test(text);
}

/** Legacy rows have no executionContext; infer only when the wording is unambiguous. */
function instructionImpliesMode(instruction) {
  const text = String(instruction || '').toLowerCase();
  if (!text) return null;
  if (/\b(?:creative|gamemode|setinventoryslot|creative flight|fly to|flying)\b/.test(text)) return 'creative';
  if (/\b(?:mine|mining|collect|gather|chop|craft|smelt|furnace|farm|hunt|eat|food|health|armor|survive|pickaxe)\b/.test(text)) return 'survival';
  return null;
}

function nowIso() {
  return new Date().toISOString();
}

function tokenizeQuery(query) {
  if (!query || typeof query !== 'string') return [];
  return query
    .toLowerCase()
    .replace(/[^a-z0-9_\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

function distance3D(a, b) {
  if (!a || !b) return Infinity;
  const dx = Number(a.x) - Number(b.x);
  const dy = Number(a.y) - Number(b.y);
  const dz = Number(a.z) - Number(b.z);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

const CACHEABLE_CHECKLIST_TOOLS = new Set([
  'collect_blocks',
  'craft_item',
  'smelt_item',
  'equip_item',
  'build_blueprint',
]);

function normalizePromptCacheKey(instruction) {
  const raw = String(instruction || '').trim().toLowerCase();
  if (!raw || raw.length > 160) return null;
  if (/\b(resume|continue|restart|finish|complete|again|repair|fix|patch|scan|remodel|clear_area)\b/i.test(raw)) return null;
  if (/\b\d+\s*,\s*-?\d+/.test(raw)) return null; // Explicit world coordinates should not be cached globally
  const cleaned = raw
    .replace(/\b(please|pls|hey|heya|hi|bro|can you|could you|would you|for me|right here|right now|here|now)\b/gi, ' ')
    .replace(/[^a-z0-9_\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length >= 4 ? cleaned : null;
}

function sanitizeCachedToolArgs(toolName, args) {
  if (!args || typeof args !== 'object') return null;
  if (toolName === 'build_blueprint') {
    if (!args.template || args.template === 'custom') return null;
    const cleaned = { ...args, autoSite: true };
    delete cleaned.originX;
    delete cleaned.originY;
    delete cleaned.originZ;
    return cleaned;
  }
  if (toolName === 'collect_blocks' || toolName === 'craft_item' || toolName === 'smelt_item') {
    return { ...args };
  }
  if (toolName === 'run_checklist' && Array.isArray(args.steps) && args.steps.length > 0 && args.steps.length <= 6) {
    const cleanSteps = [];
    for (const s of args.steps) {
      if (!s || !CACHEABLE_CHECKLIST_TOOLS.has(s.tool)) return null;
      const stepArgs = sanitizeCachedToolArgs(s.tool, s.args || {});
      if (!stepArgs && s.tool !== 'equip_item') return null;
      cleanSteps.push({
        title: s.title,
        tool: s.tool,
        args: stepArgs || { ...(s.args || {}) },
      });
    }
    return { goal: args.goal, steps: cleanSteps };
  }
  return null;
}

/**
 * Persistent SQLite memory manager with selective retrieval so only relevant
 * facts, locations, chests, deposits, and tasks enter the LLM prompt context.
 */
class MemoryManager {
  constructor(dbPath, logger) {
    this._newDatabase = dbPath === ':memory:' || !fs.existsSync(dbPath);
    this.db = openDatabase(dbPath);
    this.logger = logger;
    this._protectedZonesCache = null;
    this._chestCoordCache = null;
    this.worldScope = null;
    this.worldPrefix = '';
    this.worldContext = new AsyncLocalStorage();
  }

  _prefix() { return this.worldContext.getStore()?.prefix ?? this.worldPrefix; }
  _key(value) { return this._prefix() + String(value); }
  _plain(value) { return String(value).startsWith(this._prefix()) ? String(value).slice(this._prefix().length) : value; }
  _row(row) {
    if (!row) return null;
    const decoded = { ...row };
    for (const field of ['name', 'username', 'fact_key', 'dimension']) {
      if (decoded[field] !== undefined) decoded[field] = this._plain(decoded[field]);
    }
    return decoded;
  }
  withWorldScope(scope, run) {
    return this.worldContext.run({ prefix: scope ? `@world:${Buffer.from(scope).toString('base64url')}:` : '' }, run);
  }
  setWorldScope(scope) {
    if (this.worldScope === scope) return;
    const prefix = scope ? `@world:${Buffer.from(scope).toString('base64url')}:` : '';
    if (this._newDatabase && !this.worldScope && prefix) {
      this.db.transaction(() => {
        for (const [table, field] of [['locations', 'name'], ['protected_zones', 'name'], ['players', 'username'], ['facts', 'fact_key'], ['chests', 'dimension'], ['resource_deposits', 'dimension']]) {
          this.db.prepare(`UPDATE ${table} SET ${field}=? || ${field} WHERE substr(${field},1,7)!='@world:'`).run(prefix);
        }
      })();
    }
    this.worldScope = scope;
    this.worldPrefix = prefix;
    this._newDatabase = false;
    this._protectedZonesCache = null;
    this._chestCoordCache = null;
  }

  close() {
    if (this.db && this.db.open) {
      this.db.close();
    }
  }

  // ---------------------------------------------------------------------------
  // Locations & Base
  // ---------------------------------------------------------------------------

  saveLocation({ name, category = 'landmark', dimension = 'overworld', x, y, z, notes = '' }) {
    const cleanName = String(name).trim().toLowerCase();
    const stmt = this.db.prepare(`
      INSERT INTO locations (name, category, dimension, x, y, z, notes, updated_at)
      VALUES (@name, @category, @dimension, @x, @y, @z, @notes, @updated_at)
      ON CONFLICT(name) DO UPDATE SET
        category = excluded.category,
        dimension = excluded.dimension,
        x = excluded.x,
        y = excluded.y,
        z = excluded.z,
        notes = excluded.notes,
        updated_at = excluded.updated_at
    `);

    stmt.run({
      name: this._key(cleanName),
      category: String(category),
      dimension: String(dimension),
      x: Math.round(Number(x) * 100) / 100,
      y: Math.round(Number(y) * 100) / 100,
      z: Math.round(Number(z) * 100) / 100,
      notes: String(notes || ''),
      updated_at: nowIso(),
    });

    return this.getLocation(cleanName);
  }

  getLocation(name) {
    if (!name) return null;
    return this._row(this.db
      .prepare('SELECT * FROM locations WHERE name = ?')
      .get(this._key(String(name).trim().toLowerCase())));
  }

  getBaseLocation() {
    return this.getLocation('base');
  }

  setActiveBuildSite(site) {
    if (!site || !site.origin) {
      this.clearActiveBuildSite();
      return null;
    }
    const payload = {
      tool: site.tool || 'build_blueprint',
      template: site.template || null,
      filename: site.filename || null,
      blueprintName: site.blueprintName || site.template || site.filename || 'structure',
      planId: site.planId || null,
      mode: site.mode || null,
      version: site.version || null,
      schematicHash: site.schematicHash || null,
      dimension: String(site.dimension || 'overworld'),
      origin: {
        x: Math.floor(Number(site.origin.x)),
        y: Math.floor(Number(site.origin.y)),
        z: Math.floor(Number(site.origin.z)),
      },
      remainingBlocks: Number.isFinite(site.remainingBlocks) ? site.remainingBlocks : null,
      committed: Boolean(site.committed),
      taskId: site.taskId || null,
      projectId: site.projectId || null,
      instruction: site.instruction || null,
      updatedAt: site.updatedAt || nowIso(),
    };
    this.rememberFact({
      key: 'active_build_project',
      topic: 'building',
      content: JSON.stringify(payload),
      importance: 10,
    });
    return payload;
  }

  getActiveBuildSite(dimension = 'overworld') {
    const content = this.getFact('active_build_project');
    if (!content) return null;
    try {
      const parsed = JSON.parse(content);
      if (!parsed || !parsed.origin) return null;
      if (dimension && parsed.dimension && parsed.dimension !== String(dimension)) return null;
      if (Number.isFinite(parsed.remainingBlocks) && parsed.remainingBlocks <= 0) return null;
      return parsed;
    } catch (_err) {
      return null;
    }
  }

  clearActiveBuildSite() {
    this.db.prepare('DELETE FROM facts WHERE fact_key = ?').run(this._key('active_build_project'));
  }

  saveSchematicPlan({
    planId,
    filename,
    schematicHash,
    origin,
    dimension = 'overworld',
    version = '1.21.11',
    mode = 'strict',
    rotation = 0,
  }) {
    if (!planId || !filename || !origin) return null;
    this.db
      .prepare(`
        INSERT INTO schematic_plans (
          plan_id, filename, schematic_hash, origin_x, origin_y, origin_z,
          dimension, version, mode, rotation, updated_at
        ) VALUES (
          @plan_id, @filename, @schematic_hash, @origin_x, @origin_y, @origin_z,
          @dimension, @version, @mode, @rotation, @updated_at
        )
        ON CONFLICT(plan_id) DO UPDATE SET
          filename = excluded.filename,
          schematic_hash = excluded.schematic_hash,
          origin_x = excluded.origin_x,
          origin_y = excluded.origin_y,
          origin_z = excluded.origin_z,
          dimension = excluded.dimension,
          version = excluded.version,
          mode = excluded.mode,
          rotation = excluded.rotation,
          updated_at = excluded.updated_at
      `)
      .run({
        plan_id: this._key(planId),
        filename: String(filename),
        schematic_hash: String(schematicHash || ''),
        origin_x: Math.floor(Number(origin.x)),
        origin_y: Math.floor(Number(origin.y)),
        origin_z: Math.floor(Number(origin.z)),
        dimension: this._key(dimension),
        version: String(version),
        mode: String(mode),
        rotation: Number(rotation) || 0,
        updated_at: nowIso(),
      });
    return this.getSchematicPlan(planId);
  }

  getSchematicPlan(planId) {
    if (!planId) return null;
    const row = this.db.prepare('SELECT * FROM schematic_plans WHERE plan_id = ?').get(this._key(planId));
    if (!row) return null;
    return {
      planId: String(planId),
      filename: row.filename,
      schematicHash: row.schematic_hash,
      origin: { x: row.origin_x, y: row.origin_y, z: row.origin_z },
      dimension: this._row(row).dimension,
      version: row.version,
      mode: row.mode,
      rotation: row.rotation,
      updatedAt: row.updated_at,
    };
  }

  deleteSchematicPlan(planId) {
    if (!planId) return;
    this.db.prepare('DELETE FROM schematic_plans WHERE plan_id = ?').run(this._key(planId));
  }

  recordBuildEditHistory({ dimension = 'overworld', taskId = null, description = '', changes = [] }) {
    if (!Array.isArray(changes) || changes.length === 0) return null;
    const info = this.db
      .prepare(`
        INSERT INTO build_edit_history (dimension, task_id, description, changes_json, created_at)
        VALUES (?, ?, ?, ?, ?)
      `)
      .run(this._key(dimension), taskId ? String(taskId) : null, String(description || ''), JSON.stringify(changes), nowIso());
    // Keep last 20 batches so history stays bounded
    this.db
      .prepare('DELETE FROM build_edit_history WHERE dimension = ? AND id NOT IN (SELECT id FROM build_edit_history WHERE dimension = ? ORDER BY id DESC LIMIT 20)')
      .run(this._key(dimension), this._key(dimension));
    return Number(info.lastInsertRowid);
  }

  getLastBuildEditHistory(dimension = 'overworld') {
    const row = this.db
      .prepare('SELECT * FROM build_edit_history WHERE dimension = ? ORDER BY id DESC LIMIT 1')
      .get(this._key(dimension));
    if (!row) return null;
    return {
      id: row.id,
      dimension: this._row(row).dimension,
      taskId: row.task_id,
      description: row.description,
      changes: JSON.parse(row.changes_json || '[]'),
      createdAt: row.created_at,
    };
  }

  deleteBuildEditHistory(id, dimension = 'overworld') {
    if (!Number.isInteger(Number(id))) return false;
    return this.db.prepare('DELETE FROM build_edit_history WHERE id = ? AND dimension = ?')
      .run(Number(id), this._key(dimension)).changes > 0;
  }

  popLastBuildEditHistory(dimension = 'overworld') {
    const batch = this.getLastBuildEditHistory(dimension);
    if (batch) this.deleteBuildEditHistory(batch.id, dimension);
    return batch;
  }

  saveConstructedStructure({
    name,
    blueprintName,
    template = null,
    dimension = 'overworld',
    origin,
    dimensions = { width: 1, height: 1, length: 1 },
    blocks = [],
  }) {
    if (!name || !origin || !Array.isArray(blocks) || blocks.length === 0) return null;
    const cleanName = String(name).trim().toLowerCase();
    this.db
      .prepare(`
        INSERT INTO constructed_structures (
          name, blueprint_name, template, dimension, origin_x, origin_y, origin_z,
          width, height, length, blocks_json, updated_at
        ) VALUES (
          @name, @blueprint_name, @template, @dimension, @origin_x, @origin_y, @origin_z,
          @width, @height, @length, @blocks_json, @updated_at
        )
        ON CONFLICT(name) DO UPDATE SET
          blueprint_name = excluded.blueprint_name,
          template = excluded.template,
          dimension = excluded.dimension,
          origin_x = excluded.origin_x,
          origin_y = excluded.origin_y,
          origin_z = excluded.origin_z,
          width = excluded.width,
          height = excluded.height,
          length = excluded.length,
          blocks_json = excluded.blocks_json,
          updated_at = excluded.updated_at
      `)
      .run({
        name: this._key(cleanName),
        blueprint_name: String(blueprintName || cleanName),
        template: template ? String(template) : null,
        dimension: this._key(dimension),
        origin_x: Math.floor(origin.x),
        origin_y: Math.floor(origin.y),
        origin_z: Math.floor(origin.z),
        width: Math.max(1, Number(dimensions.width) || 1),
        height: Math.max(1, Number(dimensions.height) || 1),
        length: Math.max(1, Number(dimensions.length) || 1),
        blocks_json: JSON.stringify(blocks),
        updated_at: nowIso(),
      });
    return cleanName;
  }

  findConstructedStructureNear({ dimension = 'overworld', min, max }) {
    if (!min || !max) return null;
    const rows = this.db
      .prepare('SELECT * FROM constructed_structures WHERE dimension = ? ORDER BY updated_at DESC LIMIT 30')
      .all(this._key(dimension));
    for (const r of rows) {
      const sMaxX = r.origin_x + r.width - 1;
      const sMaxY = r.origin_y + r.height - 1;
      const sMaxZ = r.origin_z + r.length - 1;
      const overlaps =
        r.origin_x <= max.x && sMaxX >= min.x &&
        r.origin_y <= max.y && sMaxY >= min.y &&
        r.origin_z <= max.z && sMaxZ >= min.z;
      if (overlaps) {
        return {
          name: this._row(r).name,
          blueprintName: r.blueprint_name,
          template: r.template,
          dimension: this._row(r).dimension,
          origin: { x: r.origin_x, y: r.origin_y, z: r.origin_z },
          dimensions: { width: r.width, height: r.height, length: r.length },
          blocks: JSON.parse(r.blocks_json || '[]'),
          updatedAt: r.updated_at,
        };
      }
    }
    return null;
  }

  listLocations(limit = 50) {
    return this.db
      .prepare('SELECT * FROM locations WHERE substr(name,1,?)=? ORDER BY updated_at DESC LIMIT ?')
      .all(this._prefix().length, this._prefix(), limit)
      .map((row) => this._row(row));
  }

  // ---------------------------------------------------------------------------
  // Storage Chests
  // ---------------------------------------------------------------------------

  saveChest({ label = '', dimension = 'overworld', x, y, z, contents = [] }) {
    const ix = Math.floor(Number(x));
    const iy = Math.floor(Number(y));
    const iz = Math.floor(Number(z));
    const stmt = this.db.prepare(`
      INSERT INTO chests (label, dimension, x, y, z, contents_json, last_inspected_at)
      VALUES (@label, @dimension, @x, @y, @z, @contents_json, @last_inspected_at)
      ON CONFLICT(dimension, x, y, z) DO UPDATE SET
        label = CASE WHEN excluded.label != '' THEN excluded.label ELSE chests.label END,
        contents_json = excluded.contents_json,
        last_inspected_at = excluded.last_inspected_at
    `);

    stmt.run({
      label: String(label || ''),
      dimension: this._key(String(dimension)),
      x: ix,
      y: iy,
      z: iz,
      contents_json: JSON.stringify(contents || []),
      last_inspected_at: nowIso(),
    });

    this._chestCoordCache = null;
    return this.getChestAt(ix, iy, iz, dimension);
  }

  getChestAt(x, y, z, dimension = 'overworld') {
    const row = this.db
      .prepare('SELECT * FROM chests WHERE dimension = ? AND x = ? AND y = ? AND z = ?')
      .get(this._key(String(dimension)), Math.floor(x), Math.floor(y), Math.floor(z));
    if (!row) return null;
    return { ...this._row(row), contents: JSON.parse(row.contents_json || '[]') };
  }

  listChests(limit = 30) {
    const rows = this.db
      .prepare('SELECT * FROM chests WHERE substr(dimension,1,?)=? ORDER BY last_inspected_at DESC LIMIT ?')
      .all(this._prefix().length, this._prefix(), limit);
    return rows.map((r) => ({ ...this._row(r), contents: JSON.parse(r.contents_json || '[]') }));
  }

  // ---------------------------------------------------------------------------
  // Resource Deposits
  // ---------------------------------------------------------------------------

  recordResourceDeposit({ resourceType, dimension = 'overworld', x, y, z, estimatedCount = 1 }) {
    const stmt = this.db.prepare(`
      INSERT INTO resource_deposits (resource_type, dimension, x, y, z, estimated_count, depleted, discovered_at)
      VALUES (@resource_type, @dimension, @x, @y, @z, @estimated_count, 0, @discovered_at)
      ON CONFLICT(resource_type, dimension, x, y, z) DO UPDATE SET
        estimated_count = excluded.estimated_count,
        depleted = 0,
        discovered_at = excluded.discovered_at
    `);

    stmt.run({
      resource_type: String(resourceType).trim().toLowerCase(),
      dimension: this._key(String(dimension)),
      x: Math.floor(x),
      y: Math.floor(y),
      z: Math.floor(z),
      estimated_count: Number(estimatedCount) || 1,
      discovered_at: nowIso(),
    });
  }

  markDepositDepleted(resourceType, x, y, z, dimension = 'overworld') {
    this.db
      .prepare(`
        UPDATE resource_deposits
        SET depleted = 1
        WHERE resource_type = ? AND dimension = ? AND x = ? AND y = ? AND z = ?
      `)
      .run(String(resourceType).toLowerCase(), this._key(dimension), Math.floor(x), Math.floor(y), Math.floor(z));
  }

  findDeposits(resourceType, limit = 10) {
    if (resourceType) {
      return this.db
        .prepare('SELECT * FROM resource_deposits WHERE resource_type = ? AND depleted = 0 AND substr(dimension,1,?)=? ORDER BY discovered_at DESC LIMIT ?')
        .all(String(resourceType).toLowerCase(), this._prefix().length, this._prefix(), limit)
        .map((row) => this._row(row));
    }
    return this.db
      .prepare('SELECT * FROM resource_deposits WHERE depleted = 0 AND substr(dimension,1,?)=? ORDER BY discovered_at DESC LIMIT ?')
      .all(this._prefix().length, this._prefix(), limit)
      .map((row) => this._row(row));
  }

  // ---------------------------------------------------------------------------
  // Players & Facts / Preferences
  // ---------------------------------------------------------------------------

  upsertPlayer({ username, role, position, notes }) {
    if (!username) return null;
    const key = this._key(username);
    const existing = this.db.prepare('SELECT * FROM players WHERE username = ?').get(key);
    const stmt = this.db.prepare(`
      INSERT INTO players (username, role, last_seen_at, last_x, last_y, last_z, notes)
      VALUES (@username, @role, @last_seen_at, @last_x, @last_y, @last_z, @notes)
      ON CONFLICT(username) DO UPDATE SET
        role = COALESCE(@role, players.role),
        last_seen_at = @last_seen_at,
        last_x = COALESCE(@last_x, players.last_x),
        last_y = COALESCE(@last_y, players.last_y),
        last_z = COALESCE(@last_z, players.last_z),
        notes = COALESCE(@notes, players.notes)
    `);
    stmt.run({
      username: key,
      role: role || (existing && existing.role) || 'player',
      last_seen_at: nowIso(),
      last_x: position ? position.x : null,
      last_y: position ? position.y : null,
      last_z: position ? position.z : null,
      notes: notes !== undefined ? notes : null,
    });
    return this._row(this.db.prepare('SELECT * FROM players WHERE username = ?').get(key));
  }

  rememberFact({ key, content, topic = 'general', importance = 5 }) {
    const cleanKey = String(key).trim().toLowerCase();
    const stmt = this.db.prepare(`
      INSERT INTO facts (topic, fact_key, content, importance, updated_at)
      VALUES (@topic, @fact_key, @content, @importance, @updated_at)
      ON CONFLICT(fact_key) DO UPDATE SET
        topic = excluded.topic,
        content = excluded.content,
        importance = excluded.importance,
        updated_at = excluded.updated_at
    `);
    stmt.run({
      topic: String(topic),
      fact_key: this._key(cleanKey),
      content: String(content),
      importance: Math.min(10, Math.max(1, Number(importance) || 5)),
      updated_at: nowIso(),
    });
    return this._row(this.db.prepare('SELECT * FROM facts WHERE fact_key = ?').get(this._key(cleanKey)));
  }

  getFact(key) {
    if (!key) return null;
    const row = this.db
      .prepare('SELECT content FROM facts WHERE fact_key = ?')
      .get(this._key(String(key).trim().toLowerCase()));
    return row ? row.content : null;
  }

  // ---------------------------------------------------------------------------
  // Protected Zones (Player-Built Structures)
  // ---------------------------------------------------------------------------

  addProtectedZone({ name, dimension = 'overworld', min, max, reason = 'player-built structure' }) {
    const minX = Math.min(Math.floor(min.x), Math.floor(max.x));
    const minY = Math.min(Math.floor(min.y), Math.floor(max.y));
    const minZ = Math.min(Math.floor(min.z), Math.floor(max.z));
    const maxX = Math.max(Math.floor(min.x), Math.floor(max.x));
    const maxY = Math.max(Math.floor(min.y), Math.floor(max.y));
    const maxZ = Math.max(Math.floor(min.z), Math.floor(max.z));

    this.db
      .prepare(`
        INSERT INTO protected_zones (name, dimension, min_x, min_y, min_z, max_x, max_y, max_z, reason, created_at)
        VALUES (@name, @dimension, @min_x, @min_y, @min_z, @max_x, @max_y, @max_z, @reason, @created_at)
        ON CONFLICT(name) DO UPDATE SET
          dimension = excluded.dimension,
          min_x = excluded.min_x,
          min_y = excluded.min_y,
          min_z = excluded.min_z,
          max_x = excluded.max_x,
          max_y = excluded.max_y,
          max_z = excluded.max_z,
          reason = excluded.reason
      `)
      .run({
        name: this._key(String(name).trim().toLowerCase()),
        dimension,
        min_x: minX,
        min_y: minY,
        min_z: minZ,
        max_x: maxX,
        max_y: maxY,
        max_z: maxZ,
        reason,
        created_at: nowIso(),
      });
    this._protectedZonesCache = null;
  }

  _ensureProtectionCache() {
    if (this._protectionPrefix !== this._prefix()) {
      this._protectedZonesCache = null;
      this._chestCoordCache = null;
      this._protectionPrefix = this._prefix();
    }
    if (!this._protectedZonesCache) {
      this._protectedZonesCache = this.db
        .prepare('SELECT name, dimension, min_x, min_y, min_z, max_x, max_y, max_z, reason FROM protected_zones WHERE substr(name,1,?)=?')
        .all(this._prefix().length, this._prefix())
        .map((row) => this._row(row));
    }
    if (!this._chestCoordCache) {
      const rows = this.db
        .prepare('SELECT label, dimension, x, y, z FROM chests WHERE substr(dimension,1,?)=?')
        .all(this._prefix().length, this._prefix())
        .map((row) => this._row(row));
      const map = new Map();
      for (const r of rows) {
        map.set(`${r.dimension}:${r.x},${r.y},${r.z}`, r.label || '');
      }
      this._chestCoordCache = map;
    }
  }

  isProtectedPosition(pos, dimension = 'overworld', { ignoredZoneNames = [] } = {}) {
    if (!pos) return { protected: false };
    const x = Math.floor(pos.x);
    const y = Math.floor(pos.y);
    const z = Math.floor(pos.z);
    const dim = String(dimension);

    this._ensureProtectionCache();

    for (const zone of this._protectedZonesCache) {
      if (ignoredZoneNames.includes(zone.name)) continue;
      if (
        zone.dimension === dim &&
        x >= zone.min_x &&
        x <= zone.max_x &&
        y >= zone.min_y &&
        y <= zone.max_y &&
        z >= zone.min_z &&
        z <= zone.max_z
      ) {
        return { protected: true, reason: `${zone.name}: ${zone.reason}` };
      }
    }

    const chestKey = `${dim}:${x},${y},${z}`;
    if (this._chestCoordCache.has(chestKey)) {
      const label = this._chestCoordCache.get(chestKey);
      return { protected: true, reason: `registered chest${label ? ` (${label})` : ''}` };
    }

    return { protected: false };
  }

  // ---------------------------------------------------------------------------
  // Persistent Task Queue & History
  // ---------------------------------------------------------------------------

  saveTask(task) {
    const stmt = this.db.prepare(`
      INSERT INTO tasks (
        id, instruction, requested_by, status, priority,
        plan_json, progress_json, current_step, error_message,
        result_summary, created_at, updated_at, completed_at
      )
      VALUES (
        @id, @instruction, @requested_by, @status, @priority,
        @plan_json, @progress_json, @current_step, @error_message,
        @result_summary, @created_at, @updated_at, @completed_at
      )
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        priority = excluded.priority,
        plan_json = excluded.plan_json,
        progress_json = excluded.progress_json,
        current_step = excluded.current_step,
        error_message = excluded.error_message,
        result_summary = excluded.result_summary,
        updated_at = excluded.updated_at,
        completed_at = excluded.completed_at
    `);

    stmt.run({
      id: task.id,
      instruction: task.instruction,
      requested_by: task.requestedBy || 'system',
      status: task.status,
      priority: task.priority ?? 5,
      plan_json: JSON.stringify(task.plan || []),
      progress_json: JSON.stringify({
        ...(task.progress || {}),
        _errorCode: task.errorCode || null,
        ...(!task.progress?.scope && !task.progress?.executionContext?.scope && this.worldScope ? { _savedScope: this.worldScope } : {}),
      }),
      current_step: task.currentStep || 0,
      error_message: task.errorMessage || null,
      result_summary: task.resultSummary || null,
      created_at: task.createdAt || nowIso(),
      updated_at: nowIso(),
      completed_at: task.completedAt || null,
    });
    if (task.progress?.projectId) {
      this.db
        .prepare('UPDATE build_projects SET status=?,updated_at=? WHERE id=? AND task_id=?')
        .run(task.status === 'completed' ? 'completed' : 'unfinished', nowIso(), task.progress.projectId, task.id);
    }
  }

  _hydrateTask(row) {
    if (!row) return null;
    const parsedProgress = JSON.parse(row.progress_json || '{}');
    return {
      id: row.id,
      instruction: row.instruction,
      requestedBy: row.requested_by,
      status: row.status,
      priority: row.priority,
      plan: JSON.parse(row.plan_json || '[]'),
      progress: parsedProgress,
      errorCode: parsedProgress._errorCode || null,
      currentStep: row.current_step,
      errorMessage: row.error_message,
      resultSummary: row.result_summary,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at,
    };
  }

  _taskInScope(task) {
    if (!task) return false;
    const scope = task.progress?.executionContext?.scope || task.progress?.scope || task.progress?._savedScope || '';
    return !this._prefix() || this._prefix() === `@world:${Buffer.from(scope).toString('base64url')}:`;
  }

  getActiveOrResumableTasks() {
    const rows = this.db
      .prepare(`
        SELECT * FROM tasks
        WHERE status IN ('running', 'planning', 'pending', 'paused')
        ORDER BY priority DESC, created_at ASC
      `)
      .all();
    return rows.map((r) => this._hydrateTask(r)).filter((task) => this._taskInScope(task));
  }

  getRecentTasks(limit = 10) {
    const rows = this.db
      .prepare('SELECT id, instruction FROM tasks ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(Math.max(100, Math.min(2000, limit * 30)));
    return rows
      .filter((r) => !isTranscriptLine(r.instruction))
      .map((r) => this.getTask(r.id))
      .filter((task) => this._taskInScope(task))
      .slice(0, limit);
  }

  getTask(id) {
    return this._hydrateTask(this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id));
  }

  getLegacyBuildTasks(limit = 20) {
    return this.db
      .prepare(`SELECT * FROM tasks WHERE json_array_length(json_extract(progress_json,'$.latestBlueprintTargets')) > 0 ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(limit)
      .map((row) => this._hydrateTask(row));
  }

  _cacheScope() {
    return this._prefix() || 'global';
  }

  saveCachedPromptPlan({ instruction, gameMode = 'survival', dimension = 'overworld', toolName, args }) {
    const promptKey = normalizePromptCacheKey(instruction);
    const cleanArgs = sanitizeCachedToolArgs(toolName, args);
    if (!promptKey || !cleanArgs) return null;
    const serialized = JSON.stringify(cleanArgs);
    if (serialized.length > 8000) return null;
    const now = nowIso();
    const mode = String(gameMode || 'survival').toLowerCase();
    const dim = String(dimension || 'overworld').toLowerCase();
    this.db.prepare(`
      INSERT INTO prompt_plan_cache (scope, prompt_key, instruction, game_mode, dimension, tool_name, args_json, hits, last_used_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT(scope, prompt_key, game_mode, dimension) DO UPDATE SET
        instruction = excluded.instruction,
        tool_name = excluded.tool_name,
        args_json = excluded.args_json,
        last_used_at = excluded.last_used_at
    `).run(this._cacheScope(), promptKey, String(instruction).slice(0, 240), mode, dim, toolName, serialized, now, now);
    return { promptKey, toolName, args: cleanArgs };
  }

  getCachedPromptPlan({ instruction, gameMode = 'survival', dimension = 'overworld' }) {
    const promptKey = normalizePromptCacheKey(instruction);
    if (!promptKey) return null;
    const mode = String(gameMode || 'survival').toLowerCase();
    const dim = String(dimension || 'overworld').toLowerCase();
    const row = this.db.prepare(`
      SELECT id, tool_name, args_json, hits
      FROM prompt_plan_cache
      WHERE scope = ? AND prompt_key = ? AND game_mode = ? AND dimension = ?
    `).get(this._cacheScope(), promptKey, mode, dim);
    if (!row) return null;
    this.db.prepare('UPDATE prompt_plan_cache SET hits = hits + 1, last_used_at = ? WHERE id = ?').run(nowIso(), row.id);
    try {
      const args = sanitizeCachedToolArgs(row.tool_name, JSON.parse(row.args_json));
      if (!args) return null;
      const { requestedTemplates } = require('./project-state');
      const requested = requestedTemplates(instruction);
      const builds = row.tool_name === 'build_blueprint' ? [args] : (args.steps || []).filter(step => step.tool === 'build_blueprint').map(step => step.args);
      if (requested.length && builds.some(build => !requested.includes(build.template))) return null;
      return { toolName: row.tool_name, args, hits: (row.hits || 0) + 1 };
    } catch (_err) {
      return null;
    }
  }

  invalidateCachedPromptPlan({ instruction, gameMode = 'survival', dimension = 'overworld' }) {
    const promptKey = normalizePromptCacheKey(instruction);
    if (!promptKey) return;
    const mode = String(gameMode || 'survival').toLowerCase();
    const dim = String(dimension || 'overworld').toLowerCase();
    this.db.prepare('DELETE FROM prompt_plan_cache WHERE scope = ? AND prompt_key = ? AND game_mode = ? AND dimension = ?')
      .run(this._cacheScope(), promptKey, mode, dim);
  }

  // ---------------------------------------------------------------------------
  // OpenRouter Token Usage Accounting
  // ---------------------------------------------------------------------------

  recordApiUsage({ model, promptTokens = 0, completionTokens = 0, totalTokens = 0 }) {
    this.db
      .prepare(`
        INSERT INTO usage_stats (model, prompt_tokens, completion_tokens, total_tokens, requests, recorded_at)
        VALUES (?, ?, ?, ?, 1, ?)
      `)
      .run(
        String(model || 'unknown'),
        Number(promptTokens) || 0,
        Number(completionTokens) || 0,
        Number(totalTokens) || (Number(promptTokens) + Number(completionTokens)) || 0,
        nowIso()
      );
  }

  getUsageSummary() {
    const totals = this.db
      .prepare(`
        SELECT
          COALESCE(SUM(requests), 0) AS totalRequests,
          COALESCE(SUM(prompt_tokens), 0) AS totalPromptTokens,
          COALESCE(SUM(completion_tokens), 0) AS totalCompletionTokens,
          COALESCE(SUM(total_tokens), 0) AS totalTokens
        FROM usage_stats
      `)
      .get();

    const byModel = this.db
      .prepare(`
        SELECT
          model,
          SUM(requests) AS requests,
          SUM(total_tokens) AS totalTokens
        FROM usage_stats
        GROUP BY model
        ORDER BY totalTokens DESC
      `)
      .all();

    return { ...totals, byModel };
  }

  // ---------------------------------------------------------------------------
  // Selective Context Retrieval (Prevents sending entire DB to LLM)
  // ---------------------------------------------------------------------------

  getTypedMemorySnapshot(dimension = 'overworld') {
    const dim = String(dimension);
    const activeBuild = this.getActiveBuildSite(dim);
    const locations = this.listLocations(20);
    const chests = this.listChests(15);
    const structures = this.db
      .prepare('SELECT name, blueprint_name, template, origin_x, origin_y, origin_z, width, height, length, updated_at FROM constructed_structures WHERE dimension = ? ORDER BY updated_at DESC LIMIT 10')
      .all(this._key(dim)).map(row => this._row(row));
    const episodic = this.getRecentTasks(8).map((t) => ({
      id: t.id,
      instruction: t.instruction,
      status: t.status,
      errorMessage: t.errorMessage,
      updatedAt: t.updatedAt,
    }));
    const skills = this.experienceBrain?.voyager?.listSkills?.(20) || [];
    const thoughtProcesses = this.experienceBrain?.listLocalThoughtProcesses?.(15) || [];
    const facts = this.db
      .prepare('SELECT topic, fact_key, content, importance, updated_at FROM facts WHERE substr(fact_key,1,?)=? ORDER BY importance DESC, updated_at DESC LIMIT 30')
      .all(this._prefix().length, this._prefix())
      .map((row) => this._row(row))
      .filter((row) => !['active_build_project', 'provider_cooldowns'].includes(row.fact_key))
      .slice(0, 20);
    return {
      working: { activeBuild },
      spatial: { locations, chests, structures },
      episodic,
      procedural: skills.map((s) => ({
        name: s.skill_name,
        version: s.version,
        successCount: s.success_count,
        failCount: s.fail_count,
        criticScore: s.critic_score,
      })),
      thoughtProcesses: thoughtProcesses.map((t) => ({
        thoughtKey: t.thoughtKey,
        instruction: t.instruction,
        goalKind: t.goalKind,
        thoughtSummary: t.thoughtSummary,
        stepCount: t.steps?.length || 0,
        successCount: t.successCount,
        failCount: t.failCount,
      })),
      preferences: facts.filter((f) => f.topic === 'preference'),
      facts: facts.filter((f) => f.topic !== 'preference'),
    };
  }

  getRelevantContext({ query = '', position = null, dimension = 'overworld', stateSnapshot = null, task = null } = {}) {
    const tokens = tokenizeQuery(query);

    const scoreTextMatch = (text) => {
      if (!text || tokens.length === 0) return 0;
      const lower = String(text).toLowerCase();
      let score = 0;
      for (const t of tokens) {
        if (lower.includes(t)) score += 3;
      }
      return score;
    };

    const savedBase = this.getBaseLocation();
    const base = savedBase?.dimension === dimension ? savedBase : null;
    const { shouldResumePersistedBuild } = require('../planning/build-site-anchor');
    const { resumeRequest } = require('./build-projects');
    const { intentScore, requestedTemplates } = require('./project-state');
    const contextTask = task || { instruction: query };
    const savedSite = task?.progress?.activeBuildSite || this.getActiveBuildSite(dimension);
    const activeBuildSite = shouldResumePersistedBuild(contextTask, savedSite) ? savedSite : null;

    // Top 5 relevant locations
    const allLocations = this.db
      .prepare('SELECT * FROM locations WHERE dimension = ? AND substr(name,1,?)=? LIMIT 100')
      .all(dimension, this._prefix().length, this._prefix())
      .map((row) => this._row(row));
    const locations = allLocations
      .map((loc) => {
        const dist = position ? distance3D(position, loc) : 100;
        const distScore = Number.isFinite(dist) ? Math.max(0, 5 - dist / 60) : 0;
        const textScore = scoreTextMatch(`${loc.name} ${loc.category} ${loc.notes}`);
        const baseBonus = loc.name === 'base' ? 10 : 0;
        return { ...loc, _score: baseBonus + textScore + distScore };
      })
      .sort((a, b) => b._score - a._score)
      .slice(0, 5)
      .map(({ _score, ...rest }) => rest);

    // Top 4 relevant chests
    const allChests = this.db
      .prepare('SELECT * FROM chests WHERE dimension = ? LIMIT 60')
      .all(this._key(dimension))
      .map((c) => ({ ...this._row(c), contents: JSON.parse(c.contents_json || '[]') }));
    const chests = allChests
      .map((c) => {
        const contentsText = c.contents.map((i) => `${i.name} ${i.count}`).join(' ');
        const dist = position ? distance3D(position, c) : 50;
        const distScore = Number.isFinite(dist) ? Math.max(0, 4 - dist / 40) : 0;
        return {
          id: c.id,
          label: c.label,
          x: c.x,
          y: c.y,
          z: c.z,
          contents: c.contents.slice(0, 12),
          _score: scoreTextMatch(`${c.label} ${contentsText}`) + distScore,
        };
      })
      .sort((a, b) => b._score - a._score)
      .slice(0, 4)
      .map(({ _score, ...rest }) => rest);

    // Top 5 relevant resource deposits
    const allDeposits = this.db
      .prepare('SELECT * FROM resource_deposits WHERE dimension = ? AND depleted = 0 LIMIT 80')
      .all(this._key(dimension))
      .map((row) => this._row(row));
    const deposits = allDeposits
      .map((d) => {
        const dist = position ? distance3D(position, d) : 80;
        const distScore = Number.isFinite(dist) ? Math.max(0, 4 - dist / 50) : 0;
        return { ...d, _score: scoreTextMatch(d.resource_type) + distScore };
      })
      .sort((a, b) => b._score - a._score)
      .slice(0, 5)
      .map(({ _score, ...rest }) => rest);

    // Top 6 relevant facts/preferences
    const allFacts = this.db
      .prepare('SELECT * FROM facts WHERE substr(fact_key,1,?)=? ORDER BY importance DESC, updated_at DESC LIMIT 80')
      .all(this._prefix().length, this._prefix())
      .map((row) => this._row(row))
      .filter((row) => row.topic !== 'survival runtime' && !['active_build_project', 'provider_cooldowns'].includes(row.fact_key));
    const facts = allFacts
      .map((f) => ({
        topic: f.topic,
        key: f.fact_key,
        content: f.content,
        importance: f.importance,
        _score: f.importance + scoreTextMatch(`${f.topic} ${f.fact_key} ${f.content}`) * 2,
      }))
      .sort((a, b) => b._score - a._score)
      .slice(0, 6)
      .map(({ _score, ...rest }) => rest);

    // Known recent players
    const players = this.db
      .prepare('SELECT username, role, last_seen_at, last_x, last_y, last_z FROM players WHERE substr(username,1,?)=? ORDER BY last_seen_at DESC LIMIT 6')
      .all(this._prefix().length, this._prefix())
      .map((row) => this._row(row));

    const mode = stateSnapshot?.gameMode !== undefined && stateSnapshot?.gameMode !== null
      ? normalizeGameMode(stateSnapshot.gameMode)
      : null;
    const recentTasks = this.getRecentTasks(24)
      .filter((t) => !isChatNoiseTask(t))
      .filter((t) => {
        if (!stateSnapshot) return true;
        const context = t.progress?.executionContext;
        if (context) {
          return context.dimension === dimension && (!mode || normalizeGameMode(context.gameMode) === mode);
        }
        // Old rows have no recorded context. Keep them only when their wording is
        // mode-neutral or matches the current mode.
        const implied = instructionImpliesMode(t.instruction);
        return !implied || !mode || implied === mode;
      })
      .slice(0, RECENT_TASK_CONTEXT_LIMIT)
      .map((t) => ({
        id: t.id,
        instruction: String(t.instruction || '').slice(0, 180),
        command: String(t.progress?.command || t.progress?.resumeRequest || t.instruction || '').slice(0, 180),
        status: t.status,
        resultSummary: t.resultSummary?.slice?.(0, 160) || t.resultSummary || null,
        errorMessage: t.errorMessage?.slice?.(0, 160) || t.errorMessage || null,
        lastTool: t.progress?.lastTool || null,
        projectId: t.progress?.projectId || null,
        gameMode: t.progress?.executionContext?.gameMode || null,
        dimension: t.progress?.executionContext?.dimension || null,
        site: t.progress?.selectedBuildSite ? Object.fromEntries(['originX', 'originY', 'originZ', 'width', 'length', 'height'].map((k) => [k, t.progress.selectedBuildSite[k]])) : null,
      }));

    return {
      baseLocation: base ? { x: base.x, y: base.y, z: base.z, dimension: base.dimension } : null,
      ...(activeBuildSite ? { activeBuildSite } : {}),
      locations,
      chests,
      deposits,
      facts,
      players,
      recentTasks,
      projects: this.projects ? this.projects.recent(20).filter(project => {
        if (project.dimension !== dimension || project.status === 'abandoned') return false;
        if (task?.progress?.projectId) return project.id === task.progress.projectId;
        if (!resumeRequest(query)) return false;
        const requested = requestedTemplates(query), saved = requestedTemplates(project.instruction);
        return Number.isFinite(intentScore(project, query)) && (!requested.length || requested.some(kind => saved.includes(kind)));
      }).slice(0, 5).map(project => this.projects.summary(project)) : [],
      ...(this.experienceBrain?.enabled ? { experienceBrain: this.experienceBrain.getRelevantContext({ query, position, dimension, stateSnapshot }) } : {}),
    };
  }
}

module.exports = {
  MemoryManager,
};
