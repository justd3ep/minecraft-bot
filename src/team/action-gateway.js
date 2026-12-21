'use strict';

const crypto = require('crypto');
const { performance } = require('perf_hooks');
const { AsyncLocalStorage } = require('async_hooks');
const { Vec3 } = require('vec3');
const { canonical, digest, fault, PROTOCOL_VERSION, LEASE_MS, STOP_MARGIN_MS } = require('./protocol');
const { cellKey } = require('./reservations');

// Keep this allowlist narrow. Unknown packets, plugin payloads, slash commands,
// inventory drops, item use, entity interaction, and combat remain disabled.
const PASSIVE_PACKETS = new Set(['keep_alive', 'pong', 'teleport_confirm', 'position', 'position_look', 'look', 'flying',
  'tick_end', 'client_tick_end', 'chunk_batch_received', 'player_loaded', 'settings', 'arm_animation', 'abilities', 'held_item_slot', 'entity_action', 'player_input', 'chat_session_update', 'message_acknowledgement', 'chat_acknowledgement']);
const FACE = [{ x: 0, y: -1, z: 0 }, { x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: -1 }, { x: 0, y: 0, z: 1 }, { x: -1, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }];
const BLOCKED_METHODS = ['activateItem', 'deactivateItem', 'useOn', 'activateEntity', 'activateEntityAt', 'attack', 'toss', 'tossStack', 'consume',
  'fish', 'sleep', 'openContainer', 'openChest', 'openFurnace', 'placeEntity', 'writeBook', 'updateSign'];
const MULTI_OR_DYNAMIC = /(?:_door|_bed|_sapling|_sand|_gravel|_concrete_powder|_anvil)$|^(?:sand|red_sand|gravel|anvil|tnt|fire|soul_fire|water|lava|dragon_egg|pointed_dripstone|wither_rose|sugar_cane|bamboo|cactus|scaffolding|chorus_flower|chorus_plant|tall_grass|large_fern|sunflower|lilac|rose_bush|peony)$/;

class ActionGateway {
  constructor({ identity, world, authorityKey, now = () => performance.now() }) {
    this.identity = { ...identity };
    this.world = { ...world };
    this.publicKey = crypto.createPublicKey(authorityKey);
    this.now = now;
    this.context = new AsyncLocalStorage();
    this.pending = new Set();
    this.seenVersions = new Map();
    this.revoked = new Set();
    this.grantedSlots = new Map();
    this.grantedIdentities = new Map();
    this.createdCells = new Map();
    this.expandedAdapters = false;
    this.statisticsQueue = [];
    this.notices = new Map();
    this.lease = null;
    this.bot = null;
    this.abortController = new AbortController();
    this.abortController.abort();
  }

  get signal() { return this.abortController.signal; }

