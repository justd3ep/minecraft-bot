'use strict';

const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { checkBlockBreakPermission, evaluateSurvivalState } = require('../utils/safety');
const { equipBestToolForBlock } = require('../tools/mining');
const { navigateWithRecovery } = require('../tools/movement');

const isAir = block => block && ['air', 'cave_air', 'void_air'].includes(block.name);

/** Resume only the exact saved clear cells, with Survival tools and ground access. */
async function clearSurvivalTargets(bot, targets, { config, memoryManager, abortSignal,
  onlyBlocks, authorizedStructureBreak = false, allowedProtectionNames = [],
  maxBlocks = 32, durationMs = 35000 } = {}) {
  const mode = bot.game?.gameMode, dimension = bot.game?.dimension;
  const deadline = Date.now() + durationMs;
  const cells = [...new Map(targets.map(p => [`${p.x},${p.y},${p.z}`, new Vec3(p.x, p.y, p.z)])).values()];
  const filter = onlyBlocks?.length ? new Set(onlyBlocks) : null;
  const wanted = block => !filter || filter.has(block?.name);
  let clearedCount = 0, pauseReason = null;
  const failures = [];
  const stop = () => abortSignal?.aborted ? 'CANCELLED' : bot.game?.gameMode !== mode || bot.game?.dimension !== dimension ? 'GAME_MODE_CHANGED'
    : evaluateSurvivalState(bot, config).shouldRetreat ? 'SURVIVAL_EMERGENCY' : Date.now() >= deadline || clearedCount >= maxBlocks ? 'BATCH_LIMIT' : null;
  // Exposed upper cells come first; never tunnel through cells outside the plan.
  cells.sort((a, b) => b.y - a.y || bot.entity.position.distanceTo(a) - bot.entity.position.distanceTo(b));
  for (const p of cells) {
    pauseReason = stop(); if (pauseReason) break;
    const block = bot.blockAt(p);
    if (isAir(block) || (block && !wanted(block))) continue;
    let issue;
    if (!block) issue = 'Chunk not loaded';
    else if (p.equals(bot.entity.position.floored().offset(0, -1, 0))) issue = 'Move off the target before clearing the ground beneath your feet';
    else if (/(?:chest|barrel|furnace|smoker|crafting_table|anvil|_bed|_door|_sign)/.test(block.name) && !authorizedStructureBreak) issue = 'Preserved station/fixture';
    const permission = block && checkBlockBreakPermission(bot, block, config, memoryManager, { authorizedStructureBreak, allowedProtectionNames });
    if (!issue && !permission.allowed) issue = permission.reason;
    if (!issue && [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].some(v => /^(lava|water|flowing_lava|flowing_water)$/.test(bot.blockAt(p.offset(...v))?.name))) issue = 'Adjacent fluid needs safe containment first';
    if (issue) { failures.push({ x: p.x, y: p.y, z: p.z, reason: issue }); continue; }
    try {
      await equipBestToolForBlock(bot, block, { requireHarvest: true });
      if (bot.entity.position.distanceTo(p) > 4.2) {
        const movements = bot.pathfinder?.movements, canDig = movements?.canDig;
        if (movements) movements.canDig = false;
        try { await navigateWithRecovery(bot, new goals.GoalNear(p.x, p.y, p.z, 3), { abortSignal, timeoutMs: Math.min(8000, Math.max(1, deadline - Date.now())) }); }
        finally { if (movements) movements.canDig = canDig; }
      }
      pauseReason = stop(); if (pauseReason) break;
      if (bot.entity.position.distanceTo(p) > 5) throw new Error('No safe ground access to this clear target');
      const current = bot.blockAt(p);
      if (isAir(current) || (current && !wanted(current))) continue;
      if (!current || current.name !== block.name) throw new Error('Clear target changed; inspect the current block before retrying');
      if (p.equals(bot.entity.position.floored().offset(0, -1, 0))) throw new Error('Cannot clear the ground beneath the bot');
      const currentPermission = checkBlockBreakPermission(bot, current, config, memoryManager, { authorizedStructureBreak, allowedProtectionNames });
      if (!currentPermission.allowed) throw new Error(currentPermission.reason);
      const onAbort = () => bot.stopDigging?.();
      abortSignal?.addEventListener('abort', onAbort, { once: true });
      try { await bot.dig(current); }
      finally { abortSignal?.removeEventListener('abort', onAbort); }
      if (!isAir(bot.blockAt(p))) throw new Error('Server did not confirm removal');
      clearedCount++;
    } catch (error) {
      if (stop()) { pauseReason = stop(); break; }
      failures.push({ x: p.x, y: p.y, z: p.z, reason: error.message, code: error.code });
    }
  }
  const remainingBlocks = cells.filter(p => { const block = bot.blockAt(p); return !isAir(block) && (!block || wanted(block)); }).length;
  pauseReason = stop() || pauseReason;
  const complete = remainingBlocks === 0 && !['CANCELLED', 'GAME_MODE_CHANGED'].includes(pauseReason);
  const inProgress = !complete && pauseReason === 'BATCH_LIMIT' && !failures.length;
  return { ok: complete || inProgress, complete, status: complete ? 'complete' : inProgress ? 'in_progress' : 'blocked',
    clearedCount, minedCount: clearedCount, totalTargets: cells.length, verifiedCount: cells.length - remainingBlocks,
    remainingBlocks, failedCount: failures.length, failedSample: failures.slice(0, 6), pauseReason,
    ...(!complete && !inProgress ? { errorCode: pauseReason || failures[0]?.code || 'CLEARING_BLOCKED', error: failures[0]?.reason || 'Saved clearing is incomplete; resolve its Survival access/tool requirements.' } : {}) };
}

module.exports = { clearSurvivalTargets };
