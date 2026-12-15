'use strict';

const { openDatabase } = require('./database');
const { isTranscriptLine } = require('../utils/command-history');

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

/**
 * Persistent SQLite memory manager with selective retrieval so only relevant
 * facts, locations, chests, deposits, and tasks enter the LLM prompt context.
 */
class MemoryManager {
  constructor(dbPath, logger) {
    this.db = openDatabase(dbPath);
    this.logger = logger;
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
      name: cleanName,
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
    return this.db
      .prepare('SELECT * FROM locations WHERE name = ?')
      .get(String(name).trim().toLowerCase()) || null;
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
    const row = this.db
      .prepare('SELECT content FROM facts WHERE fact_key = ?')
      .get('active_build_project');
    if (!row || !row.content) return null;
    try {
      const parsed = JSON.parse(row.content);
      if (!parsed || !parsed.origin) return null;
      if (dimension && parsed.dimension && parsed.dimension !== String(dimension)) return null;
      if (Number.isFinite(parsed.remainingBlocks) && parsed.remainingBlocks <= 0) return null;
      return parsed;
    } catch (_err) {
      return null;
    }
  }

  clearActiveBuildSite() {
    this.db.prepare('DELETE FROM facts WHERE fact_key = ?').run('active_build_project');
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
        plan_id: String(planId),
        filename: String(filename),
        schematic_hash: String(schematicHash || ''),
        origin_x: Math.floor(Number(origin.x)),
        origin_y: Math.floor(Number(origin.y)),
        origin_z: Math.floor(Number(origin.z)),
        dimension: String(dimension),
        version: String(version),
        mode: String(mode),
        rotation: Number(rotation) || 0,
        updated_at: nowIso(),
      });
    return this.getSchematicPlan(planId);
  }

  getSchematicPlan(planId) {
    if (!planId) return null;
    const row = this.db.prepare('SELECT * FROM schematic_plans WHERE plan_id = ?').get(String(planId));
    if (!row) return null;
    return {
      planId: row.plan_id,
      filename: row.filename,
      schematicHash: row.schematic_hash,
      origin: { x: row.origin_x, y: row.origin_y, z: row.origin_z },
      dimension: row.dimension,
      version: row.version,
      mode: row.mode,
      rotation: row.rotation,
      updatedAt: row.updated_at,
    };
  }

  deleteSchematicPlan(planId) {
    if (!planId) return;
    this.db.prepare('DELETE FROM schematic_plans WHERE plan_id = ?').run(String(planId));
  }

  recordBuildEditHistory({ dimension = 'overworld', taskId = null, description = '', changes = [] }) {
    if (!Array.isArray(changes) || changes.length === 0) return null;
    const info = this.db
      .prepare(`
        INSERT INTO build_edit_history (dimension, task_id, description, changes_json, created_at)
        VALUES (?, ?, ?, ?, ?)
      `)
      .run(String(dimension), taskId ? String(taskId) : null, String(description || ''), JSON.stringify(changes), nowIso());
    // Keep last 20 batches so history stays bounded
    this.db
      .prepare('DELETE FROM build_edit_history WHERE id NOT IN (SELECT id FROM build_edit_history ORDER BY id DESC LIMIT 20)')
      .run();
    return Number(info.lastInsertRowid);
  }

  getLastBuildEditHistory(dimension = 'overworld') {
    const row = this.db
      .prepare('SELECT * FROM build_edit_history WHERE dimension = ? ORDER BY id DESC LIMIT 1')
      .get(String(dimension));
    if (!row) return null;
    return {
      id: row.id,
      dimension: row.dimension,
      taskId: row.task_id,
      description: row.description,
      changes: JSON.parse(row.changes_json || '[]'),
      createdAt: row.created_at,
    };
  }

  deleteBuildEditHistory(id, dimension = 'overworld') {
    if (!Number.isInteger(Number(id))) return false;
    return this.db.prepare('DELETE FROM build_edit_history WHERE id = ? AND dimension = ?')
      .run(Number(id), String(dimension)).changes > 0;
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
        name: cleanName,
        blueprint_name: String(blueprintName || cleanName),
        template: template ? String(template) : null,
        dimension: String(dimension),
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
      .all(String(dimension));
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
          name: r.name,
          blueprintName: r.blueprint_name,
          template: r.template,
          dimension: r.dimension,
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
      .prepare('SELECT * FROM locations ORDER BY updated_at DESC LIMIT ?')
      .all(limit);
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
      dimension: String(dimension),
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
      .get(String(dimension), Math.floor(x), Math.floor(y), Math.floor(z));
    if (!row) return null;
    return { ...row, contents: JSON.parse(row.contents_json || '[]') };
  }

  listChests(limit = 30) {
    const rows = this.db
      .prepare('SELECT * FROM chests ORDER BY last_inspected_at DESC LIMIT ?')
      .all(limit);
    return rows.map((r) => ({ ...r, contents: JSON.parse(r.contents_json || '[]') }));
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
      dimension: String(dimension),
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
      .run(String(resourceType).toLowerCase(), dimension, Math.floor(x), Math.floor(y), Math.floor(z));
  }

  findDeposits(resourceType, limit = 10) {
    if (resourceType) {
      return this.db
        .prepare('SELECT * FROM resource_deposits WHERE resource_type = ? AND depleted = 0 ORDER BY discovered_at DESC LIMIT ?')
        .all(String(resourceType).toLowerCase(), limit);
    }
    return this.db
      .prepare('SELECT * FROM resource_deposits WHERE depleted = 0 ORDER BY discovered_at DESC LIMIT ?')
      .all(limit);
  }

  // ---------------------------------------------------------------------------
  // Players & Facts / Preferences
  // ---------------------------------------------------------------------------

  upsertPlayer({ username, role, position, notes }) {
    if (!username) return null;
    const existing = this.db.prepare('SELECT * FROM players WHERE username = ?').get(username);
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
      username,
      role: role || (existing && existing.role) || 'player',
      last_seen_at: nowIso(),
      last_x: position ? position.x : null,
      last_y: position ? position.y : null,
      last_z: position ? position.z : null,
      notes: notes !== undefined ? notes : null,
    });
    return this.db.prepare('SELECT * FROM players WHERE username = ?').get(username);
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
      fact_key: cleanKey,
      content: String(content),
      importance: Math.min(10, Math.max(1, Number(importance) || 5)),
      updated_at: nowIso(),
    });
    return this.db.prepare('SELECT * FROM facts WHERE fact_key = ?').get(cleanKey);
  }

  getFact(key) {
    if (!key) return null;
    const row = this.db
      .prepare('SELECT content FROM facts WHERE fact_key = ?')
      .get(String(key).trim().toLowerCase());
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
        name: String(name).trim().toLowerCase(),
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
    if (!this._protectedZonesCache) {
      this._protectedZonesCache = this.db
        .prepare('SELECT name, dimension, min_x, min_y, min_z, max_x, max_y, max_z, reason FROM protected_zones')
        .all();
    }
    if (!this._chestCoordCache) {
      const rows = this.db.prepare('SELECT label, dimension, x, y, z FROM chests').all();
      const map = new Map();
      for (const r of rows) {
        map.set(`${r.dimension}:${r.x},${r.y},${r.z}`, r.label || '');
      }
      this._chestCoordCache = map;
    }
  }

  isProtectedPosition(pos, dimension = 'overworld') {
    if (!pos) return { protected: false };
    const x = Math.floor(pos.x);
    const y = Math.floor(pos.y);
    const z = Math.floor(pos.z);
    const dim = String(dimension);

    this._ensureProtectionCache();

    for (const zone of this._protectedZonesCache) {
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
      progress_json: JSON.stringify(task.progress || {}),
      current_step: task.currentStep || 0,
      error_message: task.errorMessage || null,
      result_summary: task.resultSummary || null,
      created_at: task.createdAt || nowIso(),
      updated_at: nowIso(),
      completed_at: task.completedAt || null,
    });
  }

  _hydrateTask(row) {
    if (!row) return null;
    return {
      id: row.id,
      instruction: row.instruction,
      requestedBy: row.requested_by,
      status: row.status,
      priority: row.priority,
      plan: JSON.parse(row.plan_json || '[]'),
      progress: JSON.parse(row.progress_json || '{}'),
      currentStep: row.current_step,
      errorMessage: row.error_message,
      resultSummary: row.result_summary,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at,
    };
  }

  getActiveOrResumableTasks() {
    const rows = this.db
      .prepare(`
        SELECT * FROM tasks
        WHERE status IN ('running', 'planning', 'pending', 'paused')
        ORDER BY priority DESC, created_at ASC
      `)
      .all();
    return rows.map((r) => this._hydrateTask(r));
  }

  getRecentTasks(limit = 10) {
    const rows = this.db
      .prepare('SELECT * FROM tasks ORDER BY updated_at DESC LIMIT ?')
      .all(Math.max(limit * 3, limit));
    return rows.filter((r) => !isTranscriptLine(r.instruction)).slice(0, limit).map((r) => this._hydrateTask(r));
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
      .all(dim);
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
      .prepare("SELECT topic, fact_key, content, importance, updated_at FROM facts WHERE fact_key NOT IN ('active_build_project', 'provider_cooldowns') ORDER BY importance DESC, updated_at DESC LIMIT 20")
      .all();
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

  getRelevantContext({ query = '', position = null, dimension = 'overworld', stateSnapshot = null } = {}) {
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

    const base = this.getBaseLocation();
    const activeBuildSite = this.getActiveBuildSite(dimension);

    // Top 5 relevant locations
    const allLocations = this.db
      .prepare('SELECT * FROM locations WHERE dimension = ? LIMIT 100')
      .all(dimension);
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
      .all(dimension)
      .map((c) => ({ ...c, contents: JSON.parse(c.contents_json || '[]') }));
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
      .all(dimension);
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
      .prepare("SELECT * FROM facts WHERE fact_key NOT IN ('active_build_project', 'provider_cooldowns') ORDER BY importance DESC, updated_at DESC LIMIT 80")
      .all();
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
      .prepare('SELECT username, role, last_seen_at, last_x, last_y, last_z FROM players ORDER BY last_seen_at DESC LIMIT 6')
      .all();

    // Recent tasks summary (last 3)
    const recentTasks = this.getRecentTasks(3).map((t) => ({
      id: t.id,
      instruction: t.instruction,
      status: t.status,
      resultSummary: t.resultSummary,
      errorMessage: t.errorMessage,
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
      ...(this.experienceBrain?.enabled ? { experienceBrain: this.experienceBrain.getRelevantContext({ query, position, dimension, stateSnapshot }) } : {}),
    };
  }
}

module.exports = {
  MemoryManager,
};
