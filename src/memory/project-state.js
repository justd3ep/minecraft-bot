'use strict';

const crypto = require('crypto');
const { SKILL_GENERATOR_NAMES } = require('../builder/skill-adapter');

const activeComponents = project => (project?.components || []).filter(c => !c.supersededBy);
const pendingComponents = project => activeComponents(project).filter(c => !c.complete);
const ownedZone = data => `build_${data.blueprint.name}_${data.origin.x}_${data.origin.y}_${data.origin.z}`.toLowerCase();
const UNBUILDABLE_ERROR_CODES = new Set(['BLUEPRINT_TOO_LARGE', 'NO_VALID_EDITS', 'UNSUPPORTED_BLOCK_STATES']);

function isUnbuildableComponent(component, maxBuildBlocks = Infinity) {
  if (!component) return false;
  if (UNBUILDABLE_ERROR_CODES.has(component.result?.errorCode)) return true;
  if (Number.isFinite(maxBuildBlocks) && ['blueprint', 'schematic'].includes(component.kind)) {
    const activeCount = (component.data?.blueprint?.blocks || []).filter(b => !b.skipPlacement).length;
    if (activeCount > maxBuildBlocks) return true;
  }
  return false;
}

function editTargetOverlap(a, b) {
  const src = a?.data?.placeTargets;
  const dst = b?.data?.placeTargets;
  if (!src?.length || !dst?.length) return 0;
  const dstKeys = new Set(dst.map(p => `${p.x},${p.y},${p.z}`));
  let hits = 0;
  for (const p of src) {
    if (dstKeys.has(`${p.x},${p.y},${p.z}`)) hits++;
  }
  return hits / src.length;
}

function selectNextComponent(project, { activeComponentId = null, maxBuildBlocks = Infinity } = {}) {
  const pending = pendingComponents(project);
  if (!pending.length) return null;
  const pendingClear = pending.find(c => c.kind === 'clear');
  if (pendingClear) return pendingClear;
  const buildable = c => !isUnbuildableComponent(c, maxBuildBlocks);
  if (activeComponentId) {
    const active = pending.find(c => c.id === activeComponentId && buildable(c));
    if (active) return active;
  }
  const inProgress = [...pending].reverse().find(c => c.result?.status === 'in_progress' && buildable(c));
  if (inProgress) return inProgress;
  return pending.find(buildable) || pending[0];
}

function requestedTemplates(instruction) {
  const text = String(instruction || '').toLowerCase().replace(/watch\s*tower/g, 'tower').replace(/\b(home|cottage)\b/g, 'house');
  return SKILL_GENERATOR_NAMES.filter(name => new RegExp(`\\b${name}s?\\b`).test(text));
}

function componentBounds(component) {
  const data = component.data;
  const points = data.blueprint?.blocks?.map(b => ({ x: data.origin.x + b.dx, y: data.origin.y + b.dy, z: data.origin.z + b.dz })) || data.placeTargets || [];
  if (data.bounds) return data.bounds;
  if (!points.length) return null;
  const result = {};
  for (const axis of ['x', 'y', 'z']) {
    const values = points.map(p => p[axis]);
    result['min' + axis.toUpperCase()] = Math.min(...values);
    result['max' + axis.toUpperCase()] = Math.max(...values);
  }
  return result;
}

function overlapsRetry(a, b) {
  if (!a || !b || a.minY !== b.minY) return false;
  const area = r => (r.maxX - r.minX + 1) * (r.maxZ - r.minZ + 1);
  const intersection = Math.max(0, Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX) + 1) * Math.max(0, Math.min(a.maxZ, b.maxZ) - Math.max(a.minZ, b.minZ) + 1);
  return intersection / Math.min(area(a), area(b)) >= 0.8;
}

const FAILED_BLUEPRINT_ERROR_CODES = new Set(['BUILD_INCOMPLETE', 'PROJECT_BLOCK_CONFLICT']);

function overlapsStructuralEdit(bpBounds, editBounds, minRatio = 0.5) {
  if (!bpBounds || !editBounds) return false;
  if (editBounds.minY > bpBounds.minY + 1 || editBounds.maxY < bpBounds.maxY - 1) return false;
  const area = r => Math.max(1, (r.maxX - r.minX + 1) * (r.maxZ - r.minZ + 1));
  const ix = Math.max(0, Math.min(bpBounds.maxX, editBounds.maxX) - Math.max(bpBounds.minX, editBounds.minX) + 1);
  const iz = Math.max(0, Math.min(bpBounds.maxZ, editBounds.maxZ) - Math.max(bpBounds.minZ, editBounds.minZ) + 1);
  if ((ix * iz) / Math.min(area(bpBounds), area(editBounds)) < minRatio) return false;
  return Math.min(bpBounds.maxY, editBounds.maxY) + 1 >= Math.max(bpBounds.minY, editBounds.minY);
}

function geometryKey(component) {
  const { origin, blueprint } = component.data;
  return crypto.createHash('sha256').update(JSON.stringify({ origin, blocks: blueprint.blocks, air: blueprint.air || [] })).digest('hex');
}

