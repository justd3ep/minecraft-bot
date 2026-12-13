'use strict';

const { Vec3 } = require('vec3');

/**
 * Port of MiraculixxT/Veinminer (de.miraculixx.veinminer.pattern) traversal strategies:
 * - NormalStrategy: layered 3D connected-vein BFS flood-fill with searchRadius & maxChain
 * - FlatStrategy: expanding concentric square rings on a surface plane
 * - TunnelStrategy: rectangular 3D drill slices along a heading
 * - StairsStrategy: rectangular staircase slices stepping up/down each depth step
 * - Veinmining.veinmine: layer-connectivity check + early gap termination
 */

const SURFACE_NORMALS_OUTWARD = {
  up: new Vec3(0, 1, 0),
  down: new Vec3(0, -1, 0),
  north: new Vec3(0, 0, -1),
  south: new Vec3(0, 0, 1),
  west: new Vec3(-1, 0, 0),
  east: new Vec3(1, 0, 0),
};

function normalizeSurface(surface = 'north') {
  const s = String(surface || 'north').trim().toLowerCase();
  return SURFACE_NORMALS_OUTWARD[s] ? s : 'north';
}

function getSurfaceBasis(surface = 'north') {
  const s = normalizeSurface(surface);
  if (s === 'up' || s === 'down') {
    return { u: new Vec3(1, 0, 0), v: new Vec3(0, 0, 1) };
  }
  if (s === 'north' || s === 'south') {
    return { u: new Vec3(1, 0, 0), v: new Vec3(0, 1, 0) };
  }
  return { u: new Vec3(0, 0, 1), v: new Vec3(0, 1, 0) };
}

function getHeadingVectors(heading = 'north') {
  const h = normalizeSurface(heading);
  const drill = SURFACE_NORMALS_OUTWARD[h].clone();
  const { u, v } = getSurfaceBasis(h);
  return { heading: h, drill, u, v };
}

function posKey(pos) {
  return `${pos.x},${pos.y},${pos.z}`;
}

function clampSearchRadius(searchRadius = 1) {
  const n = Math.floor(Number(searchRadius) || 1);
  return Math.max(1, Math.min(5, n));
}

function centeredOffsets(size) {
  const s = Math.max(1, Math.floor(size));
  const lo = -Math.floor((s - 1) / 2);
  const out = [];
  for (let i = 0; i < s; i++) out.push(lo + i);
  return out;
}

