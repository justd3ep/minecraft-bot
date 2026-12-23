'use strict';

const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { evaluateSurvivalState } = require('../utils/safety');
const { stopPathfinder } = require('../bot/plugins');
const { gotoWithGuard } = require('../bot/navigation-guard');
const { navigationFailure, rememberNavigationFailure } = require('../bot/navigation-failures');
const { escapeCandidates, clearEscapeCorridor, clearSteppedEscapeCorridor, safeFeet, urgentThreats, nearbyEscapeStep, RANGED_MOBS } = require('./threats');

const cancelled = () => Object.assign(new Error('Escape cancelled.'), { code: 'CANCELLED' });
const RECOVERY_KEY = 'survival_recovery_v1';

function recoverySituation(bot, threats, memory, config) {
  const origin = bot.entity.position.floored();
  if (!threats.length || !memory?.getFact || config?.learning?.enabled === false) return null;
  const covered = (bot.blockAt?.(origin.offset(0, 2, 0))?.skyLight ?? 15) < 8;
  const type = threats.some(h => h.name === 'creeper') ? 'creeper' : threats.some(h => RANGED_MOBS.has(h.name)) ? 'ranged' : 'melee';
  const context = `${bot.game?.dimension}:${covered ? 'covered' : 'open'}:${type}`;
  try {
    const history = JSON.parse(memory.getFact(RECOVERY_KEY) || '{}') || {};
    const row = history[context] || {};
    const tactics = ['direct', 'foothold', 'detour'];
    const score = key => {
      const item = row[key];
      return item && Date.now() - item.last <= 7 * 86400000 && item.safe >= 2 ? item.safe - 2 * item.failed : 0;
    };
    const preferred = tactics.sort((a, b) => score(b) - score(a))[0];
    return { history, row, context, preferred: score(preferred) > 0 ? preferred : null };
  } catch { return null; }
}

function recordRecovery(memory, situation, method, safe) {
  if (!situation || !method) return;
  const { history, context, row } = situation;
  const previous = row[method];
  const item = previous && Date.now() - previous.last <= 7 * 86400000 ? previous : { safe: 0, failed: 0 };
  item[safe ? 'safe' : 'failed']++;
  item.last = Date.now();
  row[method] = item;
  history[context] = row;
  try {
    memory.rememberFact?.({ key: RECOVERY_KEY, content: JSON.stringify(history), topic: 'survival runtime', importance: 1 });
  } catch { /* Verified movement still counts if memory is unavailable. */ }
}

function needsStepJump(bot, point) {
  if (typeof bot.blockAt !== 'function') return false;
  const pos = bot.entity.position;
  const dx = point.x - pos.x;
  const dz = point.z - pos.z;
  const len = Math.hypot(dx, dz);
  if (len < 0.05) return false;
  const ahead = pos.offset((dx / len) * 0.9, 0, (dz / len) * 0.9).floored();
  return bot.blockAt(ahead)?.boundingBox === 'block' &&
    bot.blockAt(ahead.offset(0, 1, 0))?.boundingBox === 'empty' &&
    bot.blockAt(ahead.offset(0, 2, 0))?.boundingBox === 'empty';
}

async function quickEscapeStep(bot, point, signal, { maxMs = 300, allowJump = false } = {}) {
  const canMove = () => allowJump ? clearSteppedEscapeCorridor(bot, point).ok : clearEscapeCorridor(bot, point);
  if (!canMove() || typeof bot.lookAt !== 'function' || typeof bot.setControlState !== 'function') return 0;
  const start = bot.entity.position.clone();
  await bot.lookAt(point.offset(0, 1.62, 0), true);
  if (signal?.aborted) throw cancelled();
  bot.setControlState('sprint', (bot.food ?? 20) > 6);
  bot.setControlState('forward', true);
  if (allowJump) bot.setControlState('jump', point.y > start.y + 0.2 || needsStepJump(bot, point));
  let timer, guard, onAbort;
  let lastPosition = start;
  let lastMovement = Date.now();
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(resolve, maxMs);
      guard = setInterval(() => {
        if (bot.entity.position.distanceTo(lastPosition) >= 0.15) {
          lastPosition = bot.entity.position.clone();
          lastMovement = Date.now();
        }
        if (Date.now() - lastMovement >= 450 || bot.entity.position.distanceTo(point) <= 0.75 || !canMove()) resolve();
        else {
          bot.setControlState('sprint', (bot.food ?? 20) > 6);
          bot.setControlState('forward', true);
          if (allowJump) bot.setControlState('jump', point.y > bot.entity.position.y + 0.2 || needsStepJump(bot, point));
        }
      }, 50);
      onAbort = () => reject(cancelled());
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  } finally {
    clearTimeout(timer);
    clearInterval(guard);
    signal?.removeEventListener('abort', onAbort);
    bot.setControlState('forward', false);
    bot.setControlState('sprint', false);
    if (allowJump) bot.setControlState('jump', false);
  }
  return start.distanceTo(bot.entity.position);
}

