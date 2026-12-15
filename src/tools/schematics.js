'use strict';

const fs = require('fs/promises');
const crypto = require('crypto');
const { Vec3 } = require('vec3');
const { LIBRARY, loadSchematic, matchesBlock, AIR } = require('../builder/schematic-library');
const { BlueprintEngine, isReplaceableGroundCover } = require('../planning/blueprint-engine');
const { summarizeInventory } = require('./inventory');
const { isCreative } = require('../bot/creative');
const { projectsFor } = require('../memory/build-projects');
const { clearCreativeTargets } = require('../planning/creative-clear');
const { checkBlockBreakPermission, isNaturalTerrainBlock } = require('../utils/safety');

function inspectPlan(bot, plan, memoryManager, config = null) {
  const missing = [];
  const conflicts = [];
  const terrainConflicts = [];
  const ignoreProperties = plan.mode === 'survival_best_effort';
  const creativeAutoClear = plan.mode === 'creative' && isCreative(bot);
  const ownZonePrefix = `build_${plan.blueprint.name}_${plan.origin.x}_${plan.origin.y}_${plan.origin.z}`;
  for (const cell of [...plan.blueprint.blocks, ...plan.blueprint.air]) {
    const pos = plan.origin.offset(cell.dx, cell.dy, cell.dz);
    const actual = bot.blockAt(pos);
    if (!actual) { conflicts.push({ ...pos, reason: 'Unloaded' }); continue; }
    if (matchesBlock(actual, cell, { ignoreProperties }) || (AIR.has(cell.block) && (AIR.has(actual.name) || isReplaceableGroundCover(actual)))) continue;
    const protection = memoryManager?.isProtectedPosition(pos);
    if (protection?.protected && !String(protection.reason || '').startsWith(ownZonePrefix)) {
      conflicts.push({ ...pos, reason: 'Protected' });
      continue;
    }
    if (!AIR.has(actual.name) && !isReplaceableGroundCover(actual)) {
      if (creativeAutoClear && isNaturalTerrainBlock(actual.name) && checkBlockBreakPermission(bot, actual, config, memoryManager).allowed) {
        terrainConflicts.push(pos);
        if (!cell.skipPlacement) missing.push(cell);
        continue;
      }
      conflicts.push({ ...pos, actual: actual.name, reason: `Occupied by ${actual.name}, expected ${cell.block}` });
      continue;
    }
    if (!cell.skipPlacement) missing.push(cell);
  }
  const area = BlueprintEngine.inspectBuildArea(bot, plan.origin, plan.blueprint, { memoryManager });
  const materials = BlueprintEngine.checkInventoryMaterials({ blocks: missing }, summarizeInventory(bot).counts, bot);
  return { missing, conflicts, terrainConflicts, area, materials };
}

