'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');
const { placementGoal, visibleReference, placeWithState } = require('../src/builder/autobuild-policy');

const target = new Vec3(0, 64, 0);
function scene() {
  const getBlock = position => ({ position, boundingBox: 'block', shapes: [[0,0,0,1,1,1]] });
  return { entity: { position: new Vec3(-2,64,0) }, blockAt: getBlock,
    world: { getBlock, raycast: () => ({ position: target.offset(1,0,0), face: 4 }) } };
}

test('slabs keep vertical supports and click the requested half on visible side faces', async () => {
  for (const type of ['top', 'bottom']) {
    const bot = scene();
    const goal = placementGoal(bot, target, { type }, 'oak_slab');
    assert.deepEqual(goal.facesPos.map(([dir]) => dir.y).filter(Boolean), [type === 'top' ? 1 : -1]);
    const hit = visibleReference(bot, goal);
    assert.ok(hit.referenceBlock.position.plus(hit.faceVector).equals(target));
    let clicked;
    bot._placeBlockWithOptions = async (_, __, options) => { clicked = options.delta; };
    await placeWithState(bot, hit.referenceBlock, hit.faceVector, { block: 'oak_slab' }, { type }, hit.delta);
    assert.equal(clicked.y, type === 'top' ? 0.75 : 0.25);
  }
});

test('horizontal logs require an axis-aligned support and reject obstructed clicks', () => {
  const bot = scene();
  const goal = placementGoal(bot, target, { axis: 'x' }, 'oak_log');
  assert.equal(goal.facesPos.length, 2);
  assert.ok(goal.facesPos.every(([dir]) => Math.abs(dir.x) === 1));
  bot.world.raycast = () => ({ position: target.offset(-2,0,0), face: 4 });
  assert.equal(visibleReference(bot, goal), null);
});
