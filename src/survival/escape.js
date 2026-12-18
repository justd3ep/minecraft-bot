'use strict';

const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { evaluateSurvivalState } = require('../utils/safety');
const { stopPathfinder } = require('../bot/plugins');
const { escapeCandidates, clearEscapeCorridor, safeFeet, urgentThreats } = require('./threats');

const cancelled = () => Object.assign(new Error('Escape cancelled.'), { code: 'CANCELLED' });
const failedGoals = new WeakMap();

async function quickEscapeStep(bot, point, signal) {
  if (!clearEscapeCorridor(bot, point) || typeof bot.lookAt !== 'function' || typeof bot.setControlState !== 'function') return;
  await bot.lookAt(point.offset(0, 1.62, 0), true);
  if (signal?.aborted) throw cancelled();
  bot.setControlState('sprint', true);
  bot.setControlState('forward', true);
  let timer, guard, onAbort;
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(resolve, 300);
      guard = setInterval(() => {
        if (!clearEscapeCorridor(bot, point)) resolve();
        else {
          bot.setControlState('sprint', true);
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
}

async function fleeThreats(bot, config, memoryManager, { distance = 24, preferBase = true } = {}, signal) {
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
  let error;
  try {
    for (let leg = 0; leg < 3; leg++) {
      if (signal?.aborted || (bot.health ?? 20) <= 0) throw cancelled();
      const state = evaluateSurvivalState(bot, config);
      if (leg && !urgentThreats(bot, state).length) break;
      const threats = state.nearbyHostiles.filter(h => h.name !== 'enderman');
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
      const failures = failedGoals.get(bot) || new Map();
      failedGoals.set(bot, failures);
      for (const [key, until] of failures) if (until <= Date.now()) failures.delete(key);
      const keyFor = p => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
      const candidate = candidates.find(c => !failures.has(keyFor(c.point)));
      if (!candidate) { error = 'No loaded safe escape route increases separation from the hostiles.'; break; }
      if (candidate.direct && leg === 0) await quickEscapeStep(bot, candidate.point, signal);
      let timer, onAbort;
      try {
        await Promise.race([
          bot.pathfinder.goto(new goals.GoalNearXZ(candidate.point.x, candidate.point.z, 0.75)),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('Short escape route timed out.')), 1800);
            onAbort = () => reject(cancelled());
            signal?.addEventListener('abort', onAbort, { once: true });
          }),
        ]);
      } catch (err) {
        stopPathfinder(bot);
        if (signal?.aborted) throw cancelled();
        error = err.message;
        failures.set(keyFor(candidate.point), Date.now() + 5000);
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
  const safe = moved >= 2 && (bot.health ?? 20) > 0 && !urgentThreats(bot, state).length;
  return {
    ok: safe, ...(safe ? {} : { errorCode: 'ESCAPE_UNVERIFIED', error: error || 'Still threatened or no verified escape movement.' }),
    distanceMoved: Number(moved.toFixed(1)), fledTo: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z }, health: bot.health,
  };
}

module.exports = { fleeThreats, quickEscapeStep };
