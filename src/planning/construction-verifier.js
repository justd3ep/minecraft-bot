'use strict';

const { Vec3 } = require('vec3');
const { matchesBlock } = require('../builder/schematic-library');
const { activeComponents, pendingComponents, isFlatFloorOnlyProject } = require('../memory/project-state');
const { checkFixtureSupport } = require('../builder/autobuild-policy');

const air = name => ['air', 'cave_air', 'void_air'].includes(name);
const key = p => `${p.x},${p.y},${p.z}`;

function verificationInstruction(task, project) {
  const original = task?.instruction || project.instruction;
  const command = task?.progress?.command || task?.progress?.resumeRequest;
  return command && command !== original ? `${original}. ${command}` : original;
}

function targetMatches(actual, p, bot) {
  if (p.clear) return Boolean(actual && (air(actual.name) || (p.onlyBlocks?.length && !p.onlyBlocks.includes(actual.name))));
  return matchesBlock(actual, p, { ignoreProperties: p.ignoreProperties }) && checkFixtureSupport(bot, new Vec3(p.x, p.y, p.z), p.block).ok;
}

function projectTargets(project, { onlyClearOrCompleted = false } = {}) {
  const targets = new Map();
  let componentId;
  const put = target => targets.set(key(target), { ...target, componentId });
  const active = activeComponents(project).filter(c => !onlyClearOrCompleted || c.kind === 'clear' || c.complete === true);
  // Site-prep 'clear' components apply first so non-superseded builds/edits
  // retain cell ownership even when clear_area is recorded afterward.
  const ordered = [
    ...active.filter(c => c.kind === 'clear'),
    ...active.filter(c => c.kind !== 'clear'),
  ];
  for (const component of ordered) {
    componentId = component.id;
    const d = component.data;
    if (d.blueprint && d.origin) {
      for (const b of d.blueprint.air || []) put({ x: d.origin.x + b.dx, y: d.origin.y + b.dy, z: d.origin.z + b.dz, clear: true });
      for (const b of d.blueprint.blocks) put({ ...b, x: d.origin.x + b.dx, y: d.origin.y + b.dy, z: d.origin.z + b.dz, ignoreProperties: d.mode === 'survival_best_effort' });
    } else if (component.kind === 'edit') {
      for (const p of d.clearTargets || []) put({ ...p, clear: true });
      for (const p of d.placeTargets || []) {
        put({ ...p, properties: { ...(p.facing ? { facing: p.facing } : {}), ...(p.half ? { half: p.half } : {}) } });
        if (p.block.endsWith('_door')) put({ x: p.x, y: p.y + 1, z: p.z, block: p.block });
      }
    } else if (component.kind === 'clear' && d.bounds) {
      const b = d.bounds;
      for (let y = b.minY; y <= b.maxY; y++) for (let z = b.minZ; z <= b.maxZ; z++) for (let x = b.minX; x <= b.maxX; x++) put({ x, y, z, clear: true, onlyBlocks: d.onlyBlocks });
    }
  }
  return targets;
}

function constructionBounds(project) {
  const cells = [...projectTargets(project).values()].filter(p => !p.clear);
  if (!cells.length) return null;
  const bounds = {};
  for (const axis of ['x', 'y', 'z']) {
    bounds['min' + axis.toUpperCase()] = cells.reduce((min, p) => Math.min(min, p[axis]), Infinity);
    bounds['max' + axis.toUpperCase()] = cells.reduce((max, p) => Math.max(max, p[axis]), -Infinity);
  }
  return bounds;
}

function scanCoversProject(result, project) {
  const needed = constructionBounds(project), b = result?.bounds;
  if (!needed || !b) return true;
  return ['x', 'y', 'z'].every(axis => (b.min?.[axis] ?? b['min' + axis.toUpperCase()]) <= needed['min' + axis.toUpperCase()] && (b.max?.[axis] ?? b['max' + axis.toUpperCase()]) >= needed['max' + axis.toUpperCase()]);
}