  acceptLease(envelope, requestStartedAt) {
    const encoded = canonical(envelope?.payload);
    if (!encoded || typeof envelope.signature !== 'string' || !crypto.verify(null, Buffer.from(encoded), this.publicKey, Buffer.from(envelope.signature, 'base64'))) throw fault(403, 'INVALID_LEASE_SIGNATURE', 'Reservation snapshot is not signed by the enrolled boss.');
    // Clone before retaining: callers cannot widen an accepted snapshot later.
    const payload = JSON.parse(encoded);
    if (payload.protocolVersion !== PROTOCOL_VERSION || Object.entries(this.identity).some(([key, value]) => payload[key] !== value) || canonical(payload.world) !== canonical(this.world)) throw fault(403, 'LEASE_CONTEXT_CHANGED', 'Reservation belongs to another authority, session, or world.');
    if (digest(canonical(payload.plan)) !== payload.planHash || !Array.isArray(payload.plan?.operations) || !Array.isArray(payload.plan?.cells)) throw fault(403, 'INVALID_LEASE_PLAN', 'Reservation plan digest is invalid.');
    const duration = payload.expiresAt - payload.serverNow;
    if (!Number.isFinite(requestStartedAt) || requestStartedAt > this.now() || !Number.isFinite(duration) || duration <= STOP_MARGIN_MS || payload.serverNow < payload.issuedAt || payload.expiresAt - payload.issuedAt > LEASE_MS) throw fault(403, 'INVALID_LEASE_TIME', 'Lease timing is invalid.');
    const deadline = requestStartedAt + duration - STOP_MARGIN_MS;
    if (this.now() >= deadline || this.revoked.has(payload.assignmentId) || payload.version <= (this.seenVersions.get(payload.assignmentId) || 0)) throw fault(409, 'STALE_LEASE', 'Delayed, revoked, or replayed reservation snapshot.');
    if (this.lease && (this.lease.assignmentId !== payload.assignmentId || this.lease.epoch !== payload.epoch || this.lease.planHash !== payload.planHash || this.lease.revision !== payload.revision || this.lease.generation !== payload.generation || this.lease.gameMode !== payload.gameMode)) throw fault(409, 'ASSIGNMENT_SWITCH_BLOCKED', 'Stop and drain the current assignment before changing ownership.');
    this.seenVersions.set(payload.assignmentId, payload.version);
    if (!this.lease) this.createdCells.clear();
    this.lease = payload;
    this.deadline = deadline;
    if (this.abortController.signal.aborted) this.abortController = new AbortController();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.revoke('lease deadline reached'), Math.max(1, deadline - this.now()));
    this.timer.unref?.();
    return { assignmentId: payload.assignmentId, epoch: payload.epoch };
  }

  assertCurrent() {
    if (!this.lease || this.signal.aborted) throw fault(403, 'NO_TEAM_ASSIGNMENT', 'No active team reservation authorizes world actions.');
    if (this.now() >= this.deadline) { this.revoke('lease expired'); throw fault(409, 'LEASE_EXPIRED', 'Lease expired; world actions stopped.'); }
    if (this.bot) {
      const mode = this.bot.game?.gameMode;
      const normalized = mode === 1 ? 'creative' : mode === 0 ? 'survival' : mode;
      if (normalized !== this.lease.gameMode || this.bot.game?.dimension !== this.world.dimension || (this.world.version && this.bot.version !== this.world.version)) {
        this.revoke('live Minecraft context changed');
        throw fault(409, 'LEASE_CONTEXT_CHANGED', 'Live dimension, mode, or version changed.');
      }
      if (this.lease.connectionId && this.bot.teamConnectionId !== this.lease.connectionId) throw fault(409, 'LEASE_CONTEXT_CHANGED', 'Minecraft connection identity changed.');
    }
    return this.lease;
  }

  assertAction(op, position) {
    const lease = this.assertCurrent();
    const key = cellKey(position || {});
    let operation = lease.plan.operations.find((entry) => entry.op === op && cellKey(entry) === key);
    if (!operation && this.expandedAdapters && op === 'interact') operation = lease.plan.operations.find((entry) => entry.op === 'place' && /_(?:door|trapdoor|fence_gate)$/.test(entry.block) && cellKey(entry) === key);
    if (!operation && this.expandedAdapters && op === 'clear' && this.createdCells.has(key)) {
      const actual = require('./placement-policy').snapshot(this.bot.blockAt(new Vec3(position.x, position.y, position.z)), position);
      if (canonical(actual) === this.createdCells.get(key)) operation = lease.plan.operations.find((entry) => entry.op === 'place' && entry.allowCorrection && cellKey(entry) === key);
    }
    if (!operation) throw fault(403, 'OUTSIDE_ASSIGNMENT', 'Exact action/cell is not authorized by this assignment.');
    if (op === 'clear' && operation.expectedBlock) {
      const current = this.bot?.blockAt(new Vec3(position.x, position.y, position.z))?.name;
      if (current !== operation.expectedBlock && !['air', 'cave_air', 'void_air'].includes(current)) throw fault(403, 'OWNED_SUPPORT_CHANGED', 'Owned temporary support identity changed.');
    }
    return operation;
  }

  checkStamp(stamp) {
    const lease = this.assertCurrent();
    if (!stamp || stamp.assignmentId !== lease.assignmentId || stamp.epoch !== lease.epoch || stamp.planHash !== lease.planHash) throw fault(403, 'UNSCOPED_MUTATION', 'Mutation did not originate in an authorized operation.');
    return this.assertAction(stamp.op, stamp.target);
  }

  attach(bot) {
    if (this.bot || bot.teamActionGateway) throw new Error('An action gateway is already attached.');
    if (!bot._client || typeof bot._client.write !== 'function') throw new Error('A controllable Minecraft packet boundary is required.');
    this.bot = bot;
    Object.defineProperty(bot, 'teamActionGateway', { value: this });
    const gateway = this;
    const originalWrite = bot._client.write;
    bot._client.write = function (name, data = {}) {
      // No world mutation is possible before play. Install the packet boundary
      // before Mineflayer's built-in plugins receive a spawned bot.
      if (this.state && this.state !== 'play') return originalWrite.call(this, name, data);
      if (PASSIVE_PACKETS.has(name)) return originalWrite.call(this, name, data);
      if (gateway.expandedAdapters && ['chat', 'chat_message'].includes(name) && gateway.notices.get(data.message) > Date.now()) {
        gateway.notices.delete(data.message);
        return originalWrite.call(this, name, data);
      }
      if (gateway.expandedAdapters && name === 'client_command' && (data.payload === 1 || data.actionId === 'request_stats')) {
        gateway.statisticsQueue.push(gateway.nextBarrierEntry || {});
        gateway.nextBarrierEntry = null;
        return originalWrite.call(this, name, data);
      }
      if (gateway.expandedAdapters && name === 'custom_payload' && data.channel === 'minecraft:brand') return originalWrite.call(this, name, data);
      // Cancelling a dig is always permitted, including during revocation.
      if (name === 'block_dig' && data.status === 1) return originalWrite.call(this, name, data);
      const stamp = gateway.context.getStore();
      const operation = gateway.checkStamp(stamp);
      if (gateway.expandedAdapters && name === 'set_creative_slot' && stamp.grant && data.slot === stamp.grant.slot && canonical(data.item) === stamp.grant.encoded) return originalWrite.call(this, name, data);
      if (name === 'block_dig' && stamp.op === 'clear' && [0, 2].includes(data.status) && cellKey(data.location || {}) === cellKey(stamp.target)) return originalWrite.call(this, name, data);
      if (name === 'block_place' && ['place', 'interact'].includes(stamp.op) && cellKey(data.location || {}) === cellKey(stamp.reference)) {
        if (data.hand != null && data.hand !== 0) throw fault(403, 'UNSUPPORTED_OFFHAND', 'Offhand mutations require a separate audited adapter.');
        if (stamp.op === 'place' && data.direction !== stamp.direction) throw fault(403, 'PACKET_TARGET_CHANGED', 'Placement packet face differs from the authorized target.');
        gateway.validateHeld(operation, stamp.op);
        return originalWrite.call(this, name, data);
      }
      throw fault(403, 'TEAM_PACKET_BLOCKED', `World-changing or unaudited packet is disabled: ${name}.`);
    };

    this.installMethods = () => {
    const wrap = (name, describe) => {
      if (typeof bot[name] !== 'function') return;
      if (bot[name]._teamWrapped) return;
      const original = bot[name];
      bot[name] = function (...args) {
        const details = describe(...args);
        const operation = gateway.assertAction(details.op, details.target);
        if (details.op !== 'clear') gateway.validateHeld(operation, details.op);
        const lease = gateway.lease;
        const stamp = { ...details, assignmentId: lease.assignmentId, epoch: lease.epoch, planHash: lease.planHash };
        return gateway.context.run(stamp, () => {
          const promise = Promise.resolve().then(() => { gateway.checkStamp(stamp); return original.apply(this, args); });
          gateway.pending.add(promise);
          promise.then(() => gateway.pending.delete(promise), () => gateway.pending.delete(promise));
          return promise;
        });
      };
      bot[name]._teamWrapped = true;
    };
    wrap('dig', (block) => ({ op: 'clear', target: block?.position }));
    const placement = (reference, face) => {
      const direction = FACE.findIndex((entry) => entry.x === face?.x && entry.y === face?.y && entry.z === face?.z);
      if (direction < 0 || !reference?.position) throw fault(400, 'INVALID_PLACEMENT_FACE', 'Placement requires an adjacent cardinal face.');
      const p = reference.position;
      if (bot.controlState?.sneak !== true) throw fault(403, 'TEAM_SNEAK_REQUIRED', 'Guarded placement must sneak to avoid interacting with its support block.');
      const target = { x: p.x + face.x, y: p.y + face.y, z: p.z + face.z };
      const lease = gateway.assertCurrent();
      if (!lease.plan.cells.some((entry) => cellKey(entry) === cellKey(p))) throw fault(403, 'UNRESERVED_SUPPORT', 'Placement reference is not reserved for this worker.');
      return { op: 'place', target, reference: p, direction };
    };
    wrap('placeBlock', placement);
    wrap('_placeBlockWithOptions', placement);
    wrap('_genericPlace', placement);
    wrap('activateBlock', (block) => {
      if (!(gateway.expandedAdapters ? /_(?:door|trapdoor|fence_gate)$/ : /_(?:trapdoor|fence_gate)$/).test(block?.name || '')) throw fault(403, 'UNSUPPORTED_INTERACTION', 'Only explicitly assigned doors/trapdoors/gates are supported.');
      const operation = gateway.assertAction('interact', block.position);
      if (operation.block !== block.name) throw fault(403, 'INTERACTION_BLOCK_CHANGED', 'Live interaction target differs from the assigned block.');
      if (block.name.endsWith('_door')) {
        const pair = require('./placement-policy').pairPosition(operation);
        if (!gateway.lease.plan.operations.some((entry) => cellKey(entry) === cellKey(pair))) throw fault(403, 'UNRESERVED_AUTOMATIC_CELL', 'Both door halves must be reserved for interaction.');
      }
      return { op: 'interact', target: block.position, reference: block.position };
    });
    for (const name of BLOCKED_METHODS) {
      if (typeof bot[name] === 'function') bot[name] = () => { throw fault(403, 'UNSUPPORTED_TEAM_ACTION', `Team action ${name} has no audited reservation adapter yet.`); };
    }
    if (gateway.expandedAdapters && bot.creative?.setInventorySlot && !bot.creative.setInventorySlot._teamWrapped) {
      const original = bot.creative.setInventorySlot;
      const grant = function (slot, item, ...args) {
        const stamp = gateway.context.getStore();
        const operation = gateway.checkStamp(stamp);
        const current = bot.inventory?.slots?.[slot];
        if (operation.op !== 'place' || bot.game?.gameMode !== 'creative' || !Number.isInteger(slot) || slot < 36 || slot > 44 || item && item.name !== (operation.item || operation.block) || !item && (!current || gateway.grantedSlots.get(slot) !== current.name) || current && gateway.grantedSlots.get(slot) !== current.name) throw fault(403, 'CREATIVE_GRANT_BLOCKED', 'Creative grants require an assigned material and an empty or owned hotbar slot.');
        const Item = require('prismarine-item')(bot.registry);
        if (current && canonical(Item.toNotch(current)) !== gateway.grantedIdentities.get(slot)) throw fault(403, 'CREATIVE_SLOT_CHANGED', 'A previously granted slot changed; player items will not be overwritten.');
        if (item && (item.type !== bot.registry.itemsByName[operation.item || operation.block]?.id || !Number.isInteger(item.count) || item.count < 1 || item.count > (item.stackSize || 64) || item.nbt || item.components?.length)) throw fault(403, 'UNSUPPORTED_ITEM_DATA', 'Only plain catalog materials may be granted.');
        return gateway.context.run({ ...stamp, grant: { slot, encoded: canonical(Item.toNotch(item)) } }, async () => {
          await original.call(this, slot, item, ...args);
          if (item) { gateway.grantedSlots.set(slot, item.name); gateway.grantedIdentities.set(slot, canonical(Item.toNotch(bot.inventory.slots[slot]))); }
          else { gateway.grantedSlots.delete(slot); gateway.grantedIdentities.delete(slot); }
        });
      };
      grant._teamWrapped = true;
      bot.creative.setInventorySlot = grant;
    }
    };
    this.installMethods();
    bot._client.on?.('statistics', () => this.statisticsQueue.shift()?.resolve?.());
    bot.on?.('game', () => { if (this.lease) { try { this.assertCurrent(); } catch { /* already revoked */ } } });
    bot.on?.('end', () => this.revoke('Minecraft disconnected'));
    return this;
  }

  validateHeld(operation, action = operation.op) {
    if (action === 'interact') {
      if (this.bot?.heldItem != null || this.bot?.controlState?.sneak === true) throw fault(403, 'UNSAFE_TEAM_INTERACTION', 'Guarded block interaction requires an empty main hand and no sneaking.');
      return;
    }
    if (operation.op !== 'place') return;
    if (this.bot?.controlState?.sneak !== true) throw fault(403, 'TEAM_SNEAK_REQUIRED', 'Placement sneaking state changed before the packet was sent.');
    const held = this.bot?.heldItem?.name;
    const block = this.bot?.registry?.blocksByName?.[held];
    if (this.expandedAdapters) {
      require('./placement-policy').policy(this.bot.registry, operation.block, operation.properties);
      if (held !== (operation.item || operation.block) || operation.skipPlacement) throw fault(403, 'WRONG_TEAM_ITEM', 'Held item differs from the exact placement operation.');
      if (this.bot.heldItem.nbt || this.bot.heldItem.components?.length) throw fault(403, 'UNSUPPORTED_ITEM_DATA', 'Block-entity/custom item data is not part of the saved design.');
      const pair = require('./placement-policy').pairPosition(operation);
      if (pair && !this.lease.plan.operations.some((entry) => entry.op === 'place' && entry.block === operation.block && cellKey(entry) === cellKey(pair))) throw fault(403, 'UNRESERVED_AUTOMATIC_CELL', 'Door/bed automatic cells must belong to the same atomic assignment.');
      return;
    }
    if (held !== operation.block || !block || block.boundingBox !== 'block' || !Array.isArray(block.states) || block.states.length || Object.keys(operation.properties || {}).length || MULTI_OR_DYNAMIC.test(held) || ['redstone_block', 'sponge', 'wet_sponge'].includes(held)) throw fault(403, 'UNSUPPORTED_TEAM_PLACEMENT', 'Held block differs from the plan or needs an audited state/multi-cell/physics adapter.');
  }

  revoke(reason = 'coordinator authorization lost') {
    const alreadyStopped = !this.lease && this.signal.aborted;
    if (this.lease) { this.revoked.add(this.lease.assignmentId); this.lastStoppedLease = this.lease; }
    this.lease = null;
    this.reason = reason;
    clearTimeout(this.timer);
    this.abortController.abort(reason);
    for (const entry of this.statisticsQueue) entry.reject?.(fault(409, 'BARRIER_CANCELLED', 'Server barrier was cancelled.'));
    if (alreadyStopped) return;
    for (const stop of [() => this.bot?.clearControlStates?.(), () => this.bot?.pathfinder?.stop?.(), () => this.bot?.pvp?.forceStop?.(), () => this.bot?.stopDigging?.()]) {
      try { Promise.resolve(stop()).catch(() => {}); } catch { /* packet fencing remains installed */ }
    }
    try { this.bot?._client?.end?.('Team authorization stopped'); } catch { /* held cells remain quarantined */ }
  }

  async stopAndDrain(timeoutMs = 1000) {
    const lease = this.lease || this.lastStoppedLease;
    this.revoke('assignment stopped');
    let timer;
    const drained = await Promise.race([
      Promise.allSettled([...this.pending]).then(() => true),
      new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
    ]);
    clearTimeout(timer);
    return { assignmentId: lease?.assignmentId, epoch: lease?.epoch, drained };
  }

  enableBuildAdapters() { this.expandedAdapters = true; this.installMethods?.(); }

  async runOperation(operation, callback) {
    const lease = this.assertCurrent();
    this.assertAction(operation.op, operation);
    const stamp = { op: operation.op, target: operation, assignmentId: lease.assignmentId, epoch: lease.epoch, planHash: lease.planHash };
    const pending = this.context.run(stamp, () => Promise.resolve().then(callback));
    this.pending.add(pending);
    pending.then(() => this.pending.delete(pending), () => this.pending.delete(pending));
    return pending;
  }

  finish() {
    if (this.pending.size) throw fault(409, 'OPERATIONS_NOT_DRAINED', 'Pending operations cannot be released.');
    this.assertCurrent();
    this.revoked.add(this.lease.assignmentId);
    this.lastStoppedLease = this.lease;
    this.lease = null;
    this.createdCells.clear();
    this.abortController.abort('assignment finished');
    clearTimeout(this.timer);
    this.bot?.clearControlStates?.();
    return { drained: true };
  }

  async serverBarrier(timeoutMs = 3000) {
    this.assertCurrent();
    let timer;
    try {
      await new Promise((resolve, reject) => {
        // Keep timed-out entries in the ordered queue: a late reply must not
        // acknowledge a newer request. Native creative grants also use stats.
        const entry = { resolve, reject };
        this.nextBarrierEntry = entry;
        timer = setTimeout(() => reject(fault(409, 'SERVER_BARRIER_TIMEOUT', 'Server did not acknowledge the ordered packet barrier.')), timeoutMs);
        this.bot._client.write('client_command', this.bot.supportFeature?.('respawnIsPayload') ? { payload: 1 } : { actionId: 'request_stats' });
      });
      this.assertCurrent();
    } finally { clearTimeout(timer); this.nextBarrierEntry = null; }
  }

  sendNotice(message) {
    const text = `[team] ${String(message).replace(/[\r\n]/g, ' ').slice(0, 160)}`;
    this.notices.set(text, Date.now() + 5000);
    this.bot?.chat?.(text);
  }
}

module.exports = { ActionGateway };
