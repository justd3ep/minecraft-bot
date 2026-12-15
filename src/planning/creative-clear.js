'use strict';

const { Vec3 } = require('vec3');
const { isCreative, prepareCreativeBreak, reachBuildTarget, canReachBlock, startCreativeHover, throttleCreativeAction } = require('../bot/creative');
const { checkBlockBreakPermission } = require('../utils/safety');

const air = block => block && ['air', 'cave_air', 'void_air'].includes(block.name);
const key = p => `${p.x},${p.y},${p.z}`;
const bucketKey = p => `${Math.floor(p.x / 8)},${Math.floor(p.y / 8)},${Math.floor(p.z / 8)}`;

/** Clear all reachable neighbours from each hover position before choosing another.
 * Targets remain fixed for the invocation. Never discover targets outside this list.
 */
async function clearCreativeTargets(bot, targets, {
  config, memoryManager, abortSignal, authorizedStructureBreak = false,
  maxBlocks = 512, durationMs = 120000, canBreak = null, onlyBlocks = null,
  moveIntoReach = reachBuildTarget, exposeTarget = null, logger,
  allowedProtectionNames = [],
} = {}) {
  if (!isCreative(bot)) return { ok: false, errorCode: 'CREATIVE_REQUIRED', complete: false, error: 'Area sweeping requires creative mode.' };
  const dimension = bot.game?.dimension, deadline = Date.now() + durationMs;
  const cells = [...new Map(targets.map(p => [key(p), new Vec3(p.x, p.y, p.z)])).values()];
  const filter = onlyBlocks?.length ? new Set(onlyBlocks) : null;
  const pending = new Map(), buckets = new Map(), failures = new Map(), deferred = new Set(), exposedTried = new Set();
  let clearedCount = 0, movementCount = 0, alreadyClear = 0, lastTarget = null, stopReason = null, lastDigAt = 0;
  const matches = block => !filter || filter.has(block?.name);
  const permission = (block, p) => {
    const authorized = typeof authorizedStructureBreak === 'function' ? authorizedStructureBreak(block, p) : authorizedStructureBreak;
    const basic = checkBlockBreakPermission(bot, block, config, memoryManager, { authorizedStructureBreak: authorized, allowedProtectionNames });
    return basic.allowed && canBreak ? canBreak(block, p) : basic;
  };
  const fail = (p, reason) => { failures.set(key(p), { x: p.x, y: p.y, z: p.z, reason }); pending.delete(key(p)); };
  for (const p of cells) {
    const block = bot.blockAt(p);
    if (air(block) || (block && !matches(block))) { alreadyClear++; continue; }
    if (!block) { fail(p, 'Chunk not loaded'); continue; }
    const check = permission(block, p);
    if (!check.allowed) { fail(p, check.reason); continue; }
    pending.set(key(p), p);
    const bk = bucketKey(p);
    if (!buckets.has(bk)) buckets.set(bk, []);
    buckets.get(bk).push(p);
  }
  const reasonToStop = () => abortSignal?.aborted ? 'CANCELLED' : !isCreative(bot) ? 'GAME_MODE_CHANGED'
    : bot.game?.dimension !== dimension ? 'DIMENSION_CHANGED' : clearedCount >= maxBlocks || Date.now() >= deadline ? 'BATCH_LIMIT' : null;
  // Stay airborne even if all initial targets are already in reach; clearing the
  // floor beneath a grounded bot must not make it fall and restart navigation.
  if (pending.size && !reasonToStop()) startCreativeHover(bot);
  while (pending.size) {
    stopReason = reasonToStop(); if (stopReason) break;
    const from = bot.entity.position, base = from.floored();
    let chosen = null, best = Infinity;
    // A spatial index keeps the sweep local in every direction, including above/below.
    for (let x = -1; x <= 1; x++) for (let y = -1; y <= 1; y++) for (let z = -1; z <= 1; z++) {
      for (const p of buckets.get(bucketKey(base.offset(x * 8, y * 8, z * 8))) || []) {
        if (!pending.has(key(p)) || !canReachBlock(bot, p)) continue;
        const score = from.distanceTo(p) + (lastTarget ? lastTarget.distanceTo(p) * 0.2 : 0);
        if (score < best) { chosen = p; best = score; }
      }
    }
    if (!chosen) {
      // Move only after exhausting the blocks reachable from the current station.
      // Peel outer exposed targets before retrying buried inner cells.
      let nearest = null, distance = Infinity, nearestDeferred = null, deferredDist = Infinity;
      for (const p of pending.values()) {
        const d = from.distanceTo(p);
        if (deferred.has(key(p))) {
          if (d < deferredDist) { nearestDeferred = p; deferredDist = d; }
        } else if (d < distance) {
          nearest = p; distance = d;
        }
      }
      const target = nearest || nearestDeferred;
      const targetKey = key(target);
      try {
        await moveIntoReach(bot, target, { config, abortSignal }); movementCount++;
        if (reasonToStop()) { stopReason = reasonToStop(); break; }
        if (!canReachBlock(bot, target)) throw Object.assign(new Error('No visible block within creative breaking reach after movement'), { code: 'BUILD_UNREACHABLE' });
      } catch (err) {
        if (reasonToStop()) { stopReason = reasonToStop(); break; }
        if (pending.size > 1 && !deferred.has(targetKey)) {
          deferred.add(targetKey);
          continue;
        }
        if (typeof exposeTarget === 'function' && !exposedTried.has(targetKey)) {
          exposedTried.add(targetKey);
          const opened = await exposeTarget(bot, target).catch(() => false);
          if (opened) {
            deferred.delete(targetKey);
            continue;
          }
        }
        fail(target, err.message); continue;
      }
      continue;
    }
    const block = bot.blockAt(chosen);
    if (air(block) || (block && !matches(block))) { pending.delete(key(chosen)); continue; }
    if (!block) { fail(chosen, 'Chunk unloaded during clearing'); continue; }
    const check = permission(block, chosen);
    if (!check.allowed) { fail(chosen, check.reason); continue; }
    try {
      await prepareCreativeBreak(bot);
      lastDigAt = await throttleCreativeAction(bot, config, lastDigAt, abortSignal);
      if (reasonToStop()) { stopReason = reasonToStop(); break; }
      const onAbort = () => bot.stopDigging?.();
      abortSignal?.addEventListener('abort', onAbort, { once: true });
      try { await bot.dig(block, true); }
      finally { abortSignal?.removeEventListener('abort', onAbort); }
      let after = bot.blockAt(chosen);
      for (let attempt = 0; attempt < 4 && after?.name === block.name && !reasonToStop(); attempt++) {
        await new Promise(resolve => setTimeout(resolve, 50)); after = bot.blockAt(chosen);
      }
      if (!air(after) && (!after || matches(after))) { fail(chosen, 'Server did not confirm requested block removal'); continue; }
      pending.delete(key(chosen)); clearedCount++; lastTarget = chosen;
      if (clearedCount % 100 === 0) logger?.info?.(`Creative sweep: ${clearedCount} blocks cleared in this batch; ${pending.size} pending.`);
    } catch (err) {
      if (reasonToStop()) { stopReason = reasonToStop(); break; }
      fail(chosen, err.message);
    }
  }
  // Includes gravity updates, blocks restored by the server and work from prior batches.
  let remainingBlocks = 0, excludedBlocks = 0;
  for (const p of cells) {
    const block = bot.blockAt(p);
    if (!air(block) && (!block || matches(block))) remainingBlocks++;
    else if (block && !air(block) && !matches(block)) excludedBlocks++;
  }
  const complete = remainingBlocks === 0 && !['CANCELLED', 'GAME_MODE_CHANGED', 'DIMENSION_CHANGED'].includes(stopReason);
  const inProgress = !complete && stopReason === 'BATCH_LIMIT' && failures.size === 0;
  return {
    ok: complete || inProgress, complete, partial: !complete,
    status: complete ? 'complete' : inProgress ? 'in_progress' : 'blocked',
    clearedCount, minedCount: clearedCount, movementCount, alreadyClear,
    totalTargets: cells.length, verifiedCount: cells.length - remainingBlocks, remainingBlocks,
    scope: filter ? 'filtered' : 'entire_region', excludedBlocks,
    failedCount: failures.size, failedSample: [...failures.values()].slice(0, 6),
    pauseReason: complete ? null : stopReason || 'CLEARING_BLOCKED',
    ...(!complete && !inProgress ? { errorCode: stopReason || 'CLEARING_BLOCKED', error: 'Area is not fully clear; resolve the reported blocker before resuming.' } : {}),
  };
}

module.exports = { clearCreativeTargets };
