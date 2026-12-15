'use strict';

const { stopPathfinder } = require('../bot/plugins');

const movementOwners = new WeakMap();

function acquireMovement(bot, owner = 'task', priority = 50) {
  if (!bot || typeof bot !== 'object') return { acquired: true, owner, preempted: false };
  const current = movementOwners.get(bot);
  if (!current || current.owner === owner) {
    movementOwners.set(bot, { owner, priority, acquiredAt: Date.now() });
    return { acquired: true, owner, preempted: false };
  }
  if (priority > current.priority) {
    try {
      stopPathfinder(bot);
    } catch (_err) {
      // Best-effort preemption stop
    }
    movementOwners.set(bot, { owner, priority, acquiredAt: Date.now() });
    return { acquired: true, owner, preempted: current.owner };
  }
  return { acquired: false, heldBy: current.owner, priority: current.priority };
}

function releaseMovement(bot, owner = 'task') {
  if (!bot || typeof bot !== 'object') return false;
  const current = movementOwners.get(bot);
  if (current && current.owner === owner) {
    movementOwners.delete(bot);
    return true;
  }
  return false;
}

function getMovementOwner(bot) {
  if (!bot || typeof bot !== 'object') return null;
  return movementOwners.get(bot) || null;
}

async function runWithMovementLock(bot, owner, priority, fn) {
  const lock = acquireMovement(bot, owner, priority);
  if (!lock.acquired) {
    const err = new Error(`Movement control is currently held by "${lock.heldBy}".`);
    err.code = 'MOVEMENT_BUSY';
    throw err;
  }
  try {
    return await fn();
  } finally {
    releaseMovement(bot, owner);
  }
}

module.exports = {
  acquireMovement,
  releaseMovement,
  getMovementOwner,
  runWithMovementLock,
};
