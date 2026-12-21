'use strict';

const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { evaluateSurvivalState } = require('../utils/safety');
const { stopPathfinder } = require('../bot/plugins');
const { escapeCandidates, clearEscapeCorridor, safeFeet, urgentThreats, nearbyEscapeStep, RANGED_MOBS } = require('./threats');

const cancelled = () => Object.assign(new Error('Escape cancelled.'), { code: 'CANCELLED' });
const failedGoals = new WeakMap();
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

async function quickEscapeStep(bot, point, signal, { maxMs = 300 } = {}) {
  if (!clearEscapeCorridor(bot, point) || typeof bot.lookAt !== 'function' || typeof bot.setControlState !== 'function') return 0;
  const start = bot.entity.position.clone();
  await bot.lookAt(point.offset(0, 1.62, 0), true);
  if (signal?.aborted) throw cancelled();
  bot.setControlState('sprint', (bot.food ?? 20) > 6);
  bot.setControlState('forward', true);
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
        if (Date.now() - lastMovement >= 450 || bot.entity.position.distanceTo(point) <= 0.75 || !clearEscapeCorridor(bot, point)) resolve();
        else {
          bot.setControlState('sprint', (bot.food ?? 20) > 6);
          bot.setControlState('forward', true);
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
      allowParkour: false, maxDropDown: 1, scafoldingBlocks: [],
    });
    bot.pathfinder.setMovements?.(movements);
  }
  const visited = new Set();
  const failures = failedGoals.get(bot) || new Map();
  failedGoals.set(bot, failures);
  const dimension = bot.game?.dimension;
  const keyFor = point => `${dimension}:${point.floored()}`;
  for (const [key, until] of failures) if (until <= Date.now()) failures.delete(key);
  let error;
  let blockedLegs = 0;
  let situation, tactic, mixedTactics = false;
  const startingHealth = bot.health ?? 20;
  try {
    for (let leg = 0; leg < 5; leg++) {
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
      const available = c => !failures.has(keyFor(c.point)) && !visited.has(c.point.floored().toString());
      if (!leg) situation = recoverySituation(bot, threats, memoryManager, config);
      const methods = {
        direct: () => candidates.find(c => c.direct && available(c)),
        foothold: () => nearbyEscapeStep(bot, threats, key => visited.has(key) || failures.has(`${dimension}:${key}`)),
        detour: () => candidates.find(c => !c.direct && available(c)),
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
      // Keep running on checked ground. Only ask A* to find a route when
      // direct movement cannot get us away from the current threat.
      if (candidate.direct && await quickEscapeStep(bot, candidate.point, signal, { maxMs: 1150 }) >= 0.75) {
        blockedLegs = 0;
        continue;
      }
      let timer, onAbort;
      try {
        const p = candidate.point;
        const goal = candidate.exact ? new goals.GoalBlock(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)) : new goals.GoalNear(p.x, p.y, p.z, 0.75);
        await Promise.race([
          bot.pathfinder.goto(goal),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('Short escape route timed out.')), 1800);
            onAbort = () => reject(cancelled());
            signal?.addEventListener('abort', onAbort, { once: true });
          }),
        ]);
        if (bot.entity.position.distanceTo(origin) < 0.45) throw new Error('The escape route did not move the bot.');
        blockedLegs = 0;
      } catch (err) {
        stopPathfinder(bot);
        if (signal?.aborted) throw cancelled();
        error = err.message;
        failures.set(keyFor(candidate.point), Date.now() + 5000);
        if (++blockedLegs >= 2) break;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
    }
  } finally {
    stopPathfinder(bot);
    bot.setControlState?.('sprint', false);
    bot.setControlState?.('forward', false);
    if (movements && bot.pathfinder.movements === movements) bot.pathfinder.setMovements?.(original);
  }
  const moved = start.distanceTo(bot.entity.position);
  const state = evaluateSurvivalState(bot, config);
  const safe = moved >= 0.75 && (bot.health ?? 20) > 0 && !urgentThreats(bot, state, { attackerId }).length;
  if (!mixedTactics && !signal?.aborted) recordRecovery(memoryManager, situation, tactic, safe && (bot.health ?? 20) >= startingHealth);
  return {
    ok: safe, ...(safe ? {} : { errorCode: 'ESCAPE_UNVERIFIED', error: error || 'Still threatened or no verified escape movement.' }),
    distanceMoved: Number(moved.toFixed(1)), fledTo: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z }, health: bot.health,
    ...(tactic ? { escapeTactic: mixedTactics ? 'mixed' : tactic } : {}),
  };
}

module.exports = { fleeThreats, quickEscapeStep };
