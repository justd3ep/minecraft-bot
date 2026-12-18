'use strict';

const path = require('path');

function buildTeamConfig(env) {
  const explicit = String(env.BOT_ROLE || '').trim().toLowerCase();
  const alias = String(env.BOSS || '').trim().toLowerCase();
  const bossAlias = ['true', '1', 'yes', 'on'].includes(alias);
  return {
    role: explicit || (bossAlias ? 'boss' : 'standalone'),
    roleConflict: Boolean(explicit && alias && bossAlias !== (explicit === 'boss')),
    invalidAlias: Boolean(alias && !['true', '1', 'yes', 'on', 'false', '0', 'no', 'off'].includes(alias)),
    teamId: String(env.TEAM_ID || 'builders').trim(),
    enrollmentToken: String(env.TEAM_ENROLLMENT_TOKEN || '').trim(),
    controlToken: String(env.TEAM_CONTROL_TOKEN || '').trim(),
    executionEnabled: String(env.TEAM_EXECUTION_ENABLED || 'false').toLowerCase() === 'true',
    bind: String(env.COORDINATOR_BIND || '127.0.0.1').trim(),
    port: Number(env.COORDINATOR_PORT || 8790),
    url: String(env.COORDINATOR_URL || 'http://127.0.0.1:8790').replace(/\/+$/, ''),
    maxActiveWorkers: Number(env.TEAM_MAX_ACTIVE_WORKERS || 4),
    profileId: String(env.TEAM_PROFILE_ID || 'default').trim(),
    workerId: String(env.WORKER_ID || 'auto').trim(),
    usernameMode: String(env.WORKER_USERNAME_MODE || 'auto').trim(),
    dimension: String(env.TEAM_DIMENSION || 'overworld').trim(),
    worldEpoch: String(env.TEAM_WORLD_EPOCH || 'default').trim(),
    localServerConfigured: Boolean(String(env.MC_HOST || '').trim()),
    installationDir: path.resolve(process.cwd()),
  };
}

function isLoopback(host) {
  return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(String(host).toLowerCase());
}

function validateTeamConfig(team) {
  const errors = [];
  if (!['standalone', 'boss', 'worker'].includes(team.role)) errors.push('BOT_ROLE must be standalone, boss, or worker.');
  if (team.roleConflict) errors.push('BOSS and BOT_ROLE specify conflicting roles.');
  if (team.invalidAlias) errors.push('BOSS must be a boolean when specified.');
  if (team.role === 'standalone') return errors;
  for (const [key, value] of [['TEAM_ID', team.teamId], ['TEAM_PROFILE_ID', team.profileId], ['TEAM_WORLD_EPOCH', team.worldEpoch]]) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(value)) errors.push(`${key} must contain 1-64 letters, numbers, underscores, or hyphens.`);
  }
  if (!/^[a-zA-Z0-9_:.-]{1,128}$/.test(team.dimension)) errors.push('TEAM_DIMENSION is invalid.');
  if (team.enrollmentToken.length < 24) errors.push('TEAM_ENROLLMENT_TOKEN must contain at least 24 characters.');
  if (team.controlToken && (team.controlToken.length < 24 || team.controlToken === team.enrollmentToken)) errors.push('TEAM_CONTROL_TOKEN must contain at least 24 characters and differ from the enrollment token.');
  if (team.role === 'worker' && team.controlToken) errors.push('TEAM_CONTROL_TOKEN is boss-only; remove it from worker profiles.');
  if (!Number.isInteger(team.port) || team.port < 1 || team.port > 65535) errors.push('COORDINATOR_PORT must be an integer between 1 and 65535.');
  if (!Number.isInteger(team.maxActiveWorkers) || team.maxActiveWorkers < 1 || team.maxActiveWorkers > 256) errors.push('TEAM_MAX_ACTIVE_WORKERS must be an integer between 1 and 256.');
  if (team.workerId !== 'auto') errors.push('WORKER_ID must be auto; use TEAM_PROFILE_ID for multiple workers in one checkout.');
  if (!['auto', 'manual'].includes(team.usernameMode)) errors.push('WORKER_USERNAME_MODE must be auto or manual.');
  if (team.role === 'boss' && !isLoopback(team.bind)) errors.push('Team mode only supports a loopback COORDINATOR_BIND; LAN transport is not enabled yet.');
  if (team.role === 'worker') {
    try {
      const url = new URL(team.url);
      if (url.protocol !== 'http:' || !isLoopback(url.hostname) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error();
    } catch {
      errors.push('COORDINATOR_URL must be a loopback HTTP origin without credentials, path, query, or fragment.');
    }
  }
  return errors;
}

module.exports = { buildTeamConfig, validateTeamConfig };
