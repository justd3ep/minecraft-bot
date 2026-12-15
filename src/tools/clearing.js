'use strict';

const crypto = require('crypto');
const { Vec3 } = require('vec3');
const { isCreative } = require('../bot/creative');
const { clearCreativeTargets } = require('../planning/creative-clear');
const { normalizeMinecraftName } = require('../utils/validation');
const { projectsFor } = require('../memory/build-projects');

const AXES = ['minX', 'maxX', 'minY', 'maxY', 'minZ', 'maxZ'];
const fixture = name => /(?:chest|barrel|furnace|smoker|crafting_table|anvil|enchanting_table|_bed|_sign|_door)/.test(name);

function createClearingTools({ config, memoryManager, logger }) {
  const projects = projectsFor(memoryManager, config);
  const plans = new Map();
  return [{
    name: 'clear_area', category: 'mining', timeoutMs: 180000,
    description: 'Creative-only rectangular area clearing, including large 50x50 footprints. Provide explicit inclusive bounds and vertical range once. Clears every reachable block around each hover position before moving a short distance. Returns planId and remainingBlocks; resume that SAME planId until complete=true. Does not collect items or clear outside the bounds.',
    parameters: {
      type: 'object',
      properties: {
        ...Object.fromEntries(AXES.map(axis => [axis, { type: 'integer' }])),
        planId: { type: 'string', description: 'Resume the immutable bounds/filter of a previous clear_area call; omit bounds when resuming.' },
        maxBlocks: { type: 'integer', minimum: 1, maximum: 512, default: 512, description: 'Verified removals per batch. Large areas continue under the same planId.' },
        onlyBlocks: { type: 'array', maxItems: 30, items: { type: 'string' }, description: 'Use only for an explicit user-requested material filter. Omit for full area clearing, including ores; all unlisted blocks remain untouched.' },
        authorizedStructureBreak: { type: 'boolean', default: false, description: 'Only true when the user explicitly authorizes clearing structures/stations in this exact region.' },
      },
      anyOf: [{ required: ['planId'] }, { required: AXES }], additionalProperties: false,
    },
    async execute(args, { bot, task, abortSignal }) {
      if (!isCreative(bot)) return { ok: false, errorCode: 'CREATIVE_REQUIRED', error: 'Use survival excavation tools outside creative mode.' };
      let plan = args.planId && plans.get(args.planId);
      if (args.planId) {
        if (AXES.some(axis => args[axis] !== undefined) || args.onlyBlocks !== undefined) return { ok: false, errorCode: 'CLEAR_PLAN_IMMUTABLE', error: 'Resume with planId only; bounds and filters cannot change.' };
        if (!plan || plan.bot !== bot || plan.dimension !== bot.game?.dimension || plan.version !== bot.version) return { ok: false, errorCode: 'INVALID_CLEAR_PLAN', error: 'Create a new clear_area plan with explicit bounds in this world.' };
        if (args.authorizedStructureBreak === true && !plan.authorizedStructureBreak) return { ok: false, errorCode: 'CLEAR_PLAN_IMMUTABLE', error: 'Create a new explicitly authorized plan to change structure permissions.' };
      } else {
        if (!AXES.every(axis => Number.isInteger(args[axis]))) return { ok: false, errorCode: 'INVALID_CLEAR_BOUNDS', error: 'Supply all six integer bounds, including the intended vertical range.' };
        const bounds = Object.fromEntries(AXES.map(axis => [axis, args[axis]]));
        const width = bounds.maxX - bounds.minX + 1, height = bounds.maxY - bounds.minY + 1, length = bounds.maxZ - bounds.minZ + 1;
        const volume = width * height * length, minY = bot.game?.minY ?? -64, worldHeight = bot.game?.height ?? 384;
        const limit = config?.safety?.maxClearVolume || 32768;
        if ([width, height, length].some(n => n < 1 || n > 128) || !Number.isSafeInteger(volume) || volume > limit || bounds.minY < minY || bounds.maxY >= minY + worldHeight) {
          return { ok: false, errorCode: 'CLEAR_AREA_TOO_LARGE', error: `Bounds must be ordered, inside world height, at most 128 per axis and ${limit} cells per plan.` };
        }
        const targets = [];
        for (let y = bounds.maxY; y >= bounds.minY; y--) for (let z = bounds.minZ; z <= bounds.maxZ; z++) {
          for (let i = 0; i < width; i++) targets.push(new Vec3((z - bounds.minZ) % 2 ? bounds.maxX - i : bounds.minX + i, y, z));
        }
        plan = { id: crypto.randomUUID(), bot, bounds, targets, dimension: bot.game?.dimension, version: bot.version,
          onlyBlocks: args.onlyBlocks?.map(normalizeMinecraftName), authorizedStructureBreak: args.authorizedStructureBreak === true, totalCleared: 0 };
        if (plans.size >= 10) plans.delete(plans.keys().next().value);
        plans.set(plan.id, plan);
      }
      const saved = projects?.register(task, bot, 'clear', { bounds: plan.bounds, onlyBlocks: plan.onlyBlocks, authorizedStructureBreak: plan.authorizedStructureBreak });
      const result = await clearCreativeTargets(bot, plan.targets, {
        config, memoryManager, logger, abortSignal, maxBlocks: args.maxBlocks || 512,
        durationMs: config?.safety?.creativeClearBatchDurationMs || 120000,
        authorizedStructureBreak: plan.authorizedStructureBreak, onlyBlocks: plan.onlyBlocks,
        canBreak: block => !plan.authorizedStructureBreak && fixture(block.name) ? { allowed: false, reason: `Preserved station/fixture ${block.name}; explicit structure clearing authorization is required.` } : { allowed: true },
      });
      plan.totalCleared += result.clearedCount || 0;
      if (saved) projects.update(saved.project.id, saved.component.id, result, task);
      if (task) {
        task.progress ||= {}; task.progress.clearAreaPlans ||= {};
        task.progress.clearAreaPlans[plan.id] = { bounds: plan.bounds, complete: result.complete, remainingBlocks: result.remainingBlocks };
      }
      return { ...result, ...(saved ? { projectId: saved.project.id } : {}), planId: plan.id, bounds: plan.bounds, totalCleared: plan.totalCleared,
        hint: result.complete ? result.excludedBlocks > 0 ? `${result.excludedBlocks} other blocks remain inside the bounds because of onlyBlocks. This filtered result does not certify a completely empty area.` : 'All requested cells verified clear.' : result.status === 'in_progress' ? 'Continue clear_area with this same planId; do not select a new site or repeat per-block mine calls.' : 'Resolve the failed coordinates before resuming this plan.' };
    },
  }];
}

module.exports = { createClearingTools };