function touchesAny(pos, others, radius) {
  for (const o of others) {
    if (
      Math.abs(pos.x - o.x) <= radius &&
      Math.abs(pos.y - o.y) <= radius &&
      Math.abs(pos.z - o.z) <= radius
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Layered 3D flood fill (MiraculixxT/Veinminer NormalStrategy).
 */
function* normalStrategyLayers({
  origin,
  targetNames = null,
  getBlockName,
  searchRadius = 1,
  maxChain = 64,
}) {
  const radius = clampSearchRadius(searchRadius);
  const cap = Math.max(1, Math.floor(maxChain));
  const targets = targetNames ? new Set(targetNames) : null;

  const start = new Vec3(Math.floor(origin.x), Math.floor(origin.y), Math.floor(origin.z));
  const visited = new Set();
  const queue = [{ pos: start, distance: 0 }];
  let head = 0;
  let currentDistance = 0;
  let currentLayer = [];

  while (head < queue.length && visited.size < cap) {
    const { pos, distance } = queue[head++];
    const key = posKey(pos);
    if (visited.has(key)) continue;
    visited.add(key);

    if (distance !== currentDistance) {
      if (currentLayer.length > 0) yield currentLayer;
      currentLayer = [];
      currentDistance = distance;
    }
    currentLayer.push(pos);

    const nextDist = distance + 1;
    for (let dx = -radius; dx <= radius; dx++) {
      for (let dy = -radius; dy <= radius; dy++) {
        for (let dz = -radius; dz <= radius; dz++) {
          if (dx === 0 && dy === 0 && dz === 0) continue;
          const next = new Vec3(pos.x + dx, pos.y + dy, pos.z + dz);
          if (visited.has(posKey(next))) continue;
          if (targets && targets.size > 0 && typeof getBlockName === 'function') {
            const name = getBlockName(next);
            if (!name || !targets.has(name)) continue;
          }
          queue.push({ pos: next, distance: nextDist });
        }
      }
    }
  }

  if (currentLayer.length > 0) yield currentLayer;
}

/**
 * Expanding concentric square rings on the plane perpendicular to `surface` (FlatStrategy).
 */
function* flatStrategyLayers({
  origin,
  surface = 'up',
  targetNames = null,
  getBlockName = null,
  maxChain = 64,
}) {
  const start = new Vec3(Math.floor(origin.x), Math.floor(origin.y), Math.floor(origin.z));
  const { u, v } = getSurfaceBasis(surface);
  const targets = targetNames ? new Set(targetNames) : null;
  const maxRing = Math.max(1, Math.min(16, Math.ceil(Math.sqrt(maxChain))));

  yield [start];
  for (let ring = 1; ring <= maxRing; ring++) {
    const layer = [];
    for (let du = -ring; du <= ring; du++) {
      for (let dv = -ring; dv <= ring; dv++) {
        if (Math.max(Math.abs(du), Math.abs(dv)) !== ring) continue;
        const next = new Vec3(
          start.x + u.x * du + v.x * dv,
          start.y + u.y * du + v.y * dv,
          start.z + u.z * du + v.z * dv
        );
        if (targets && targets.size > 0 && typeof getBlockName === 'function') {
          const name = getBlockName(next);
          if (!name || !targets.has(name)) continue;
        }
        layer.push(next);
      }
    }
    yield layer;
  }
}

/**
 * Rectangular tunnel / staircase traversal (TunnelStrategy & StairsStrategy).
 */
function* tunnelLikeStrategyLayers({
  origin,
  heading = 'north',
  width = 1,
  height = 2,
  maxChain = 48,
  depthLimit = null,
  stairsStep = 0, // 0 = flat tunnel, -1 = stairs down, +1 = stairs up
  targetNames = null,
  getBlockName = null,
}) {
  const start = new Vec3(Math.floor(origin.x), Math.floor(origin.y), Math.floor(origin.z));
  const { drill, u, v } = getHeadingVectors(heading);
  const w = Math.max(1, Math.min(5, Math.floor(width)));
  const h = Math.max(1, Math.min(5, Math.floor(height)));
  const area = w * h;
  const maxDepth = depthLimit
    ? Math.max(1, Math.floor(depthLimit))
    : Math.max(1, Math.floor(maxChain / area));
  const widthRange = centeredOffsets(w);
  const heightRange = Array.from({ length: h }, (_, i) => i); // 0..h-1 relative to feet Y
  const targets = targetNames ? new Set(targetNames) : null;

  for (let depth = 0; depth < maxDepth; depth++) {
    const layer = [];
    const yStep = depth * stairsStep;
    for (const du of widthRange) {
      for (const dv of heightRange) {
        const next = new Vec3(
          start.x + drill.x * depth + u.x * du + v.x * (dv + yStep),
          start.y + drill.y * depth + u.y * du + v.y * (dv + yStep),
          start.z + drill.z * depth + u.z * du + v.z * (dv + yStep)
        );
        if (targets && targets.size > 0 && typeof getBlockName === 'function') {
          const name = getBlockName(next);
          if (!name || !targets.has(name)) continue;
        }
        layer.push(next);
      }
    }
    yield layer;
  }
}

/**
 * Unified Veinmining entrypoint (MiraculixxT/Veinminer Veinmining.veinmine):
 * Validates layer connectivity within `searchRadius` and stops cleanly on gaps.
 */
function findConnectedVein({
  origin,
  targetNames = null,
  getBlockName,
  searchRadius = 1,
  maxChain = 64,
  maxDepth = 32,
  isEligible = null,
}) {
  const radius = clampSearchRadius(searchRadius);
  const cap = Math.max(1, Math.floor(maxChain));
  const start = new Vec3(Math.floor(origin.x), Math.floor(origin.y), Math.floor(origin.z));

  const visited = new Set();
  const out = [];
  let layerDepth = 0;
  let matchedDepth = 0;
  let prevLayer = [start];

  const layers = normalStrategyLayers({
    origin: start,
    targetNames,
    getBlockName,
    searchRadius: radius,
    maxChain: cap,
  });

  for (const layer of layers) {
    if (visited.size >= cap || layerDepth >= maxDepth) break;
    const matched = [];
    for (const cand of layer) {
      if (visited.size >= cap) break;
      const key = posKey(cand);
      if (visited.has(key)) continue;

      const eligible = typeof isEligible === 'function' ? isEligible(cand) : true;
      if (cand.equals(start)) {
        visited.add(key);
        matched.push(cand);
        if (eligible) out.push({ pos: cand, distance: 0 });
        continue;
      }

      if (!touchesAny(cand, prevLayer, radius)) continue;
      visited.add(key);
      matched.push(cand);
      if (!eligible) continue;
      out.push({ pos: cand, distance: layerDepth });
    }

    if (matched.length > 0) {
      prevLayer = matched;
      matchedDepth = layerDepth;
    } else if (layerDepth - matchedDepth > radius) {
      break;
    }
    layerDepth++;
  }

  return out;
}

module.exports = {
  SURFACE_NORMALS_OUTWARD,
  getSurfaceBasis,
  getHeadingVectors,
  normalStrategyLayers,
  flatStrategyLayers,
  tunnelLikeStrategyLayers,
  findConnectedVein,
};
