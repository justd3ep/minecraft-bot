'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const { once } = require('node:events');
const { Vec3 } = require('vec3');
const { TeamStore } = require('../src/team/store');
const { compileDesign } = require('../src/team/design-store');
const { createTeamServer } = require('../src/team/api');
const { WorkerClient } = require('../src/team/worker-client');
const { TeamWorkerRuntime } = require('../src/team/worker-runtime');
const { ActionGateway } = require('../src/team/action-gateway');
const { BossPlanner } = require('../src/team/boss-planner');
const { ObjectiveIngress } = require('../src/team/objective-ingress');
const { buildConfig } = require('../src/utils/config');
const { cellKey } = require('../src/team/reservations');
const { defaults, matches } = require('../src/team/placement-policy');

const world = { host: 'localhost', port: 25565, dimension: 'overworld', epoch: 'test', version: '1.21.4' };
const token = 'team-construction-enrollment-credential';
const controlToken = 'team-construction-boss-control-secret';
const registry = require('minecraft-data')(world.version);
const logger = { info() {}, warn() {}, error() {} };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class SimulatedWorld {
  constructor() { this.cells = new Map(); this.mutations = []; this.bots = []; }
  get(position) {
    const p = position.floored ? position.floored() : new Vec3(Math.floor(position.x), Math.floor(position.y), Math.floor(position.z));
    const saved = this.cells.get(cellKey(p));
    const name = saved?.block || (p.y <= 0 ? 'stone' : 'air');
    const properties = saved?.properties || defaults(registry, name);
    return { name, type: registry.blocksByName[name].id, boundingBox: registry.blocksByName[name].boundingBox, position: p,
      getProperties: () => ({ ...properties }) };
  }
  set(position, block, properties = {}) { this.cells.set(cellKey(position), { block, properties: { ...defaults(registry, block), ...properties } }); }
  updateConnections() {
    for (const [key, value] of this.cells) if (/_pane$|_fence$/.test(value.block)) {
      const [x, y, z] = key.split(',').map(Number);
      for (const [facing, dx, dz] of [['north', 0, -1], ['south', 0, 1], ['east', 1, 0], ['west', -1, 0]]) value.properties[facing] = String(this.get(new Vec3(x + dx, y, z + dz)).boundingBox === 'block');
    }
  }
  createBot(username) {
    const bot = new EventEmitter(); this.bots.push(bot);
    const client = new EventEmitter(); client.state = 'play';
    bot._client = client; bot.registry = registry; bot.version = world.version;
    bot.game = { gameMode: 'creative', dimension: world.dimension };
    bot.entity = { position: new Vec3(20, 2, 20), yaw: 0, pitch: 0, eyeHeight: 1.62, velocity: new Vec3(0, 0, 0) };
    bot.controlState = { sneak: false }; bot.physics = { gravity: 0.08 };
    bot.inventory = new EventEmitter(); bot.inventory.slots = Array(46).fill(null);
    bot.inventory.items = () => bot.inventory.slots.filter(Boolean);
    bot.quickBarSlot = 0;
    Object.defineProperty(bot, 'heldItem', { get: () => bot.inventory.slots[36 + bot.quickBarSlot] });
    bot.supportFeature = (feature) => registry.supportFeature(feature);
    bot._nextSequence = () => 0;
    bot._setSlot = (slot, item) => { const previous = bot.inventory.slots[slot]; if (item) item.slot = slot; bot.inventory.slots[slot] = item; bot.inventory.emit(`updateSlot:${slot}`, previous, item); };
    bot.setQuickBarSlot = (slot) => { bot.quickBarSlot = slot; client.write('held_item_slot', { slotId: slot }); };
    bot.setControlState = (key, value) => { bot.controlState[key] = value; };
    bot.clearControlStates = () => { bot.controlState.sneak = false; };
    bot.look = async (yaw, pitch) => { bot.entity.yaw = yaw; bot.entity.pitch = pitch; };
    bot.lookAt = async () => {};
    bot.waitForTicks = async () => {};
    bot.swingArm = () => client.write('arm_animation', { hand: 0 });
    bot.blockAt = (position) => { assert.equal(typeof position.floored, 'function', 'Mineflayer blockAt requires a Vec3 position'); return this.get(position); };
    bot.end = () => { if (bot.ended) return; bot.ended = true; bot.emit('end'); client.emit('end'); };
    client.end = bot.end;
    const Item = require('prismarine-item')(registry);
    client.write = (packetName, data) => {
      if (packetName === 'client_command') { setImmediate(() => client.emit('statistics', { entries: [] })); return; }
      if (packetName === 'set_creative_slot') { setImmediate(() => bot._setSlot(data.slot, Item.fromNotch(data.item))); return; }
      if (packetName === 'block_dig' && data.status !== 1) {
        const old = this.get(data.location); this.set(data.location, 'air');
        this.mutations.push({ username, op: 'clear', position: { ...data.location } });
        setImmediate(() => bot.emit(`blockUpdate:${old.position}`, old, this.get(old.position)));
      }
      if (packetName !== 'block_place') return;
      const reference = new Vec3(data.location.x, data.location.y, data.location.z);
      const ref = this.get(reference);
      if (!bot.heldItem) {
        const properties = ref.getProperties(); properties.open = String(properties.open !== 'true');
        this.set(reference, ref.name, properties);
        if (ref.name.endsWith('_door')) this.set(reference.offset(0, properties.half === 'lower' ? 1 : -1, 0), ref.name, { ...properties, half: properties.half === 'lower' ? 'upper' : 'lower' });
        return;
      }
      const vectors = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]];
      const [dx, dy, dz] = vectors[data.direction];
      const target = reference.offset(dx, dy, dz); const old = this.get(target);
      const nameToPlace = bot.heldItem.name;
      const name = nameToPlace; const p = defaults(registry, name);
      const yaw = bot.entity.yaw;
      const directions = ['north', 'east', 'south', 'west'];
      let direction = ((Math.round(-yaw / (Math.PI / 2)) % 4) + 4) % 4;
      if (!/_(?:stairs|door|fence_gate|bed)$/.test(name) && !['campfire', 'soul_campfire'].includes(name)) direction = (direction + 2) % 4;
      if (p.facing) p.facing = directions[direction];
      if (p.axis) p.axis = dx ? 'x' : dz ? 'z' : 'y';
      if (p.hanging != null) p.hanging = String(dy < 0);
      if (p.half && !name.endsWith('_door')) p.half = dy < 0 || !dy && data.cursorY > 0.5 ? 'top' : 'bottom';
      if (p.type === 'bottom' && name.endsWith('_slab')) p.type = dy < 0 || !dy && data.cursorY > 0.5 ? 'top' : 'bottom';
      this.set(target, name, p);
      if (name.endsWith('_door')) this.set(target.offset(0, 1, 0), name, { ...p, half: 'upper' });
      if (name.endsWith('_bed')) {
        const [x, z] = { north: [0, -1], east: [1, 0], south: [0, 1], west: [-1, 0] }[p.facing];
        this.set(target.offset(x, 0, z), name, { ...p, part: 'head' });
      }
      this.updateConnections();
      this.mutations.push({ username, op: 'place', position: { ...target }, block: name });
      setImmediate(() => { bot.emit(`blockUpdate:${reference}`, ref, this.get(reference)); bot.emit(`blockUpdate:${target}`, old, this.get(target)); });
      this.onMutation?.({ bot, username, position: target, block: name });
    };
    // Use Mineflayer's actual creative, generic placement, and placement-ack
    // plugins. Only the network/world and navigation are simulated here.
    require('mineflayer/lib/plugins/creative')(bot);
    require('mineflayer/lib/plugins/generic_place')(bot);
    require('mineflayer/lib/plugins/place_block')(bot);
    bot.dig = async (block) => client.write('block_dig', { status: 0, location: block.position });
    bot.stopDigging = () => client.write('block_dig', { status: 1, location: new Vec3(0, 0, 0) });
    bot.activateBlock = async (block) => client.write('block_place', { location: block.position, direction: 1, hand: 0 });
    setImmediate(() => bot.emit('spawn'));
    return bot;
  }
}

