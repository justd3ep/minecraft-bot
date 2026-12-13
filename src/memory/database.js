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
  `);
}

module.exports = {
  openDatabase,
  initializeSchema,
};
