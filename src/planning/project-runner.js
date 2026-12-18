'use strict';

const { Vec3 } = require('vec3');
const { BlueprintEngine, isReplaceableGroundCover, isNaturalSiteObstacle, isFixtureAliasMatch } = require('./blueprint-engine');
const { matchesBlock, parseProperties } = require('../builder/schematic-library');
const { executeStructureEdits } = require('./structure-inspector');
const { clearCreativeTargets } = require('./creative-clear');
const { clearSurvivalTargets } = require('./survival-clear');
const { isCreative } = require('../bot/creative');
const { checkBlockBreakPermission, isNaturalTerrainBlock } = require('../utils/safety');
const { projectTargets } = require('./construction-verifier');

function ownZone(data) { return `build_${data.blueprint.name}_${data.origin.x}_${data.origin.y}_${data.origin.z}`.toLowerCase(); }

function priorProjectBlocks(project) {
  const blocks = new Map();
  const add = (p, name) => { const key = `${p.x},${p.y},${p.z}`; if (!blocks.has(key)) blocks.set(key, new Set()); blocks.get(key).add(name); };
  for (const c of project?.components || []) {
    if (!c.complete && !(c.result?.placed > 0 || c.result?.placedCount > 0 || c.result?.verifiedCount > 0)) continue;
    if (c.data.blueprint && c.data.origin) for (const b of c.data.blueprint.blocks) add({ x: c.data.origin.x + b.dx, y: c.data.origin.y + b.dy, z: c.data.origin.z + b.dz }, b.block);
    for (const p of c.data.placeTargets || []) add(p, p.block);
  }
  return blocks;
}

