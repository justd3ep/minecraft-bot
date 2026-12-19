'use strict';

const { stopPathfinder } = require('../bot/plugins');

function miningTravelBudget(distance) {
  // Includes walking time; this is separate from A*'s 2-to-5-second search budget.
  return Math.min(30000, Math.max(6000, 5000 + Math.ceil(distance * 500)));
}

async function navigateMiningGoal(bot, goal, signal, { maxMs = 10000, stallMs = 8500 } = {}) {
  const fail = (code, message) => Object.assign(new Error(message), { code });
  if (signal?.aborted) throw fail('CANCELLED', 'Mining navigation cancelled.');
  let timer, guard, onAbort;
  let lastPosition = bot.entity.position.clone();
  let lastProgress = Date.now();
  try {
    await Promise.race([
      bot.pathfinder.goto(goal),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(fail('MINING_TRAVEL_TIMEOUT', 'Mining travel budget expired.')), maxMs);
        guard = setInterval(() => {
          const isDigging = Boolean(bot.targetDigBlock) || Boolean(bot.pathfinder?.isMining?.());
          if (bot.entity.position.distanceTo(lastPosition) >= 0.2 || isDigging) {
            lastProgress = Date.now();
            lastPosition = bot.entity.position.clone();
          } else if (Date.now() - lastProgress >= stallMs) {
            reject(fail('MINING_PATH_STALLED', 'No progress toward the mining target.'));
          }
        }, 200);
        onAbort = () => reject(fail('CANCELLED', 'Mining navigation cancelled.'));
        signal?.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
    if (signal?.aborted) throw fail('CANCELLED', 'Mining navigation cancelled.');
  } catch (error) {
    stopPathfinder(bot);
    throw error;
  } finally {
    clearTimeout(timer);
    clearInterval(guard);
    signal?.removeEventListener('abort', onAbort);
  }
}

module.exports = { navigateMiningGoal, miningTravelBudget };
