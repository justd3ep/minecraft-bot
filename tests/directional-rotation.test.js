'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');
const { toNotchianYaw } = require('mineflayer/lib/conversions');
const { placeWithState } = require('../src/builder/autobuild-policy');

for (const facing of ['north', 'south', 'east', 'west']) {
  test(`directional placement waits for server rotation before ${facing} stairs`, async () => {
    const packets = [];
    let localYaw = 0;
    let serverYaw = 0;
    let placedFacing;
    const bot = {
      entity: { position: new Vec3(0.5, 65, 2.5), yaw: 0 },
      async look(yaw) { localYaw = yaw; packets.push('local-look'); },
      async waitForTicks() { serverYaw = localYaw; packets.push('server-look'); },
      async _placeBlockWithOptions() {
        assert.equal(packets.at(-1), 'server-look');
        packets.push('place');
        const quarter = ((Math.round(toNotchianYaw(serverYaw) / 90) % 4) + 4) % 4;
        placedFacing = ['south', 'west', 'north', 'east'][quarter];
      },
    };
    await placeWithState(bot, { name: 'stone', position: new Vec3(0, 64, 0) },
      new Vec3(0, 1, 0), { block: 'stone_brick_stairs' }, { facing, half: 'bottom' });
    assert.equal(placedFacing, facing);
  });
}

test('cancelled rotation does not place a block', async () => {
  const controller = new AbortController();
  let placed = false;
  const bot = {
    entity: { position: new Vec3(0, 65, 0), yaw: 0 },
    async look() {},
    async waitForTicks() { controller.abort(); },
    async _placeBlockWithOptions() { placed = true; },
  };
  await assert.rejects(placeWithState(bot, { name: 'stone', position: new Vec3(0, 64, 0) },
    new Vec3(0, 1, 0), { block: 'stone_brick_stairs' }, { facing: 'west' },
    { abortSignal: controller.signal }), { code: 'CANCELLED' });
  assert.equal(placed, false);
});
