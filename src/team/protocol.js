'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PROTOCOL_VERSION = 4;
const TEAM_STAGE = 4;
const RECOVERY_SETTLE_MS = 1500;
const LEASE_MS = 8000;
const STOP_MARGIN_MS = 500;
const SESSION_TTL_MS = 30000;
const HEARTBEAT_MS = 5000;
const MAX_BODY_BYTES = 16384;
const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');

function fault(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function softwareFingerprint(root = path.resolve(__dirname, '../..')) {
  const files = ['package.json'];
  if (fs.existsSync(path.join(root, 'package-lock.json'))) files.push('package-lock.json');
  function visit(relative) {
    for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
      const name = `${relative}/${entry.name}`;
      if (entry.isDirectory()) visit(name);
      else if (entry.isFile() && name.endsWith('.js')) files.push(name);
    }
  }
  visit('src');
  const hash = crypto.createHash('sha256');
  for (const file of files.sort()) {
    hash.update(file).update('\0').update(fs.readFileSync(path.join(root, file))).update('\0');
  }
  return hash.digest('hex');
}

function validId(value) {
  return typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value);
}

function validSecret(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function normalizeWorld(config) {
  return {
    host: config.minecraft.host.toLowerCase().replace(/\.$/, ''),
    port: config.minecraft.port,
    dimension: config.team.dimension,
    epoch: config.team.worldEpoch,
    version: config.minecraft.version || false,
  };
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

module.exports = { PROTOCOL_VERSION, TEAM_STAGE, LEASE_MS, STOP_MARGIN_MS, RECOVERY_SETTLE_MS, SESSION_TTL_MS, HEARTBEAT_MS, MAX_BODY_BYTES, digest, fault, softwareFingerprint, validId, validSecret, normalizeWorld, canonical };
