'use strict';

const crypto = require('crypto');
const { SKILL_GENERATOR_NAMES } = require('../builder/skill-adapter');

const activeComponents = project => (project?.components || []).filter(c => !c.supersededBy);
const pendingComponents = project => activeComponents(project).filter(c => !c.complete);
const ownedZone = data => `build_${data.blueprint.name}_${data.origin.x}_${data.origin.y}_${data.origin.z}`.toLowerCase();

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

function geometryKey(component) {
  const { origin, blueprint } = component.data;
  return crypto.createHash('sha256').update(JSON.stringify({ origin, blocks: blueprint.blocks, air: blueprint.air || [] })).digest('hex');
}

// Old versions appended every retry as more required construction. Retain that
// audit history, but only execute the last overlapping revision of each design.
function reconcileProject(project) {
  const components = project.components || [];
  const bounds = new Map(), keys = new Map();
  const getBounds = c => { if (!bounds.has(c)) bounds.set(c, componentBounds(c)); return bounds.get(c); };
  const getKey = c => { if (!keys.has(c)) keys.set(c, geometryKey(c)); return keys.get(c); };
  for (let i = components.length - 1; i >= 0; i--) {
    const current = components[i];
    if (current.supersededBy || current.complete) continue;
    for (let j = components.length - 1; j > i; j--) {
      const later = components[j];
      if (later.supersededBy) continue;
      if (current.kind === 'blueprint' && later.kind === current.kind) {
        const template = current.data.blueprint?.template;
        if (getKey(current) === getKey(later) || (template && template !== 'custom' && template === later.data.blueprint?.template && overlapsRetry(getBounds(current), getBounds(later)))) {
          current.supersededBy = later.id; break;
        }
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
  const mislabeled = ownIntent.length && generated.length && !custom && !ownIntent.some(name => generated.includes(name));
  if (requested.length && generated.length && !custom && !matched) return -Infinity;
  if (mislabeled) return -Infinity;
  const progress = designs.reduce((n, c) => n + Math.max(c.result?.verifiedCount || 0, c.result?.placed || 0), 0);
  return matched * 100 + Math.min(20, Math.log1p(progress) * 3);
}

module.exports = { activeComponents, pendingComponents, ownedZone, requestedTemplates, componentBounds, reconcileProject, intentScore };