async function setup(t, executionEnabled = true, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'team-construction-'));
  const storeOptions = { teamId: 'builders', world, fingerprint: 'same-code', executionEnabled, ...options };
  let store = new TeamStore(path.join(directory, 'team.db'), storeOptions);
  let server = createTeamServer({ store, enrollmentToken: token, controlToken });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const drivers = [];
  t.after(async () => {
    for (const driver of drivers) driver.disconnect();
    await new Promise((resolve) => server.close(resolve)); store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const simulated = new SimulatedWorld();
  return { get store() { return store; }, url, simulated, async restart() {
    const port = server.address().port;
    await new Promise((resolve) => server.close(resolve)); store.close();
    store = new TeamStore(path.join(directory, 'team.db'), storeOptions);
    server = createTeamServer({ store, enrollmentToken: token, controlToken });
    server.listen(port, '127.0.0.1'); await once(server, 'listening');
  }, async worker({ profile: suppliedProfile, createBotImpl, executorOptions = {} } = {}) {
    const pins = new Map();
    const profile = suppliedProfile || { workerId: crypto.randomUUID(), sessionId: crypto.randomUUID(), workerSecret: crypto.randomBytes(32).toString('hex'), sessionSecret: crypto.randomBytes(32).toString('hex'),
      getPinnedBoss: (key) => pins.get(key), pinBoss: (key, value) => { if (pins.has(key)) assert.equal(pins.get(key), value); pins.set(key, value); } };
    const config = buildConfig({ BOT_ROLE: 'worker', BOSS: '', TEAM_ID: 'builders', TEAM_PROFILE_ID: 'test', TEAM_WORLD_EPOCH: 'test', TEAM_DIMENSION: 'overworld', TEAM_ENROLLMENT_TOKEN: token, TEAM_CONTROL_TOKEN: '',
      COORDINATOR_URL: url, MC_HOST: world.host, MC_PORT: String(world.port), MC_VERSION: world.version });
    const client = new WorkerClient({ config, profile, fingerprint: 'same-code', fetchImpl: (url, options) => {
      const body = JSON.parse(options.body); if ('waitMs' in body) body.waitMs = 0;
      return fetch(url, { ...options, body: JSON.stringify(body) });
    } });
    const registration = await client.register();
    const gateway = new ActionGateway({ identity: client.identity(), world, authorityKey: registration.authorityKey });
    client.attachGateway(gateway);
    const driver = new TeamWorkerRuntime({ client, gateway, config, logger, createBotImpl: createBotImpl || (({ username }) => simulated.createBot(username)), executorOptions: { reach: async () => {}, ...executorOptions } });
    drivers.push(driver);
    return driver;
  } };
}

function cellsInput(projectId, blocks, dimensions) {
  return { projectId, origin: { x: 0, y: 1, z: 0 }, source: { kind: 'cells', blueprint: { dimensions, blocks } } };
}

module.exports = { setup, cellsInput, SimulatedWorld, world, token, controlToken, registry, logger };