// Old versions appended every retry as more required construction. Retain that
// audit history, but only execute the last overlapping revision of each design.
function reconcileProject(project, { maxBuildBlocks = Infinity } = {}) {
  const components = project.components || [];
  const bounds = new Map(), keys = new Map();
  const getBounds = c => { if (!bounds.has(c)) bounds.set(c, componentBounds(c)); return bounds.get(c); };
  const getKey = c => { if (!keys.has(c)) keys.set(c, geometryKey(c)); return keys.get(c); };
  // Earlier records could mark a whole design superseded by a small upper-story
  // edit. Reopen its lower geometry; later edits still override their own cells.
  for (const current of components) {
    if (!current.supersededBy || !['blueprint', 'schematic'].includes(current.kind) || !FAILED_BLUEPRINT_ERROR_CODES.has(current.result?.errorCode)) continue;
    const later = components.find(c => c.id === current.supersededBy);
    if (later?.kind === 'edit' && !overlapsStructuralEdit(getBounds(current), getBounds(later))) delete current.supersededBy;
  }
  for (let i = components.length - 1; i >= 0; i--) {
    const current = components[i];
    if (current.supersededBy || current.complete) continue;
    for (let j = components.length - 1; j > i; j--) {
      const later = components[j];
      if (later.supersededBy) continue;
      if (isUnbuildableComponent(current, maxBuildBlocks) && !isUnbuildableComponent(later, maxBuildBlocks)) {
        current.supersededBy = later.id; break;
      }
      if (current.kind === 'blueprint' && later.kind === current.kind) {
        const template = current.data.blueprint?.template;
        if (getKey(current) === getKey(later) || (template && template !== 'custom' && template === later.data.blueprint?.template && overlapsRetry(getBounds(current), getBounds(later)))) {
          current.supersededBy = later.id; break;
        }
      }
      if (
        ['blueprint', 'schematic'].includes(current.kind) &&
        FAILED_BLUEPRINT_ERROR_CODES.has(current.result?.errorCode) &&
        later.kind === 'edit' &&
        (later.data?.placeTargets?.length || 0) >= 20
      ) {
        const editBounds = getBounds(later);
        if (editBounds && editBounds.maxY - editBounds.minY >= 2 && overlapsStructuralEdit(getBounds(current), editBounds)) {
          current.supersededBy = later.id; break;
        }
      }
      if (current.kind === 'edit' && later.kind === 'edit' && editTargetOverlap(current, later) >= 0.8) {
        current.supersededBy = later.id; break;
      }
      // A completed clear that removed every cell from a failed edit is evidence
      // that edit was abandoned. Never replay it over the later saved blueprint.
      if (current.kind === 'edit' && later.kind === 'clear' && later.complete && current.data.placeTargets?.length) {
        const b = later.data.bounds;
        if (current.data.placeTargets.every(p => ['x', 'y', 'z'].every(axis => p[axis] >= b['min' + axis.toUpperCase()] && p[axis] <= b['max' + axis.toUpperCase()]))) {
          current.supersededBy = later.id; break;
        }
      }
    }
  }
  return project;
}

function intentScore(project, instruction) {
  const requested = requestedTemplates(instruction);
  const designs = activeComponents(project).filter(c => c.data.blueprint);
  const generated = designs.map(c => c.data.blueprint.template);
  // Custom plans/schematics are intentional designs, not a mismatched generator.
  const custom = designs.some(c => !c.data.blueprint.template || ['custom', 'schematic'].includes(c.data.blueprint.template));
  const matched = requested.filter(name => generated.includes(name)).length;
  const ownIntent = requestedTemplates(project.instruction);
  const customLabels = designs.flatMap(component => requestedTemplates(String(component.data.blueprint.name || '').replace(/[_-]+/g, ' ')));
  if (requested.length && custom && (ownIntent.length || customLabels.length) && !matched &&
      !requested.some(kind => ownIntent.includes(kind) || customLabels.includes(kind))) return -Infinity;
  const mislabeled = ownIntent.length && generated.length && !custom && !ownIntent.some(name => generated.includes(name));
  if (requested.length && generated.length && !custom && !matched) return -Infinity;
  if (mislabeled) return -Infinity;
  const progress = designs.reduce((n, c) => n + Math.max(c.result?.verifiedCount || 0, c.result?.placed || 0), 0);
  return matched * 100 + Math.min(20, Math.log1p(progress) * 3);
}

function isFlatFloorOnlyProject(project, instruction) {
  const text = String(instruction || '');
  const wholeBuilding = /\b(house|home|building|shelter|cottage|tower|castle)\b/i.test(text);
  const floorOnlyReq = /\b(floor|platform|slab|pad)\b/i.test(text) && !wholeBuilding;
  if (!wholeBuilding || floorOnlyReq) return false;
  const active = activeComponents(project).filter(
    c => c.complete && (['blueprint', 'schematic'].includes(c.kind) || (c.kind === 'edit' && c.data.placeTargets?.length))
  );
  if (!active.length || active.some(c => ['blueprint', 'schematic'].includes(c.kind))) return false;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const c of active) {
    for (const p of c.data.placeTargets || []) {
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
  }
  return Number.isFinite(minY) && (maxY - minY) < 2;
}

module.exports = { activeComponents, pendingComponents, ownedZone, componentBounds, reconcileProject, intentScore, requestedTemplates, isUnbuildableComponent, selectNextComponent, isFlatFloorOnlyProject };