async function runBlueprint(bot, data, { config, memoryManager, logger, abortSignal, allowedProtectionNames = [], clearMode = 'none', deadlineAt = null, maxPlacements = null, project = null } = {}) {
  const origin = new Vec3(data.origin.x, data.origin.y, data.origin.z), blueprint = data.blueprint;
  const ignoreProperties = !isCreative(bot) && data.mode === 'survival_best_effort';
  const maxBlocks = config?.safety?.maxBuildBlocks || 400;
  if ((blueprint.blocks || []).length > maxBlocks) {
    return { ok: false, complete: false, errorCode: 'BLUEPRINT_TOO_LARGE', error: `Blueprint requires ${blueprint.blocks.length} blocks, exceeding MAX_BUILD_BLOCKS (${maxBlocks}).`, remainingBlocks: blueprint.blocks.length };
  }
  const missing = blueprint.blocks.filter(step => !step.skipPlacement && !matchesBlock(bot.blockAt(origin.offset(step.dx, step.dy, step.dz)), step, { ignoreProperties, placement: true }));
  const materials = BlueprintEngine.checkInventoryMaterials({ blocks: missing }, require('../tools/inventory').summarizeInventory(bot).counts, bot);
  if (!materials.hasAllMaterials && !data.allowPartial) return { ok: false, complete: false, errorCode: 'MISSING_BUILD_MATERIALS', error: 'Materials are missing for the remaining saved project blocks; keep this site and design.', missingMaterials: materials.missing, remainingBlocks: missing.length };
  const area = BlueprintEngine.inspectBuildArea(bot, origin, blueprint, { memoryManager, allowedProtectionNames: [ownZone(data), ...allowedProtectionNames] });
  if (/house|cottage|shelter/.test(blueprint.template || '') && area.solidGroundCount === 0 && !data.allowFloating) return { ok: false, complete: false, errorCode: 'UNSUPPORTED_FOUNDATION', error: 'The house footprint has no supporting ground or foundation. Use the saved ground level or construct its requested supports before building.', area, remainingBlocks: missing.length };
  if (area.protectedConflict || area.hazardCount) return { ok: false, complete: false, errorCode: area.protectedConflict ? 'PROTECTED_AREA_CONFLICT' : 'BUILD_AREA_HAZARD', error: 'Resolve the saved project site conflict; do not select a different build site.', area, remainingBlocks: missing.length };
  const terrainObstructions = [];
  const seenObstructions = new Set();
  const priorBlocks = priorProjectBlocks(project);
  for (const step of [...missing, ...(blueprint.air || [])]) {
    const pos = origin.offset(step.dx, step.dy, step.dz);
    const actual = bot.blockAt(pos);
    if (!actual) return { ok: false, complete: false, errorCode: 'CHUNK_NOT_LOADED', error: 'Load the original project site before resuming.', remainingBlocks: missing.length };
    // A same-material state mismatch is not terrain. Keep it for bounded state
    // correction, rather than clearing/replacing it on every resume.
    if (actual.name === step.block && !['air', 'cave_air', 'void_air'].includes(step.block)) continue;
    if (isFixtureAliasMatch(actual.name, step.block)) continue;
    if (actual.boundingBox !== 'empty' && !['air', 'cave_air', 'void_air', 'water'].includes(actual.name) && !isReplaceableGroundCover(actual)) {
      const priorOwnBlock = priorBlocks.get(`${pos.x},${pos.y},${pos.z}`)?.has(actual.name) && !/(?:chest|barrel|furnace|smoker|crafting_table|anvil|_bed|_sign)$/.test(actual.name);
      const canAutoClear = (clearMode === 'nuke' || ((isCreative(bot) || data.clearNaturalTerrain === true || clearMode === 'terrain') &&
        (isNaturalTerrainBlock(actual.name) || priorOwnBlock))) &&
        checkBlockBreakPermission(bot, actual, config, memoryManager, { allowedProtectionNames: [ownZone(data), ...allowedProtectionNames] }).allowed;
      if (!canAutoClear) {
        return { ok: false, complete: false, errorCode: 'PROJECT_BLOCK_CONFLICT', error: `Saved design is obstructed by ${actual.name} at ${actual.position}.`, remainingBlocks: missing.length };
      }
      const k = `${pos.x},${pos.y},${pos.z}`;
      if (!seenObstructions.has(k)) {
        seenObstructions.add(k);
        terrainObstructions.push(pos);
      }
    }
  }
  if (terrainObstructions.length > 0 && isCreative(bot)) {
    const sweep = await clearCreativeTargets(bot, terrainObstructions, {
      config,
      memoryManager,
      logger,
      abortSignal,
      maxBlocks: config?.safety?.projectBatchPlacements || 512,
      allowedProtectionNames: [ownZone(data), ...allowedProtectionNames],
      durationMs: config?.safety?.creativeClearBatchDurationMs || 120000,
    });
    if (!sweep.complete) {
      if (sweep.status === 'in_progress') {
        return { ok: true, complete: false, status: 'in_progress', pauseReason: 'BATCH_LIMIT', placed: 0, clearedCount: sweep.clearedCount, verifiedCount: 0, remainingBlocks: missing.length };
      }
      return {
        ok: false,
        complete: false,
        errorCode: sweep.errorCode || 'PROJECT_BLOCK_CONFLICT',
        error: sweep.failedSample?.[0] ? `Saved design clearing blocked at (${sweep.failedSample[0].x},${sweep.failedSample[0].y},${sweep.failedSample[0].z}): ${sweep.failedSample[0].reason}` : sweep.error || 'Could not clear terrain obstructions in saved design.',
        remainingBlocks: missing.length,
      };
    }
  }
  const correctionAttempts = new Set(data.stateCorrectionAttempts || []);
  const correctionDeadline = Number.isFinite(deadlineAt) ? deadlineAt : Date.now() + (config?.safety?.buildBatchDurationMs || 120000);
  let correctedStates = 0;
  if (isCreative(bot) && !ignoreProperties) {
    const controllable = new Set(['facing', 'half', 'axis', 'type', 'rotation', 'face', 'hanging', 'orientation']);
    const mismatches = missing.filter(step => {
      const pos = origin.offset(step.dx, step.dy, step.dz), actual = bot.blockAt(pos);
      if (actual?.name !== step.block || !priorBlocks.get(`${pos.x},${pos.y},${pos.z}`)?.has(actual.name)) return false;
      if (/(?:chest|barrel|furnace|smoker|hopper|dispenser|dropper|_shulker_box)$/.test(actual.name)) return false;
      const properties = step.properties || parseProperties(step.rawBlockState), found = actual.getProperties?.() || {};
      const differences = Object.keys(properties).filter(key => String(found[key]) !== String(properties[key]));
      return differences.length > 0 && differences.every(key => controllable.has(key));
    }).map(cell => ({ cell, reason: 'Saved project state mismatch' }));
    if (mismatches.length) {
      const correction = await BlueprintEngine.correctMismatchedStates(bot, origin, mismatches, {
        config, memoryManager, logger, abortSignal, maxCorrections: 4,
        deadlineAt: correctionDeadline, skipKeys: correctionAttempts,
        allowedProtectionNames: [ownZone(data), ...allowedProtectionNames],
      });
      correctedStates = correction.correctedCount;
    }
  }
  const result = await BlueprintEngine.executeBlueprint(bot, origin, blueprint, { config, memoryManager, logger, abortSignal,
    clearMode, deadlineAt: correctionDeadline, survivalBestEffort: ignoreProperties, maxPlacements: maxPlacements ?? (config?.safety?.projectBatchPlacements || 512) });
  return { ...result, correctedStates, stateCorrectionAttempts: [...correctionAttempts] };
}