function createSchematicTools({ config, memoryManager, logger }) {
  const projects = projectsFor(memoryManager, config);
  const plans = new Map();
  return [
    { name: 'list_schematics', category: 'building', requiresBot: false,
      description: 'List local WorldEdit .schem building plans with dimensions and recommended survival mode. These use exact coordinates instead of inferred bounding boxes.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute(_args, context) {
        await fs.mkdir(LIBRARY, { recursive: true });
        const files = (await fs.readdir(LIBRARY)).filter((f) => f.endsWith('.schem'));
        const summaries = [];
        const version = context?.bot?.version || '1.21.11';
        const maxBuildBlocks = config?.safety?.maxBuildBlocks || 4000;
        for (const filename of files) {
          try {
            const loaded = await loadSchematic(filename, version);
            const activeBlockCount = (loaded.blocks || []).filter((b) => !b.skipPlacement).length;
            summaries.push({
              filename,
              dimensions: loaded.dimensions,
              blockCount: activeBlockCount,
              maxBuildBlocks,
              exceedsMaxBuildBlocks: activeBlockCount > maxBuildBlocks,
              recommendedMode: loaded.unsupported.length > 0 ? 'survival_best_effort' : 'strict',
            });
          } catch (_err) {
            summaries.push({ filename });
          }
        }
        return { ok: true, files, schematics: summaries };
      } },
    { name: 'inspect_schematic', category: 'building',
      description: 'Load a local .schem at an explicit origin. Automatically uses creative inventory/flight when in creative; previews dimensions, conflicts and material requirements. Returns an immutable planId. In survival, use survival_best_effort for directional designs.',
      parameters: {
        type: 'object',
        properties: {
          filename: { type: 'string' },
          originX: { type: 'integer' },
          originY: { type: 'integer' },
          originZ: { type: 'integer' },
          mode: {
            type: 'string',
            enum: ['auto', 'strict', 'survival_best_effort', 'creative'],
            default: 'auto',
            description: 'auto uses the live game mode. creative selects unlimited items, flies and verifies exact states; strict uses survival constraints; survival_best_effort permits approximate directional states.',
          },
        },
        required: ['filename', 'originX', 'originY', 'originZ'],
        additionalProperties: false,
      },
      async execute(args, { bot, task }) {
        const mode = !args.mode || args.mode === 'auto' ? (isCreative(bot) ? 'creative' : 'strict') : args.mode;
        if (mode === 'creative' && !isCreative(bot)) return { ok: false, errorCode: 'CREATIVE_REQUIRED', error: 'Creative schematic mode requires creative game mode.' };
        const blueprint = await loadSchematic(args.filename, bot.version);
        const maxBuildBlocks = config?.safety?.maxBuildBlocks || 4000;
        const activeBlockCount = (blueprint.blocks || []).filter((b) => !b.skipPlacement).length;
        if (activeBlockCount > maxBuildBlocks) {
          return {
            ok: false,
            errorCode: 'BLUEPRINT_TOO_LARGE',
            error: `Schematic "${args.filename}" requires ${activeBlockCount} blocks, exceeding MAX_BUILD_BLOCKS (${maxBuildBlocks}).`,
          };
        }
        const plan = { blueprint, origin: new Vec3(args.originX, args.originY, args.originZ), dimension: bot.game?.dimension, version: bot.version, mode };
        const saved = projects?.register(task, bot, 'schematic', { origin: plan.origin, blueprint, mode, filename: args.filename, identity: { origin: plan.origin, blueprint } });
        const planId = saved ? `${saved.project.id}:${saved.component.id}` : crypto.randomUUID();
        if (plans.size >= 20) plans.delete(plans.keys().next().value);
        plans.set(planId, plan);
        const report = inspectPlan(bot, plan, memoryManager, config);
        const footprint = Math.max(1, blueprint.dimensions.width * blueprint.dimensions.length);
        const severeAirGap = !isCreative(bot) && report.area.airBelowCount > Math.floor(footprint * 0.15);
        const strictBuildable = !blueprint.unsupported.length && !report.conflicts.length && (isCreative(bot) || report.area.airBelowCount === 0) && report.materials.hasAllMaterials;
        const survivalBestEffortBuildable = !report.conflicts.length && !severeAirGap && report.materials.hasAllMaterials;
        const creativeBuildable = isCreative(bot) && !blueprint.unsupported.includes('entity or block-entity data') && !report.conflicts.length && !report.area.hazardCount && report.materials.hasAllMaterials;
        const hint = mode === 'strict' && blueprint.unsupported.length
          ? 'Re-inspect with mode="survival_best_effort" to build this multi-state schematic in survival.'
          : report.conflicts.length
            ? 'Clear conflicting blocks with edit_structure op="clear" or pick another flat site via find_flat_build_site.'
            : !isCreative(bot) && report.area.airBelowCount > 0
              ? 'Minor ground dips below origin; fill foundation or pick a flatter site via find_flat_build_site.'
              : !report.materials.hasAllMaterials
                ? (isCreative(bot) ? 'Check creative item names and inventory API access; these materials are unavailable in the creative catalog.' : 'Gather missing materials or try a procedural build_blueprint (wooden_house / house / shelter) matching inventory.')
                : null;
        return {
          ok: true,
          planId,
          ...(saved ? { projectId: saved.project.id } : {}),
          mode,
          dimensions: blueprint.dimensions,
          origin: plan.origin,
          unsupported: blueprint.unsupported,
          buildable: mode === 'creative' ? creativeBuildable : mode === 'survival_best_effort' ? survivalBestEffortBuildable : strictBuildable,
          creativeBuildable,
          strictBuildable,
          survivalBestEffortBuildable,
          missingCount: report.missing.length,
          conflictCount: report.conflicts.length,
          conflicts: report.conflicts.slice(0, 15),
          materials: report.materials,
          area: report.area,
          ...(hint ? { hint } : {}),
        };
      } },
    { name: 'build_schematic', category: 'building', timeoutMs: 180000,
      description: 'Execute an inspected immutable schematic plan. Only fills missing planned blocks; never clears or replaces existing blocks. Retry the SAME planId to resume.',
      parameters: {
        type: 'object',
        properties: {
          planId: { type: 'string' },
          allowPartial: { type: 'boolean', default: false, description: 'In survival_best_effort mode, place available materials now instead of failing on missing exotic items.' },
        },
        required: ['planId'],
        additionalProperties: false,
      },
      async execute({ planId, allowPartial = false }, { bot, abortSignal, task }) {
        let plan = plans.get(planId);
        const [projectId, componentId] = planId.split(':');
        const project = projects?.get(projectId), component = project?.components.find(c => c.id === componentId && c.kind === 'schematic');
        if (!plan && component) plan = { ...component.data, origin: new Vec3(component.data.origin.x, component.data.origin.y, component.data.origin.z), dimension: project.dimension, version: project.version };
        if (!plan || plan.version !== bot.version || plan.dimension !== bot.game?.dimension) return { ok: false, errorCode: 'INVALID_BUILD_PLAN', error: 'Inspect the schematic in this world first.' };
        const isBestEffort = plan.mode === 'survival_best_effort';
        const creativePlan = plan.mode === 'creative';
        if (creativePlan && !isCreative(bot)) return { ok: false, errorCode: 'CREATIVE_REQUIRED', error: 'Creative mode ended; re-inspect the plan using survival constraints.' };
        const report = inspectPlan(bot, plan, memoryManager, config);
        const footprint = Math.max(1, plan.blueprint.dimensions.width * plan.blueprint.dimensions.length);
        const severeAirGap = !isCreative(bot) && (report.area.airBelowCount > Math.floor(footprint * 0.15) || report.area.solidGroundCount === 0);
        const missingMaterialsNow = !report.materials.hasAllMaterials && !(isBestEffort && allowPartial);
        if (
          (!isBestEffort && !creativePlan && plan.blueprint.unsupported.length) ||
          (creativePlan && plan.blueprint.unsupported.includes('entity or block-entity data')) ||
          report.conflicts.length ||
          severeAirGap ||
          report.area.hazardCount ||
          missingMaterialsNow
        ) {
          const failureReasons = [];
          if (creativePlan && plan.blueprint.unsupported.includes('entity or block-entity data')) failureReasons.push('entity/block-entity NBT cannot be reproduced by player placement');
          if (!isBestEffort && !creativePlan && plan.blueprint.unsupported.length) {
            failureReasons.push('design uses directional/state blocks (re-inspect with mode="survival_best_effort")');
          }
          if (report.conflicts.length) {
            failureReasons.push(`${report.conflicts.length} site conflict(s): ${report.conflicts.slice(0, 3).map((c) => `(${c.x},${c.y},${c.z}) ${c.reason}`).join('; ')}`);
          }
          if (severeAirGap) {
            failureReasons.push(`${report.area.airBelowCount} air/unloaded foundation gap(s) below origin`);
          }
          if (report.area.hazardCount) {
            failureReasons.push(`${report.area.hazardCount} water/lava/fire hazard(s)`);
          }
          if (missingMaterialsNow) {
            failureReasons.push(`missing materials: ${JSON.stringify(report.materials.missing)}`);
          }
          return {
            ok: false,
            errorCode: 'SCHEMATIC_PREFLIGHT_FAILED',
            error: `No changes made: ${failureReasons.join(' | ')}.`,
            mode: plan.mode,
            unsupported: plan.blueprint.unsupported,
            conflictCount: report.conflicts.length,
            conflicts: report.conflicts.slice(0, 15),
            materials: report.materials,
            area: report.area,
          };
        }
        if (report.terrainConflicts?.length > 0 && creativePlan) {
          const sweep = await clearCreativeTargets(bot, report.terrainConflicts, {
            config,
            memoryManager,
            logger,
            abortSignal,
            maxBlocks: config?.safety?.projectBatchPlacements || 512,
            durationMs: config?.safety?.creativeClearBatchDurationMs || 120000,
          });
          if (!sweep.complete) {
            if (sweep.status === 'in_progress') {
              const outcome = {
                ok: true,
                complete: false,
                status: 'in_progress',
                pauseReason: 'BATCH_LIMIT',
                clearedCount: sweep.clearedCount,
                placed: 0,
                verifiedCount: 0,
                mode: plan.mode,
                planId,
                remainingBlocks: report.missing.length,
              };
              if (component) { projects.update(project.id, component.id, outcome, task); outcome.projectId = project.id; }
              return outcome;
            }
            return {
              ok: false,
              errorCode: sweep.errorCode || 'SCHEMATIC_PREFLIGHT_FAILED',
              error: sweep.failedSample?.[0] ? `Schematic terrain clearing blocked at (${sweep.failedSample[0].x},${sweep.failedSample[0].y},${sweep.failedSample[0].z}): ${sweep.failedSample[0].reason}` : sweep.error || 'Could not clear natural terrain obstructions.',
              mode: plan.mode,
              planId,
            };
          }
        }
        let targetBlocks = report.missing;
        if (isBestEffort && allowPartial && !report.materials.hasAllMaterials) {
          const inv = summarizeInventory(bot).counts;
          targetBlocks = report.missing.filter((step) => {
            const key = step.item || step.block;
            return (inv[key] || 0) > 0;
          });
        }
        const result = await BlueprintEngine.executeBlueprint(
          bot,
          plan.origin,
          { ...plan.blueprint, blocks: targetBlocks },
          { config, memoryManager, logger, abortSignal, survivalBestEffort: isBestEffort }
        );
        const after = inspectPlan(bot, plan, memoryManager, config);
        const partialOk = isBestEffort && allowPartial && result.placed > 0 && after.conflicts.length === 0;
        const complete = result.ok && !after.missing.length && !after.conflicts.length;
        const inProgress = result.ok && result.status === 'in_progress' && !after.conflicts.length;
        const outcome = {
          ...result,
          ok: complete || inProgress || partialOk,
          complete,
          ...(partialOk && after.missing.length ? { errorCode: undefined, partial: true } : {}),
          mode: plan.mode,
          planId,
          remainingBlocks: after.missing.length,
          conflictCount: after.conflicts.length,
          missingMaterials: after.materials.missing,
        };
        if (component) { projects.update(project.id, component.id, outcome, task); outcome.projectId = project.id; }
        return outcome;
      } },
  ];
}

module.exports = { createSchematicTools, inspectPlan };
