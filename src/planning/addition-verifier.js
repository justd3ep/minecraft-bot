'use strict';

const { Vec3 } = require('vec3');
const { expandEditOperations } = require('./structure-inspector');
const { getRequestedAdditions } = require('../ai/objective');

// Keep the intended coordinates across cycles, then read the world again at
// completion. A pre-edit enclosure scan cannot certify a new staircase/floor.
function recordAdditionTargets(task, call, result, bot) {
  if (!bot?.blockAt) return;
  let targets = [];
  if (call.name === 'edit_structure') {
    targets = expandEditOperations(bot, call.arguments?.operations || []).placeTargets;
  } else if (call.name === 'place_block' && call.arguments) {
    const { x, y, z, blockType } = call.arguments;
    targets = [{ x, y, z, block: blockType }];
  } else if (call.name === 'build_blueprint' && result?.origin) {
    targets = task.progress.latestBlueprintTargets || (call.arguments?.blocks || []).map(b => ({
      x: result.origin.x + b.dx, y: result.origin.y + b.dy, z: result.origin.z + b.dz, block: b.block,
    }));
  }
  const map = new Map((task.progress.additionTargets || []).map(p => [`${p.x},${p.y},${p.z}`, p]));
  for (const p of targets) {
    if ([p.x, p.y, p.z].every(Number.isInteger) && p.block) map.set(`${p.x},${p.y},${p.z}`, p);
  }
  // Oversized expectations cannot silently become a verified partial addition.
  if (map.size > 1500) {
    task.progress.additionVerification = { complete: false, error: 'Addition exceeds 1500 target blocks.' };
    task.progress.additionOverflow = true;
    return;
  }
  task.progress.additionTargets = [...map.values()];
}

function verifyAdditions(task, bot) {
  const targets = task.progress?.additionTargets || [];
  const features = {};
  let verifiedCount = 0;
  const cells = new Map();
  for (const p of targets) {
    const block = bot?.blockAt?.(new Vec3(p.x, p.y, p.z));
    if (block && (block.name === p.block || (p.item && block.name === p.item))) {
      verifiedCount++; cells.set(`${p.x},${p.y},${p.z}`, p);
    }
  }
  const planes = new Map();
  for (const p of cells.values()) {
    if (!planes.has(p.y)) planes.set(p.y, []);
    planes.get(p.y).push(p);
  }
  const baseY = task.progress?.additionBaseY;
  const upperFloor = /\b(above|upper|upstairs|first|second|third|another|extra)\b/i.test(task.instruction);
  const floorLevels = [];
  for (const [y, plane] of planes) {
    // Require an actual 2D surface, rather than one block or a stair tread.
    const keys = new Set(plane.map(p => `${p.x},${p.z}`));
    const hasSquare = plane.some(p => keys.has(`${p.x + 1},${p.z}`) &&
      keys.has(`${p.x},${p.z + 1}`) && keys.has(`${p.x + 1},${p.z + 1}`));
    if (hasSquare && (!upperFloor || (Number.isFinite(baseY) && y >= baseY + 2))) floorLevels.push(y);
  }
  if (floorLevels.length) features.floor = true;
  const headroom = p => [1, 2].every(dy => {
    const block = bot?.blockAt?.(new Vec3(p.x, p.y + dy, p.z));
    return block && (['air', 'cave_air', 'void_air'].includes(block.name) || block.boundingBox === 'empty');
  });
  let bestStairLength = 0;
  let stairHeadroomClear = false;
  for (const start of cells.values()) {
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      let length = 0;
      let top;
      for (let i = 0; i < 16; i++) {
        const p = cells.get(`${start.x + dx * i},${start.y + i},${start.z + dz * i}`);
        if (!p || !headroom(p)) break;
        length++; top = p;
      }
      if (length > bestStairLength) bestStairLength = length;
      const needsFloor = getRequestedAdditions(task.instruction).includes('floor');
      const reachesFloor = !needsFloor || floorLevels.some(y => top && y === top.y &&
        [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([ox, oz]) => cells.has(`${top.x + ox},${y},${top.z + oz}`)));
      if (length >= 3 && reachesFloor) {
        features.stairs = true;
        stairHeadroomClear = true;
      }
    }
  }
  const required = getRequestedAdditions(task.instruction);
  const floorVerified = Boolean(features.floor);
  const stairsVerified = Boolean(features.stairs);
  const complete = !task.progress?.additionOverflow && targets.length > 0 && verifiedCount === targets.length &&
    required.every(feature => features[feature]);
  task.progress.additionVerification = {
    complete,
    expectedCount: targets.length,
    verifiedCount,
    features,
    floorVerified,
    stairsVerified,
    floorLevels,
    stairLength: bestStairLength,
    stairHeadroomClear,
  };
  return task.progress.additionVerification;
}

module.exports = { recordAdditionTargets, verifyAdditions };
