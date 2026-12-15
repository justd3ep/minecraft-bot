'use strict';

const { Vec3 } = require('vec3');
const { BlueprintEngine, isReplaceableGroundCover, isNaturalSiteObstacle } = require('./blueprint-engine');
const { matchesBlock } = require('../builder/schematic-library');
const { executeStructureEdits } = require('./structure-inspector');
const { clearCreativeTargets } = require('./creative-clear');

function ownZone(data) { return `build_${data.blueprint.name}_${data.origin.x}_${data.origin.y}_${data.origin.z}`.toLowerCase(); }

async function runBlueprint(bot, data, { config, memoryManager, logger, abortSignal, allowedProtectionNames = [], clearMode = 'none', deadlineAt = null, maxPlacements = null } = {}) {
  const origin = new Vec3(data.origin.x, data.origin.y, data.origin.z), blueprint = data.blueprint;
  const ignoreProperties = data.mode === 'survival_best_effort';
  const missing = blueprint.blocks.filter(step => !step.skipPlacement && !matchesBlock(bot.blockAt(origin.offset(step.dx, step.dy, step.dz)), step, { ignoreProperties, placement: true }));
  const materials = BlueprintEngine.checkInventoryMaterials({ blocks: missing }, require('../tools/inventory').summarizeInventory(bot).counts, bot);
  if (!materials.hasAllMaterials && !data.allowPartial) return { ok: false, complete: false, errorCode: 'MISSING_BUILD_MATERIALS', error: 'Materials are missing for the remaining saved project blocks; keep this site and design.', missingMaterials: materials.missing, remainingBlocks: missing.length };
  const area = BlueprintEngine.inspectBuildArea(bot, origin, blueprint, { memoryManager, allowedProtectionNames: [ownZone(data), ...allowedProtectionNames] });
  if (area.protectedConflict || area.hazardCount) return { ok: false, complete: false, errorCode: area.protectedConflict ? 'PROTECTED_AREA_CONFLICT' : 'BUILD_AREA_HAZARD', error: 'Resolve the saved project site conflict; do not select a different build site.', area, remainingBlocks: missing.length };
  for (const step of [...missing, ...(blueprint.air || [])]) {
    const actual = bot.blockAt(origin.offset(step.dx, step.dy, step.dz));
    if (!actual) return { ok: false, complete: false, errorCode: 'CHUNK_NOT_LOADED', error: 'Load the original project site before resuming.', remainingBlocks: missing.length };
    const canAutoClear = clearMode === 'nuke' || (clearMode === 'terrain' && isNaturalSiteObstacle(actual));
    if (!canAutoClear && actual.boundingBox !== 'empty' && !['air', 'cave_air', 'void_air', 'water'].includes(actual.name) && !isReplaceableGroundCover(actual)) {
      return { ok: false, complete: false, errorCode: 'PROJECT_BLOCK_CONFLICT', error: `Saved design is obstructed by ${actual.name} at ${actual.position}.`, remainingBlocks: missing.length };
    }
  }
  return BlueprintEngine.executeBlueprint(bot, origin, blueprint, { config, memoryManager, logger, abortSignal,
    clearMode, deadlineAt, survivalBestEffort: ignoreProperties, maxPlacements: maxPlacements ?? (config?.safety?.projectBatchPlacements || 512) });
}

async function runComponent(bot, component, context) {
  const data = component.data;
  if (component.kind === 'blueprint' || component.kind === 'schematic') return runBlueprint(bot, data, context);
  if (component.kind === 'clear') {
    const targets = [], b = data.bounds;
    for (let y = b.maxY; y >= b.minY; y--) for (let z = b.minZ; z <= b.maxZ; z++) for (let x = b.minX; x <= b.maxX; x++) targets.push(new Vec3(x, y, z));
    return clearCreativeTargets(bot, targets, { ...context, maxBlocks: context.config?.safety?.projectBatchPlacements || 512,
      onlyBlocks: data.onlyBlocks, authorizedStructureBreak: data.authorizedStructureBreak,
      canBreak: block => !data.authorizedStructureBreak && /(?:chest|barrel|furnace|smoker|crafting_table|anvil|_bed|_door|_sign)/.test(block.name) ? { allowed: false, reason: 'Preserved station/fixture' } : { allowed: true } });
  }
  if (component.kind === 'edit') {
    const desired = new Map((data.placeTargets || []).map(p => [`${p.x},${p.y},${p.z}`, p]));
    const clears = (data.clearTargets || []).filter(p => {
      const wanted = desired.get(`${p.x},${p.y},${p.z}`), actual = bot.blockAt(new Vec3(p.x, p.y, p.z));
      return actual?.name === p.expectedName && (!wanted || actual.name !== wanted.block);
    }).map(p => ({ op: 'clear', x: p.x, y: p.y, z: p.z, onlyBlocks: [p.expectedName] }));
    const places = (data.placeTargets || []).filter(p => bot.blockAt(new Vec3(p.x, p.y, p.z))?.name !== p.block)
      .map(p => ({ op: 'place', x: p.x, y: p.y, z: p.z, block: p.block, replaceExisting: p.replaceExisting }));
    if (!clears.length && !places.length) return { ok: true, complete: true, remainingBlocks: 0, failedCount: 0 };
    const result = await executeStructureEdits(bot, { operations: [...clears, ...places], authorizedStructureBreak: data.authorizedStructureBreak }, context);
    const remaining = places.filter(p => bot.blockAt(new Vec3(p.x, p.y, p.z))?.name !== p.block).length + clears.filter(p => bot.blockAt(new Vec3(p.x, p.y, p.z))?.name === p.onlyBlocks[0] && !desired.has(`${p.x},${p.y},${p.z}`)).length;
    return { ...result, complete: result.ok && remaining === 0, remainingBlocks: remaining };
  }
  return { ok: false, complete: false, errorCode: 'UNKNOWN_PROJECT_COMPONENT', error: 'This saved project component cannot be executed.' };
}

module.exports = { runBlueprint, runComponent, ownZone };
