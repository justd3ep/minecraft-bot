'use strict';

// Adapted concepts from oDilan AutoBuild 2.0.1 (user-provided JAR):
// orderedBuildBlocks, tick budget, pauseMissing and matchesPlacedState.
// See docs/autobuild-adaptation.md for the server-mod / Mineflayer boundary.
const { Vec3 } = require('vec3');

function orderBuildBlocks(blocks) {
  return [...blocks].sort((a, b) => {
    const late = s => /(^|_)chain$/.test(s.block) ? 100 : (s.phase || 0);
    return late(a) - late(b) || a.dy - b.dy || a.dz - b.dz ||
      ((a.dz & 1) ? b.dx - a.dx : a.dx - b.dx);
  });
}

function sleep(ms, signal) {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

async function placeWithState(bot, reference, face, step, properties, { abortSignal } = {}) {
  const options = { swingArm: 'right' };
  const facing = properties.facing;
  if (facing && ['north', 'south', 'east', 'west'].includes(facing) && bot.look) {
    // Vanilla stairs, doors and fence gates follow player facing. Most other
    // horizontal blocks (furnaces, chests, floor trapdoors) face the player.
    const same = /_(stairs|door|fence_gate)$/.test(step.block);
    const yaw = { north: 0, south: Math.PI, east: -Math.PI / 2, west: Math.PI / 2 }[facing];
    await bot.look(yaw + (same ? 0 : Math.PI), 0, true);
    // A forced look updates local yaw immediately, but Mineflayer sends the
    // rotation on its next physics tick. Wait before sending use_item_on.
    if (bot.waitForTicks) {
      let timer, onAbort;
      try {
        await Promise.race([
          bot.waitForTicks(1),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(Object.assign(new Error('Rotation was not synchronized before placement.'), { code: 'LOOK_NOT_SYNCHRONIZED' })), 1000);
            onAbort = () => reject(Object.assign(new Error('Placement cancelled.'), { code: 'CANCELLED' }));
            abortSignal?.addEventListener('abort', onAbort, { once: true });
            if (abortSignal?.aborted) onAbort();
          }),
        ]);
      } finally {
        clearTimeout(timer); abortSignal?.removeEventListener('abort', onAbort);
      }
    }
    options.forceLook = 'ignore'; // placeBlock otherwise turns back toward the clicked face.
  }
  const half = properties.half || properties.type;
  if (half === 'top' || half === 'bottom') options.half = half;
  if (abortSignal?.aborted) throw Object.assign(new Error('Placement cancelled.'), { code: 'CANCELLED' });
  if (bot._placeBlockWithOptions) await bot._placeBlockWithOptions(reference, face, options);
  else await bot.placeBlock(reference, face);
}

function snapshotBlock(block) {
  return block ? { name: block.name, properties: { ...(block.getProperties?.() || {}) } } : null;
}

function clickWithinReach(bot, reference, face, reach = 4.5) {
  const eye = bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0);
  const hit = reference.position.plus(new Vec3(0.5, 0.5, 0.5)).plus(face.scaled(0.5));
  return eye.distanceTo(hit) <= reach;
}

module.exports = { orderBuildBlocks, sleep, placeWithState, snapshotBlock, clickWithinReach };
