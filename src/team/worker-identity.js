'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { digest } = require('./protocol');

function runtimeRoot() {
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'MineAgent', 'team');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'MineAgent', 'team');
  return path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'mineagent', 'team');
}

function canonicalDirectory(directory) {
  const resolved = fs.realpathSync.native(directory);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function acquireLock(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, 'session.lock');
  const owner = { pid: process.pid, nonce: crypto.randomUUID() };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.writeFileSync(file, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
      return () => {
        if (fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).nonce === owner.nonce) fs.unlinkSync(file);
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      // Malformed locks and reused PIDs fail closed. Never evict a live process.
      // Serialize stale-lock recovery so two starters cannot unlink each other's
      // replacement lock after both observe the same dead owner.
      const guard = `${file}.reclaim`;
      let guarded = false;
      try {
        fs.writeFileSync(guard, String(process.pid), { flag: 'wx', mode: 0o600 });
        guarded = true;
        if (!fs.existsSync(file)) continue;
        const previous = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!Number.isSafeInteger(previous.pid) || previous.pid <= 0) throw new Error('Invalid team session lock; inspect it before restarting.');
        try { process.kill(previous.pid, 0); } catch (probe) {
          if (probe.code === 'ESRCH') { fs.unlinkSync(file); continue; }
          throw new Error('Cannot verify the owner of the team session lock.');
        }
        throw new Error('This team profile is already running. Use a different TEAM_PROFILE_ID or worker folder.');
      } catch (recovery) {
        if (recovery.code === 'EEXIST') throw new Error('Team profile lock recovery is already in progress; retry after inspecting its owner.');
        throw recovery;
      } finally {
        if (guarded) fs.unlinkSync(guard);
      }
    }
  }
  throw new Error('Unable to acquire team session lock.');
}

function openWorkerProfile({ installationDir, profileId = 'default', root = runtimeRoot() }) {
  const canonical = canonicalDirectory(installationDir);
  const directory = path.join(root, 'workers', digest(`${canonical}\0${profileId}`));
  const release = acquireLock(directory);
  const Database = require('better-sqlite3');
  let db;
  try {
    db = new Database(path.join(directory, 'private.db'));
    db.exec('CREATE TABLE IF NOT EXISTS identity (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.exec('CREATE TABLE IF NOT EXISTS connection_journal (id TEXT PRIMARY KEY, state TEXT NOT NULL, record TEXT NOT NULL)');
    const get = (key) => db.prepare('SELECT value FROM identity WHERE key = ?').get(key)?.value;
    const put = (key, value) => db.prepare('INSERT OR REPLACE INTO identity VALUES (?, ?)').run(key, value);
    if (!get('workerId')) put('workerId', crypto.randomUUID());
    if (!get('workerSecret')) put('workerSecret', crypto.randomBytes(32).toString('hex'));
    return {
      directory, workerId: get('workerId'), workerSecret: get('workerSecret'),
      sessionId: crypto.randomUUID(), sessionSecret: crypto.randomBytes(32).toString('hex'),
      rotateSession() { this.sessionId = crypto.randomUUID(); this.sessionSecret = crypto.randomBytes(32).toString('hex'); },
      trackConnection(record) { if (db.open) db.prepare("INSERT OR REPLACE INTO connection_journal VALUES (?, 'live', ?)").run(record.connectionId, JSON.stringify(record)); },
      recordConnectionEnd(record) { if (db.open) db.prepare("INSERT OR REPLACE INTO connection_journal VALUES (?, 'ended', ?)").run(record.connectionId, JSON.stringify(record)); },
      pendingRetirements() { return db.open ? db.prepare("SELECT record FROM connection_journal WHERE state = 'ended'").all().map((row) => JSON.parse(row.record)) : []; },
      ackRetirement(connectionId) { if (db.open) db.prepare("UPDATE connection_journal SET state = 'acknowledged', record = '{}' WHERE id = ? AND state = 'ended'").run(connectionId); },
      pinBoss(key, bossId) {
        const stored = get(`boss:${key}`);
        if (stored && stored !== bossId) throw new Error('Boss identity changed; inspect the team store before re-enrolling this profile.');
        put(`boss:${key}`, bossId);
      },
      getPinnedBoss(key) { return get(`boss:${key}`) || null; },
      close() { db.close(); release(); },
    };
  } catch (error) {
    db?.close(); release(); throw error;
  }
}

module.exports = { runtimeRoot, canonicalDirectory, acquireLock, openWorkerProfile };