async function runComponent(bot, component, context) {
  let data = component.data;
  if (component.kind === 'schematic') {
    const unsupported = data.blueprint?.unsupported || [];
    const hasEntities = data.blueprint?.compatibility?.hasEntities ?? (unsupported.includes('entity data') || unsupported.includes('entity or block-entity data'));
    if (hasEntities && !data.allowPartial) return { ok: false, complete: false, errorCode: 'SCHEMATIC_PREFLIGHT_FAILED', error: 'Saved schematic includes non-block entities that player placement cannot reproduce. Explicit allowPartial is needed for a blocks-only build; the original design was retained.' };
  }
  const owned = context.project
    ? projectTargets(context.project, { onlyClearOrCompleted: component.kind === 'clear' })
    : null;
  const isOwned = p => !owned || owned.get(`${p.x},${p.y},${p.z}`)?.componentId === component.id;
  if (owned && data.blueprint && data.origin) data = { ...data, blueprint: { ...data.blueprint,
    blocks: data.blueprint.blocks.filter(b => isOwned({ x: data.origin.x + b.dx, y: data.origin.y + b.dy, z: data.origin.z + b.dz })),
    air: (data.blueprint.air || []).filter(b => isOwned({ x: data.origin.x + b.dx, y: data.origin.y + b.dy, z: data.origin.z + b.dz })) } };
  if (data.blueprint && data.blueprint.blocks.length === 0 && !data.blueprint.air?.length) return { ok: true, complete: true, remainingBlocks: 0, verifiedCount: 0, failedCount: 0 };
  if (component.kind === 'blueprint' || component.kind === 'schematic') return runBlueprint(bot, data, context);
  if (component.kind === 'clear') {
    const targets = [], b = data.bounds;
    for (let y = b.maxY; y >= b.minY; y--) for (let z = b.minZ; z <= b.maxZ; z++) for (let x = b.minX; x <= b.maxX; x++) { const p = new Vec3(x, y, z); if (isOwned(p)) targets.push(p); }
    const clearTargets = isCreative(bot) ? clearCreativeTargets : clearSurvivalTargets;
    return clearTargets(bot, targets, { ...context, maxBlocks: isCreative(bot) ? context.config?.safety?.projectBatchPlacements || 512 : Math.min(32, context.config?.safety?.projectBatchPlacements || 32),
      onlyBlocks: data.onlyBlocks, authorizedStructureBreak: data.authorizedStructureBreak,
      canBreak: block => !data.authorizedStructureBreak && /(?:chest|barrel|furnace|smoker|crafting_table|anvil|_bed|_door|_sign)/.test(block.name) ? { allowed: false, reason: 'Preserved station/fixture' } : { allowed: true } });
  }
  if (component.kind === 'edit') {
    const places = (data.placeTargets || []).filter(isOwned);
    const desired = new Map(places.map(p => [`${p.x},${p.y},${p.z}`, p]));
    const clears = (data.clearTargets || []).filter(p => {
      const wanted = desired.get(`${p.x},${p.y},${p.z}`), actual = bot.blockAt(new Vec3(p.x, p.y, p.z));
      return isOwned(p) && (!wanted || !matchesBlock(actual, { block: wanted.block, properties: { ...(wanted.facing ? { facing: wanted.facing } : {}), ...(wanted.half ? { half: wanted.half } : {}) } }));
    });
    if (!clears.length && !places.length) return { ok: true, complete: true, remainingBlocks: 0, failedCount: 0 };
    const result = await executeStructureEdits(bot, data, { ...context, expandedPlan: { clearTargets: clears, placeTargets: places, stairFlights: data.stairFlights || [], warnings: [] } });
    return { ...result, complete: result.complete === true };
  }
  return { ok: false, complete: false, errorCode: 'UNKNOWN_PROJECT_COMPONENT', error: 'This saved project component cannot be executed.' };
}

module.exports = { runBlueprint, runComponent, ownZone };