// Read live blocks; persisted "complete" flags and a cropped enclosure scan
// cannot establish that every planned wall, window, fixture and opening exists.
function verifyProject(project, bot, { instruction = project.instruction } = {}) {
  const targets = projectTargets(project), failedSample = [], materialCounts = {};
  let missingCount = 0, blockCount = 0, excludedBlocks = 0;
  for (const p of targets.values()) {
    const actual = bot?.blockAt?.(new Vec3(p.x, p.y, p.z));
    const matches = targetMatches(actual, p, bot);
    if (p.clear && p.onlyBlocks?.length && actual && !air(actual.name) && !p.onlyBlocks.includes(actual.name)) excludedBlocks++;
    if (!p.clear) blockCount++;
    if (!matches) {
      missingCount++;
      if (failedSample.length < 8) failedSample.push({ x: p.x, y: p.y, z: p.z, expected: p.clear ? 'air' : p.block, actual: actual?.name || 'unloaded', properties: p.properties || p.rawBlockState || null });
    } else if (!p.clear) materialCounts[p.block] = (materialCounts[p.block] || 0) + 1;
  }
  const bounds = constructionBounds(project), pending = pendingComponents(project).length;
  let issue = missingCount ? `${missingCount} saved target(s) do not match the live world. First blocker: ${JSON.stringify(failedSample[0])}.` : pending ? `${pending} saved component(s) still need execution and verification.` : null;
  if (!issue && excludedBlocks && /\b(?:clear|flatten|excavate)\b/i.test(instruction) && /\b(?:area|region|plot|site|footprint|everything|all)\b/i.test(instruction) && !/\b(?:only|except|preserve|keep)\b/i.test(instruction)) issue = `${excludedBlocks} unlisted blocks remain in the requested area, including any ores excluded by the old filter. Use an unfiltered clearing plan in the same bounds; filtered success is not full area clearance.`;
  const size = String(instruction || '').match(/\b(\d{1,3})\s*[x×]\s*(\d{1,3})\b/i);
  if (!issue && size && bounds) {
    const wanted = [Number(size[1]), Number(size[2])].sort((a, b) => a - b);
    const actual = [bounds.maxX - bounds.minX + 1, bounds.maxZ - bounds.minZ + 1].sort((a, b) => a - b);
    if (wanted.some((n, i) => actual[i] < n)) issue = `Requested footprint ${size[1]}x${size[2]}, but the saved construction spans ${actual[0]}x${actual[1]}. The requested build is unfinished.`;
  }
  if (!issue && isFlatFloorOnlyProject(project, instruction)) issue = 'Only a floor/base is verified; the requested building is unfinished.';
  const furnishings = [
    { word: /\bcrafting[ _]tables?\b/i, name: 'crafting_table', matches: name => name === 'crafting_table' },
    { word: /\bchests?\b/i, name: 'chest', matches: name => /^(?:trapped_|ender_)?chest$/.test(name) },
    { word: /\bfurnaces?\b/i, name: 'furnace', matches: name => /^(?:blast_)?furnace$/.test(name) },
    { word: /\blanterns?\b/i, name: 'lantern', matches: name => /^(?:soul_)?lantern$/.test(name) },
    { word: /\bbeds?\b/i, name: 'bed', matches: name => name.endsWith('_bed') },
  ].map(feature => ({ ...feature, match: String(instruction || '').match(feature.word) })).filter(feature => feature.match);
  if (!issue && furnishings.length && bounds) {
    const counts = Object.fromEntries(furnishings.map(feature => [feature.name, 0]));
    for (let y = bounds.minY; y <= bounds.maxY; y++) for (let z = bounds.minZ; z <= bounds.maxZ; z++) for (let x = bounds.minX; x <= bounds.maxX; x++) {
      const pos = new Vec3(x, y, z), block = bot.blockAt(pos);
      if (!block || !checkFixtureSupport(bot, pos, block.name).ok || block.getProperties?.().part === 'head') continue;
      for (const feature of furnishings) if (feature.matches(block.name)) counts[feature.name]++;
    }
    for (const feature of furnishings) {
      const prefix = String(instruction).slice(0, feature.match.index);
      const requested = Number(prefix.match(/(\d{1,2})\s+(?:(?:interior|hanging|soul)\s+)?$/i)?.[1] || 1);
      if (counts[feature.name] < requested) { issue = `Requested ${requested} ${feature.name}, but only ${counts[feature.name]} supported fixture(s) were found inside the saved build.`; break; }
    }
  }
  const wholeHouse = /\b(?:house|home|cottage|shelter)\b/i.test(instruction || '') && !/\b(?:add|install|decorate|furnish|interior|repair\s+(?:the\s+)?(?:roof|walls?|floor|window|door))\b/i.test(instruction || '');
  if (!issue && wholeHouse && bounds) {
    const width = bounds.maxX - bounds.minX + 1, length = bounds.maxZ - bounds.minZ + 1, height = bounds.maxY - bounds.minY + 1;
    if (width < 3 || length < 3 || height < 3) issue = 'The saved targets do not form a full house with an interior, walls and roof.';
    else if (width <= 36 && length <= 36 && height <= 24) {
      const report = require('./structure-inspector').scanStructureRegion(bot, bounds, { maxLayers: height }).damageReport;
      if (report.unknownBlockCount) issue = 'Part of the saved house is unloaded and cannot be verified.';
      else if (report.unlinkedFloors?.length || report.floatingExteriorDoors?.length) issue = 'The full saved house has inaccessible upper floors or an exterior door opening onto an unsupported drop.';
    }
  }
  return { complete: !issue, issue, targetCount: targets.size, blockCount, verifiedCount: targets.size - missingCount, missingCount, excludedBlocks, pendingComponents: pending, failedSample, bounds, materialCounts };
}

