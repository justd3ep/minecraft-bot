'use strict';

const { Vec3 } = require('vec3');
const { canonical, fault } = require('./protocol');
const { cellKey } = require('./reservations');
const { AIR, matches, snapshot, supportOffsets, pairPosition } = require('./placement-policy');

class BatchExecutor {
  constructor({ bot, gateway, config, reach = null, beforeFinish = async () => {} }) {
    this.bot = bot;
    this.gateway = gateway;
    this.config = config;
    this.beforeFinish = beforeFinish;
    this.reach = reach || ((target, options) => require('../bot/creative').reachBuildTarget(bot, target, { ...options, config, timeoutMs: 20000 }));
    this.observeReach = reach || ((target, options) => require('../bot/creative').flyNear(bot, target, { ...options, range: 3, timeoutMs: 20000 }));
  }

  async material(operation) {
    const name = operation.item || operation.block;
    const slots = this.bot.inventory.slots;
    let slot = slots.findIndex((entry, index) => index >= 36 && index <= 44 && entry?.name === name);
    if (slot < 0) {
      slot = Array.from({ length: 9 }, (_, i) => i + 36).find((index) => !slots[index] || this.gateway.grantedSlots.get(index) === slots[index].name);
      if (slot == null) throw fault(409, 'CREATIVE_HOTBAR_FULL', 'Free a hotbar slot; player inventory will not be overwritten.');
      const Item = require('prismarine-item')(this.bot.registry);
      const definition = this.bot.registry.itemsByName[name];
      if (!definition) throw fault(409, 'UNKNOWN_ITEM', `No creative item for ${name}.`);
      await this.bot.creative.setInventorySlot(slot, new Item(definition.id, Math.min(64, definition.stackSize || 64), 0));
    }
    this.bot.setQuickBarSlot(slot - 36);
    if (this.bot.heldItem?.name !== name) throw fault(409, 'MATERIAL_NOT_EQUIPPED', 'Creative material selection was not confirmed.');
  }

  async read(operation) {
    const position = new Vec3(operation.x, operation.y, operation.z);
    if (!this.bot.blockAt(position) || this.bot.entity.position.distanceTo(position) > 24) await this.observeReach(position, { abortSignal: this.gateway.signal });
    return snapshot(this.bot.blockAt(position), position);
  }

  async place(operation) {
    const position = new Vec3(operation.x, operation.y, operation.z);
    const existing = await this.read(operation);
    if (matches(existing, operation, { placement: true })) return;
    if (operation.skipPlacement) throw fault(409, 'AUTOMATIC_PART_MISSING', 'An automatic door/bed half was not created.');
    if (!AIR.has(existing.block)) throw fault(409, 'UNAPPROVED_REPLACEMENT', 'An existing block differs from the design; it will not be silently removed.');
    const pair = pairPosition(operation);
    if (pair && !AIR.has((await this.read(pair)).block)) throw fault(409, 'AUTOMATIC_CELL_BLOCKED', 'An automatic door/bed cell is occupied.');
    await this.material(operation);
    const reference = supportOffsets(operation).map(([x, y, z]) => position.offset(x, y, z)).find((p) =>
      this.gateway.lease.plan.cells.some((cell) => cellKey(cell) === cellKey(p)) && this.bot.blockAt(p)?.boundingBox === 'block');
    if (!reference) throw fault(409, 'NO_RESERVED_SUPPORT', 'No loaded, reserved placement support exists.');
    const face = position.minus(reference);
    await this.reach(position, { referenceBlock: this.bot.blockAt(reference), faceVector: face, abortSignal: this.gateway.signal });
    const { placeWithState } = require('../builder/autobuild-policy');
    let last;
    for (let attempt = 0; attempt < 2; attempt++) {
      this.gateway.assertCurrent();
      if (this.bot.heldItem?.name !== (operation.item || operation.block)) await this.material(operation);
      this.bot.setControlState('sneak', true);
      try { await placeWithState(this.bot, this.bot.blockAt(reference), face, operation, operation.properties, { abortSignal: this.gateway.signal }); }
      catch (error) { last = error; }
      finally { this.bot.setControlState('sneak', false); }
      await this.gateway.serverBarrier();
      let actual = await this.read(operation);
      if (actual.block === operation.block && operation.properties.open != null && actual.properties.open !== operation.properties.open) {
        let empty = Array.from({ length: 9 }, (_, i) => i + 36).find((slot) => !this.bot.inventory.slots[slot]);
        if (empty == null) {
          empty = [...this.gateway.grantedSlots.keys()].find((slot) => this.bot.inventory.slots[slot]?.name === this.gateway.grantedSlots.get(slot));
          if (empty == null) throw fault(409, 'EMPTY_HAND_REQUIRED', 'Free a hotbar slot to adjust a door or shutter.');
          await this.bot.creative.setInventorySlot(empty, null);
        }
        this.bot.setQuickBarSlot(empty - 36);
        this.bot.setControlState('sneak', false);
        await this.bot.activateBlock(this.bot.blockAt(position));
        await this.gateway.serverBarrier();
        actual = await this.read(operation);
      }
      if (matches(actual, operation, { placement: true })) return;
      if (attempt || pair || !operation.allowCorrection || actual.block !== operation.block) break;
      // Only repair the exact new block this operation just placed. The gateway
      // verifies its observed identity and signed correction permission again.
      this.gateway.createdCells.set(cellKey(operation), canonical(actual));
      await this.bot.dig(this.bot.blockAt(position), true);
      await this.gateway.serverBarrier();
    }
    throw fault(409, 'PLACEMENT_NOT_VERIFIED', last?.message || 'Placed block state differs from the saved design.');
  }

  async execute() {
    const lease = this.gateway.assertCurrent();
    let failure = null;
    try {
      if (['inspect', 'verify', 'recover'].includes(lease.kind)) await this.gateway.serverBarrier();
      for (const operation of lease.plan.operations) {
        this.gateway.assertCurrent();
        if (operation.op === 'observe') continue;
        await this.gateway.runOperation(operation, async () => {
          if (operation.op === 'place') return this.place(operation);
          if (operation.op === 'clear') {
            const actual = await this.read(operation);
            if (!AIR.has(actual.block)) {
              if (operation.expectedBlock && actual.block !== operation.expectedBlock) throw fault(409, 'OWNED_SUPPORT_CHANGED', 'A temporary support changed; it will not be removed.');
              const p = new Vec3(operation.x, operation.y, operation.z);
              await this.reach(p, { abortSignal: this.gateway.signal });
              await this.bot.dig(this.bot.blockAt(p), true);
            }
          }
        });
      }
    } catch (error) {
      if (this.gateway.signal.aborted) throw error;
      failure = `${error.code || 'BUILD_BLOCKED'}: ${error.message}`;
    }
    await this.gateway.serverBarrier();
    const observations = [];
    for (const operation of lease.plan.operations) observations.push(await this.read(operation));
    await this.beforeFinish();
    this.gateway.assertCurrent();
    const { drained } = this.gateway.finish();
    return { observations, drained, barrier: true, failure, connectionId: this.bot.teamConnectionId };
  }
}

module.exports = { BatchExecutor };
