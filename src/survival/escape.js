'use strict';

const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { evaluateSurvivalState } = require('../utils/safety');
const { stopPathfinder } = require('../bot/plugins');
const { escapeCandidates, clearEscapeCorridor, safeFeet, urgentThreats, nearbyEscapeStep } = require('./threats');

const cancelled = () => Object.assign(new Error('Escape cancelled.'), { code: 'CANCELLED' });
const failedGoals = new WeakMap();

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
  try {
    for (let leg = 0; leg < 5; leg++) {
      if (signal?.aborted || (bot.health ?? 20) <= 0) throw cancelled();
      const state = evaluateSurvivalState(bot, config);
      const nearby = urgentThreats(bot, state, { attackerId });
      if (leg && !nearby.length) break;
      const threats = nearby.length ? nearby : state.nearbyHostiles.filter(h => h.name !== 'enderman');
      const candidates = escapeCandidates(bot, threats, Math.min(distance, 12));
      const base = preferBase && memoryManager?.getBaseLocation?.();
      if (base) {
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
      const candidate = candidates.find(c => c.direct && available(c)) || nearbyEscapeStep(bot, threats,
        key => visited.has(key) || failures.has(`${dimension}:${key}`)) || candidates.find(available);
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
  return {
    ok: safe, ...(safe ? {} : { errorCode: 'ESCAPE_UNVERIFIED', error: error || 'Still threatened or no verified escape movement.' }),
    distanceMoved: Number(moved.toFixed(1)), fledTo: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z }, health: bot.health,
  };
}

module.exports = { fleeThreats, quickEscapeStep };