function verificationSummary(verification, { compact = false } = {}) {
  if (!verification.blockCount) return `Verified ${verification.verifiedCount}/${verification.targetCount} saved clearing targets using the requested filters.`;
  const b = verification.bounds;
  const summary = `Verified saved construction at (${b.minX}, ${b.minY}, ${b.minZ}): ${verification.verifiedCount}/${verification.targetCount} live targets match, including ${verification.blockCount} planned blocks.`;
  return compact ? summary : summary + ' Planned block counts: ' + Object.entries(verification.materialCounts || {}).map(([name, count]) => `${count} ${name}`).join(', ') + '.';
}

function reopenChangedComponents(project, bot) {
  const stale = new Set();
  for (const p of projectTargets(project).values()) {
    if (!targetMatches(bot?.blockAt?.(new Vec3(p.x, p.y, p.z)), p, bot)) stale.add(p.componentId);
  }
  let changed = false;
  for (const c of activeComponents(project)) {
    if (c.complete && stale.has(c.id)) { c.complete = false; c.result = { ...c.result, complete: false, errorCode: 'PROJECT_STATE_CHANGED' }; changed = true; }
  }
  return changed;
}

function refreshProjectVerification(task, bot, memoryManager) {
  const id = task?.progress?.projectId;
  if (!id || !memoryManager?.projects) return null;
  const project = memoryManager.projects.get(id);
  const result = project ? verifyProject(project, bot, { instruction: verificationInstruction(task, project) }) : { complete: false, issue: 'The selected saved project is not available in the current world.' };
  task.progress.projectWorldVerification = result;
  if (!result.complete) task.progress.buildVerification = null;
  else if (result.blockCount > 0) task.progress.buildVerification = { projectId: id, method: 'live_project_targets', verifiedCount: result.verifiedCount, totalPlanned: result.targetCount, bounds: result.bounds };
  return result;
}

function claimsCompletion(message) {
  const text = String(message || '').replace(/\b(?:not|isn['’]?t|aren['’]?t|never)\s+(?:(?:yet|fully)\s+)?(?:complete|done|finished|verified|intact)\b/gi, '');
  return /\b(?:complete[ds]?|finished|done|built|verified|intact)\b|100\s*%/i.test(text);
}

module.exports = { projectTargets, constructionBounds, scanCoversProject, verifyProject, refreshProjectVerification, reopenChangedComponents, claimsCompletion, verificationSummary, verificationInstruction };
