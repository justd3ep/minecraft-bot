'use strict';

const { gotoWithGuard } = require('../bot/navigation-guard');

function miningTravelBudget(distance) {
  // Includes walking time; this is separate from A*'s 2-to-5-second search budget.
  return Math.min(30000, Math.max(6000, 5000 + Math.ceil(distance * 500)));
}

async function navigateMiningGoal(bot, goal, signal, { maxMs = 10000, stallMs = 8500 } = {}) {
  return gotoWithGuard(bot, goal, {
    timeoutMs: maxMs,
    timeoutCode: 'MINING_TRAVEL_TIMEOUT',
    timeoutMessage: 'Mining travel budget expired.',
    abortSignal: signal,
    stallMs,
    stallCode: 'MINING_PATH_STALLED',
    stallMessage: 'No progress toward the mining target.',
    checkDigging: true,
  });
}

module.exports = { navigateMiningGoal, miningTravelBudget };
