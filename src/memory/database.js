'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

/**
 * Initialize SQLite database connection, PRAGMAs, and schema migrations.
 */
function openDatabase(dbPath) {
  const resolved = dbPath === ':memory:' ? ':memory:' : path.resolve(dbPath);
  if (resolved !== ':memory:') {
    const dir = path.dirname(resolved);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  const db = new Database(resolved);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('synchronous = NORMAL');

  initializeSchema(db);
  return db;
}

function initializeSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS locations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      category TEXT NOT NULL DEFAULT 'landmark',
      dimension TEXT NOT NULL DEFAULT 'overworld',
      x REAL NOT NULL,
      y REAL NOT NULL,
      z REAL NOT NULL,
      notes TEXT DEFAULT '',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      label TEXT DEFAULT '',
      dimension TEXT NOT NULL DEFAULT 'overworld',
      x INTEGER NOT NULL,
      y INTEGER NOT NULL,
      z INTEGER NOT NULL,
      contents_json TEXT NOT NULL DEFAULT '[]',
      last_inspected_at TEXT,
      UNIQUE(dimension, x, y, z)
    );

    CREATE TABLE IF NOT EXISTS resource_deposits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      resource_type TEXT NOT NULL,
      dimension TEXT NOT NULL DEFAULT 'overworld',
      x INTEGER NOT NULL,
      y INTEGER NOT NULL,
      z INTEGER NOT NULL,
      estimated_count INTEGER NOT NULL DEFAULT 1,
      depleted INTEGER NOT NULL DEFAULT 0,
      discovered_at TEXT NOT NULL,
      UNIQUE(resource_type, dimension, x, y, z)
    );

    CREATE TABLE IF NOT EXISTS players (
      username TEXT PRIMARY KEY,
      role TEXT NOT NULL DEFAULT 'player',
      last_seen_at TEXT,
      last_x REAL,
      last_y REAL,
      last_z REAL,
      notes TEXT DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS facts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      topic TEXT NOT NULL DEFAULT 'general',
      fact_key TEXT NOT NULL UNIQUE,
      content TEXT NOT NULL,
      importance INTEGER NOT NULL DEFAULT 5,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      instruction TEXT NOT NULL,
      requested_by TEXT NOT NULL DEFAULT 'system',
      status TEXT NOT NULL DEFAULT 'pending',
      priority INTEGER NOT NULL DEFAULT 5,
      plan_json TEXT NOT NULL DEFAULT '[]',
      progress_json TEXT NOT NULL DEFAULT '{}',
      current_step INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      result_summary TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS protected_zones (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      dimension TEXT NOT NULL DEFAULT 'overworld',
      min_x INTEGER NOT NULL,
      min_y INTEGER NOT NULL,
      min_z INTEGER NOT NULL,
      max_x INTEGER NOT NULL,
      max_y INTEGER NOT NULL,
      max_z INTEGER NOT NULL,
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS build_projects (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      instruction TEXT NOT NULL,
      task_id TEXT,
      dimension TEXT NOT NULL,
      version TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'unfinished',
      data_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_build_projects_scope ON build_projects(scope, status, updated_at DESC);

    CREATE TABLE IF NOT EXISTS usage_stats (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      model TEXT NOT NULL,
      prompt_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      requests INTEGER NOT NULL DEFAULT 1,
      recorded_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, priority DESC, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_deposits_type ON resource_deposits(resource_type, depleted);
    CREATE INDEX IF NOT EXISTS idx_facts_topic ON facts(topic, importance DESC);

    CREATE TABLE IF NOT EXISTS brain_experiences (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_key TEXT NOT NULL UNIQUE,
      scope TEXT NOT NULL,
      scope_index INTEGER NOT NULL,
      session_id TEXT NOT NULL,
      task_id TEXT,
      instruction TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      game_mode TEXT NOT NULL DEFAULT 'survival',
      context_key TEXT NOT NULL,
      action_key TEXT NOT NULL,
      args_json TEXT NOT NULL DEFAULT '{}',
      before_json TEXT NOT NULL DEFAULT '{}',
      after_json TEXT NOT NULL DEFAULT '{}',
      outcome_json TEXT NOT NULL DEFAULT '{}',
      reward REAL NOT NULL DEFAULT 0,
      diamonds INTEGER NOT NULL DEFAULT 0,
      health_loss REAL NOT NULL DEFAULT 0,
      deaths INTEGER NOT NULL DEFAULT 0,
      is_action INTEGER NOT NULL DEFAULT 0,
      safe_success INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS brain_action_values (
      scope TEXT NOT NULL,
      context_key TEXT NOT NULL,
      action_key TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      target TEXT NOT NULL DEFAULT '',
      dimension TEXT NOT NULL DEFAULT 'overworld',
      cell_x INTEGER NOT NULL DEFAULT 0,
      cell_z INTEGER NOT NULL DEFAULT 0,
      visits INTEGER NOT NULL DEFAULT 0,
      safe_successes INTEGER NOT NULL DEFAULT 0,
      failures INTEGER NOT NULL DEFAULT 0,
      diamonds INTEGER NOT NULL DEFAULT 0,
      health_lost REAL NOT NULL DEFAULT 0,
      deaths INTEGER NOT NULL DEFAULT 0,
      total_reward REAL NOT NULL DEFAULT 0,
      q_value REAL NOT NULL DEFAULT 0,
      instruction TEXT NOT NULL DEFAULT '',
      args_json TEXT NOT NULL DEFAULT '{}',
      last_error TEXT NOT NULL DEFAULT '',
      skill_path TEXT,
      last_seen_at TEXT NOT NULL,
      PRIMARY KEY(scope, context_key, action_key)
    );
    CREATE TABLE IF NOT EXISTS brain_policy_tokens (
      scope TEXT NOT NULL,
      token TEXT NOT NULL,
      context_key TEXT NOT NULL,
      action_key TEXT NOT NULL,
      PRIMARY KEY(scope, token, context_key, action_key),
      FOREIGN KEY(scope, context_key, action_key) REFERENCES brain_action_values(scope, context_key, action_key) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS brain_metrics (
      scope TEXT PRIMARY KEY,
      events INTEGER NOT NULL DEFAULT 0,
      actions INTEGER NOT NULL DEFAULT 0,
      safe_actions INTEGER NOT NULL DEFAULT 0,
      diamonds INTEGER NOT NULL DEFAULT 0,
      health_lost REAL NOT NULL DEFAULT 0,
      deaths INTEGER NOT NULL DEFAULT 0,
      total_reward REAL NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS brain_hazards (
      scope TEXT NOT NULL,
      dimension TEXT NOT NULL,
      cell_x INTEGER NOT NULL,
      cell_z INTEGER NOT NULL,
      tool_name TEXT NOT NULL,
      health_lost REAL NOT NULL DEFAULT 0,
      deaths INTEGER NOT NULL DEFAULT 0,
      last_seen_at TEXT NOT NULL,
      PRIMARY KEY(scope,dimension,cell_x,cell_z,tool_name)
    );
    CREATE TABLE IF NOT EXISTS voyager_skills (
      scope TEXT NOT NULL,
      skill_name TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      description TEXT NOT NULL,
      keywords TEXT NOT NULL DEFAULT '',
      preconditions_json TEXT NOT NULL DEFAULT '{}',
      steps_json TEXT NOT NULL DEFAULT '[]',
      expected_deltas_json TEXT NOT NULL DEFAULT '{}',
      critic_score REAL NOT NULL DEFAULT 1.0,
      success_count INTEGER NOT NULL DEFAULT 1,
      fail_count INTEGER NOT NULL DEFAULT 0,
      best_reward REAL NOT NULL DEFAULT 0,
      avg_duration_ms REAL NOT NULL DEFAULT 0,
      code_preview TEXT NOT NULL DEFAULT '',
      skill_path TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(scope, skill_name)
    );
    CREATE TABLE IF NOT EXISTS reusable_procedures (
      scope TEXT NOT NULL, fingerprint TEXT NOT NULL, steps_json TEXT NOT NULL,
      goal_json TEXT NOT NULL, preconditions_json TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY(scope,fingerprint)
    );
    CREATE TABLE IF NOT EXISTS daily_journal_entries (
      scope TEXT NOT NULL, task_id TEXT NOT NULL, day TEXT NOT NULL,
      payload_json TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY(scope,task_id)
    );
    CREATE INDEX IF NOT EXISTS idx_daily_journal ON daily_journal_entries(scope,day);
    CREATE TABLE IF NOT EXISTS explored_chunks (
      scope TEXT NOT NULL,
      dimension TEXT NOT NULL DEFAULT 'overworld',
      chunk_x INTEGER NOT NULL,
      chunk_z INTEGER NOT NULL,
      biome TEXT NOT NULL DEFAULT 'unknown',
      surface_y INTEGER,
      has_water INTEGER NOT NULL DEFAULT 0,
      has_trees INTEGER NOT NULL DEFAULT 0,
      has_village INTEGER NOT NULL DEFAULT 0,
      has_hazard INTEGER NOT NULL DEFAULT 0,
      visit_count INTEGER NOT NULL DEFAULT 1,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      PRIMARY KEY(scope, dimension, chunk_x, chunk_z)
    );
    CREATE INDEX IF NOT EXISTS idx_explored_chunks_dim ON explored_chunks(scope, dimension, last_seen_at);
    CREATE TABLE IF NOT EXISTS reusable_procedure_evidence (
      scope TEXT NOT NULL, task_id TEXT NOT NULL, fingerprint TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY(scope,task_id),
      FOREIGN KEY(scope,fingerprint) REFERENCES reusable_procedures(scope,fingerprint) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_reusable_evidence ON reusable_procedure_evidence(scope,fingerprint);
    CREATE TABLE IF NOT EXISTS reusable_replays (
      scope TEXT NOT NULL, task_id TEXT NOT NULL, thought_key TEXT NOT NULL, ok INTEGER NOT NULL,
      PRIMARY KEY(scope,task_id)
    );
    CREATE TABLE IF NOT EXISTS retired_skill_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT, source_table TEXT NOT NULL,
      scope TEXT NOT NULL, record_key TEXT NOT NULL, record_json TEXT NOT NULL,
      reason TEXT NOT NULL, retired_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS voyager_skill_tokens (
      scope TEXT NOT NULL,
      token TEXT NOT NULL,
      skill_name TEXT NOT NULL,
      PRIMARY KEY(scope, token, skill_name),
      FOREIGN KEY(scope, skill_name) REFERENCES voyager_skills(scope, skill_name) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS voyager_curriculum (
      scope TEXT NOT NULL,
      task_key TEXT NOT NULL,
      task_title TEXT NOT NULL,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 1,
      last_critique TEXT NOT NULL DEFAULT '',
      tier INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(scope, task_key)
    );
    CREATE TABLE IF NOT EXISTS schematic_plans (
      plan_id TEXT PRIMARY KEY,
      filename TEXT NOT NULL,
      schematic_hash TEXT NOT NULL,
      origin_x INTEGER NOT NULL,
      origin_y INTEGER NOT NULL,
      origin_z INTEGER NOT NULL,
      dimension TEXT NOT NULL DEFAULT 'overworld',
      version TEXT NOT NULL DEFAULT '1.21.11',
      mode TEXT NOT NULL DEFAULT 'strict',
      rotation INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS build_edit_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dimension TEXT NOT NULL DEFAULT 'overworld',
      task_id TEXT,
      description TEXT NOT NULL DEFAULT '',
      changes_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS constructed_structures (
      name TEXT PRIMARY KEY,
      blueprint_name TEXT NOT NULL,
      template TEXT,
      dimension TEXT NOT NULL DEFAULT 'overworld',
      origin_x INTEGER NOT NULL,
      origin_y INTEGER NOT NULL,
      origin_z INTEGER NOT NULL,
      width INTEGER NOT NULL,
      height INTEGER NOT NULL,
      length INTEGER NOT NULL,
      blocks_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS brain_thought_processes (
      scope TEXT NOT NULL,
      thought_key TEXT NOT NULL,
      instruction_sample TEXT NOT NULL,
      goal_kind TEXT NOT NULL,
      target_item TEXT NOT NULL DEFAULT '',
      requested_count INTEGER,
      thought_summary TEXT NOT NULL DEFAULT '',
      steps_json TEXT NOT NULL DEFAULT '[]',
      preconditions_json TEXT NOT NULL DEFAULT '{}',
      success_count INTEGER NOT NULL DEFAULT 1,
      fail_count INTEGER NOT NULL DEFAULT 0,
      avg_duration_ms REAL NOT NULL DEFAULT 0,
      last_used_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(scope, thought_key)
    );
    CREATE TABLE IF NOT EXISTS brain_thought_tokens (
      scope TEXT NOT NULL,
      token TEXT NOT NULL,
      thought_key TEXT NOT NULL,
      PRIMARY KEY(scope, token, thought_key),
      FOREIGN KEY(scope, thought_key) REFERENCES brain_thought_processes(scope, thought_key) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_brain_experience_task ON brain_experiences(scope, task_id, id);
    CREATE INDEX IF NOT EXISTS idx_brain_experience_curve ON brain_experiences(scope, scope_index);
    CREATE INDEX IF NOT EXISTS idx_brain_hazards ON brain_action_values(scope, dimension, cell_x, cell_z);
    CREATE INDEX IF NOT EXISTS idx_voyager_curriculum_status ON voyager_curriculum(scope, status, tier);

    CREATE TABLE IF NOT EXISTS prompt_plan_cache (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL,
      prompt_key TEXT NOT NULL,
      instruction TEXT NOT NULL,
      game_mode TEXT NOT NULL,
      dimension TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      args_json TEXT NOT NULL,
      hits INTEGER NOT NULL DEFAULT 1,
      last_used_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(scope, prompt_key, game_mode, dimension)
    );
    CREATE INDEX IF NOT EXISTS idx_prompt_plan_cache ON prompt_plan_cache(scope, prompt_key, game_mode, dimension);
  `);

  const actionValueCols = db.prepare('PRAGMA table_info(brain_action_values)').all().map((c) => c.name);
  if (!actionValueCols.includes('last_error')) {
    db.exec("ALTER TABLE brain_action_values ADD COLUMN last_error TEXT NOT NULL DEFAULT ''");
  }
  const experienceCols = db.prepare('PRAGMA table_info(brain_experiences)').all().map((c) => c.name);
  if (!experienceCols.includes('game_mode')) {
    db.exec("ALTER TABLE brain_experiences ADD COLUMN game_mode TEXT NOT NULL DEFAULT 'survival'");
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_brain_experience_mode ON brain_experiences(scope, game_mode, id)');
}

module.exports = {
  openDatabase,
  initializeSchema,
};