async function fleeThreats(bot, config, memoryManager, { distance = 24, preferBase = true, attackerId } = {}, signal) {
  bot.pvp?.forceStop();
  stopPathfinder(bot);
  if (signal?.aborted) throw cancelled();
  const start = bot.entity.position.clone();
  const original = bot.pathfinder?.movements;
  let movements;
  if (original) {
    movements = Object.assign(Object.create(original), {
      canDig: false, allowSprinting: true, allow1by1towers: false,
      allowParkour: true, maxDropDown: 2, scafoldingBlocks: [],
    });
    bot.pathfinder.setMovements?.(movements);
  }
  const visited = new Set();
  const dimension = bot.game?.dimension;
  let error;
  let blockedLegs = 0;
  let situation, tactic, mixedTactics = false;
  const startingHealth = bot.health ?? 20;
  const initialState = evaluateSurvivalState(bot, config);
  const initialThreats = urgentThreats(bot, initialState, { attackerId });
  const initialClearance = initialThreats.length ? Math.min(...initialThreats.map(h => h.distance)) : 0;
  try {
    for (let leg = 0; leg < 8; leg++) {
      if (signal?.aborted || (bot.health ?? 20) <= 0) throw cancelled();
      const state = evaluateSurvivalState(bot, config);
      const nearby = urgentThreats(bot, state, { attackerId });
      if (leg && !nearby.length) break;
      const threats = nearby.length ? nearby : state.nearbyHostiles.filter(h => h.name !== 'enderman');
      const candidates = escapeCandidates(bot, threats, Math.min(distance, 12));
      const base = preferBase && memoryManager?.getBaseLocation?.();
      if (base && (!base.dimension || base.dimension === dimension)) {
        const p = new Vec3(base.x, base.y, base.z);
        if (p.distanceTo(bot.entity.position) <= Math.min(distance, 12) && safeFeet(bot, p) && clearEscapeCorridor(bot, p) &&
            threats.every(h => {
              const enemy = new Vec3(h.position.x, h.position.y, h.position.z);
              return p.distanceTo(enemy) > h.distance + 2 && enemy.minus(bot.entity.position).dot(p.minus(bot.entity.position)) <= 0;
            })) {
          candidates.unshift({ point: p, direct: true });
        }
      }
      const origin = bot.entity.position.clone();
      visited.add(origin.floored().toString());
      const available = c => !navigationFailure(bot, 'escape', c.point) && !visited.has(c.point.floored().toString());
      if (!leg) situation = recoverySituation(bot, threats, memoryManager, config);
      const methods = {
        direct: () => candidates.find(c => (c.direct || c.stepped) && available(c)),
        foothold: () => nearbyEscapeStep(bot, threats, key => visited.has(key) || navigationFailure(bot, 'escape', new Vec3(...key.slice(1, -1).split(',').map(Number)))),
        detour: () => candidates.find(c => !c.direct && !c.stepped && available(c)),
      };
      const order = new Set([leg === 0 ? situation?.preferred : null, 'direct', 'foothold', 'detour']);
      let candidate;
      for (const method of order) {
        candidate = methods[method]?.();
        if (!candidate) continue;
        if (tactic && tactic !== method) mixedTactics = true;
        tactic ||= method;
        break;
      }
      if (!candidate) { error = 'No loaded safe escape route or reachable foothold provides cover or separation.'; break; }
      // Keep running on checked flat or +/-1-block stepped ground. Only ask A*
      // to find a route when direct sprint-jump movement cannot gain ground.
      if ((candidate.direct || candidate.stepped) && await quickEscapeStep(bot, candidate.point, signal, { maxMs: 1150, allowJump: Boolean(candidate.stepped || candidate.stepUp) }) >= 0.75) {
        blockedLegs = 0;
        continue;
      }
      try {
        const p = candidate.point;
        const goal = candidate.exact ? new goals.GoalBlock(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)) : new goals.GoalNear(p.x, p.y, p.z, 0.75);
        await gotoWithGuard(bot, goal, {
          timeoutMs: 1800,
          timeoutMessage: 'Short escape route timed out.',
          abortSignal: signal,
        });
        if (bot.entity.position.distanceTo(origin) < 0.45) throw new Error('The escape route did not move the bot.');
        blockedLegs = 0;
      } catch (err) {
        if (signal?.aborted) throw cancelled();
        error = err.message;
        rememberNavigationFailure(bot, 'escape', candidate.point, err.code || 'ESCAPE_BLOCKED', { ttlMs: 5000 });
        if (++blockedLegs >= 2) break;
      }
    }
  } finally {
    stopPathfinder(bot);
    bot.setControlState?.('sprint', false);
    bot.setControlState?.('forward', false);
    bot.setControlState?.('jump', false);
    if (movements && bot.pathfinder.movements === movements) bot.pathfinder.setMovements?.(original);
  }
  const moved = start.distanceTo(bot.entity.position);
  const state = evaluateSurvivalState(bot, config);
  const remaining = urgentThreats(bot, state, { attackerId });
  const finalClearance = remaining.length ? Math.min(...remaining.map(h => h.distance)) : Infinity;
  const safe = moved >= 0.75 && (bot.health ?? 20) > 0 && !remaining.length;
  const madeProgress = !safe && moved >= 8 && (bot.health ?? 20) >= startingHealth && finalClearance > initialClearance + 2;
  if (!mixedTactics && !signal?.aborted) recordRecovery(memoryManager, situation, tactic, safe && (bot.health ?? 20) >= startingHealth);
  return {
    ok: safe, ...(safe ? {} : { errorCode: 'ESCAPE_UNVERIFIED', error: error || 'Still threatened or no verified escape movement.' }),
    ...(madeProgress ? { madeProgress: true } : {}),
    distanceMoved: Number(moved.toFixed(1)), fledTo: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z }, health: bot.health,
    ...(tactic ? { escapeTactic: mixedTactics ? 'mixed' : tactic } : {}),
  };
}

module.exports = { fleeThreats, quickEscapeStep };
