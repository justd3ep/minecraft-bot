'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Vec3 } = require('vec3');
const { buildConfig } = require('../src/utils/config');
const { rememberPlayer, resolvePlayerTarget, attachPlayerTracking, describePlayerTracking, waitForPlayerTarget } = require('../src/bot/player-tracker');
const { createMovementTools, navigateWithRecovery } = require('../src/tools/movement');
const { ChatHandler } = require('../src/chat/chat-handler');

function fixture(t) {
  const config = buildConfig({ TOOL_EXECUTION_TIMEOUT_MS: '5000' });
  const bot = Object.assign(new EventEmitter(), { entity: { id: 1, position: new Vec3(0, 64, 0), yaw: 0 },
    game: { gameMode: 'survival', dimension: 'overworld' }, players: {}, entities: {},
    blockAt: p => ({ name: 'air', position: p, boundingBox: 'empty' }), setControlState() {}, clearControlStates() {} });
  const legs = [];
  bot.pathfinder = { isMoving: () => false, setGoal(goal) {
    if (!goal) return;
    legs.push(goal);
    if (goal.entity) return;
    queueMicrotask(() => {
      bot.entity.position = new Vec3(goal.x, goal.y ?? 64, goal.z);
      bot.afterLeg?.(legs.length);
      bot.emit('goal_reached');
    });
  } };
  const tool = createMovementTools({ config }).find(t => t.name === 'follow_player');
  t.after(() => bot.emit('end'));
  return { bot, config, legs, tool };
}

test('come finds a player behind the bot even when the tab-list entity link is missing', async t => {
  const f = fixture(t);
  f.bot.players.Owner = { username: 'Owner', uuid: 'owner-uuid' };
  f.bot.entities[2] = { id: 2, username: 'Owner', uuid: 'owner-uuid', position: new Vec3(-24, 64, -20) };
  const result = await f.tool.execute({ username: 'owner', comeOnce: true }, { bot: f.bot });
  assert.equal(result.ok, true);
  assert.ok(result.distanceFromPlayer <= 2.85);
});

test('recent lost tracking is approached in bounded legs and reacquired from incoming entity data', async t => {
  const f = fixture(t);
  f.bot.players.Owner = { username: 'Owner', uuid: 'owner-uuid' };
  rememberPlayer(f.bot, 'Owner', new Vec3(96, 64, 0));
  f.bot.afterLeg = () => { f.bot.entities[2] = { id: 2, uuid: 'owner-uuid', position: new Vec3(96, 64, 0) }; };
  const result = await f.tool.execute({ username: 'Owner', comeOnce: true }, { bot: f.bot });
  assert.equal(result.ok, true);
  assert.equal(f.legs.length, 3);
  assert.deepEqual(f.legs.map(g => g.x), [32, 64, 96]);
});

test('come replans to a moving player instead of reporting arrival at their old position', async t => {
  const f = fixture(t);
  const player = { id: 2, username: 'Owner', position: new Vec3(12, 64, 0) };
  f.bot.players.Owner = { username: 'Owner', entity: player };
  f.bot.afterLeg = n => { if (n === 1) player.position = new Vec3(28, 64, 0); };
  const result = await f.tool.execute({ username: 'Owner', comeOnce: true }, { bot: f.bot });
  assert.equal(result.ok, true);
  assert.equal(f.legs.length, 2);
  assert.equal(f.bot.entity.position.x, 28);
});

test('reaching an old position without reacquiring the player is not reported as success', async t => {
  const f = fixture(t);
  f.bot.players.Owner = { username: 'Owner' };
  rememberPlayer(f.bot, 'Owner', new Vec3(16, 64, 0));
  const result = await f.tool.execute({ username: 'Owner', comeOnce: true }, { bot: f.bot });
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'PLAYER_NOT_REACQUIRED');
});

test('unknown, old-world, and stale positions never cause blind travel', async t => {
  const f = fixture(t);
  let result = await f.tool.execute({ username: 'Owner', comeOnce: true }, { bot: f.bot });
  assert.equal(result.errorCode, 'PLAYER_LOCATION_UNKNOWN');
  rememberPlayer(f.bot, 'Owner', new Vec3(40, 64, 0), Date.now() - 130000);
  result = await f.tool.execute({ username: 'Owner', comeOnce: true }, { bot: f.bot });
  assert.equal(result.ok, false);
  rememberPlayer(f.bot, 'Owner', new Vec3(40, 64, 0));
  f.bot.game.dimension = 'the_nether'; f.bot.emit('game');
  result = await f.tool.execute({ username: 'Owner', comeOnce: true }, { bot: f.bot });
  assert.equal(result.ok, false);
  assert.equal(f.legs.length, 0);
});

test('player movement is recorded locally and leaving the server invalidates navigation', t => {
  const f = fixture(t);
  attachPlayerTracking(f.bot);
  const player = { id: 2, username: 'Owner', position: new Vec3(20, 64, 0) };
  f.bot.emit('entityMoved', player);
  assert.equal(resolvePlayerTarget(f.bot, 'Owner').position.x, 20);
  f.bot.emit('playerLeft', { username: 'Owner' });
  assert.equal(resolvePlayerTarget(f.bot, 'Owner').reason, 'offline');
});

test('continuous follow tracks its owner and stops on a mode switch', async t => {
  const f = fixture(t);
  f.bot.players.Owner = { username: 'Owner', entity: { id: 2, position: new Vec3(5, 64, 0) } };
  const result = await f.tool.execute({ username: 'Owner' }, { bot: f.bot });
  assert.equal(result.mode, 'following');
  assert.equal(f.bot._followingPlayerName, 'Owner');
  f.bot.game.gameMode = 'creative'; f.bot.emit('game');
  assert.equal(f.bot._followingPlayerName, null);
});

test('an exhausted path search reports its actual timeout without waiting for the whole task deadline', async t => {
  const f = fixture(t);
  f.bot.pathfinder.setGoal = goal => { if (goal) queueMicrotask(() => f.bot.emit('path_update', { status: 'timeout' })); };
  await assert.rejects(navigateWithRecovery(f.bot, {}), { code: 'PATH_SEARCH_TIMEOUT' });
});

test('move_to declines a high log coordinate without starting a route', async t => {
  const f = fixture(t);
  f.bot.entity.position = new Vec3(-10, 42, 36);
  f.bot.blockAt = pos => ({ name: 'birch_log', position: pos, boundingBox: 'block' });
  const moveTo = createMovementTools({ config: f.config }).find(tool => tool.name === 'move_to');
  const result = await moveTo.execute({ x: -11, y: 75, z: 35, range: 3 }, { bot: f.bot });
  assert.equal(result.errorCode, 'ELEVATED_WOOD_TARGET');
  assert.equal(f.legs.length, 0);
});

test('walking to a built step disables terrain edits and restores movement settings after failure', async t => {
  const f = fixture(t);
  const original = { canDig: true, allow1by1towers: true, scafoldingBlocks: [1] };
  f.bot.pathfinder.movements = original;
  f.bot.pathfinder.setMovements = movements => { f.bot.pathfinder.movements = movements; };
  f.bot.afterLeg = () => {
    const active = f.bot.pathfinder.movements;
    assert.equal(active.canDig, false);
    assert.equal(active.allow1by1towers, false);
    assert.deepEqual(active.scafoldingBlocks, []);
  };
  const moveTo = createMovementTools({ config: f.config }).find(tool => tool.name === 'move_to');
  const step = { x: 1, y: 65, z: 0, range: 0.5, walkOnly: true };
  const result = await moveTo.execute(step, { bot: f.bot });
  assert.deepEqual(result.arrivedAt, { x: 1, y: 65, z: 0 });
  assert.equal(f.bot.pathfinder.movements, original);

  f.bot.afterLeg = () => { f.bot.entity.position.y--; };
  const missed = await moveTo.execute(step, { bot: f.bot });
  assert.equal(missed.errorCode, 'FOOTHOLD_NOT_REACHED');
  assert.equal(f.bot.pathfinder.movements, original);

  f.bot.pathfinder.setGoal = goal => {
    if (goal) queueMicrotask(() => f.bot.emit('path_update', { status: 'noPath' }));
  };
  await assert.rejects(moveTo.execute(step, { bot: f.bot }), { code: 'NO_PATH' });
  assert.equal(f.bot.pathfinder.movements, original);
});

test('a player entity left over during dimension transition is not used as a new-world position', t => {
  const f = fixture(t);
  const entity = { id: 2, username: 'Owner', position: new Vec3(20, 64, 0) };
  f.bot.players.Owner = { username: 'Owner', entity };
  assert.equal(resolvePlayerTarget(f.bot, 'Owner').live, true);
  f.bot.game.dimension = 'the_nether'; f.bot.emit('game');
  assert.equal(resolvePlayerTarget(f.bot, 'Owner').position, undefined);
});

test('come to explicit coordinates routes straight to a movement tool without a model request', async t => {
  const f = fixture(t);
  const calls = [];
  const handler = new ChatHandler({ config: f.config, connectionManager: { getBot: () => f.bot },
    registry: { async executeTool(name, args) { calls.push({ name, args }); return { ok: true }; } },
    taskManager: { enqueueTask() { assert.fail('coordinates should not become an LLM task'); } },
  });
  const result = await handler.executeCommand({ instruction: 'come to 120 64 -30', requestedBy: 'Owner', channel: 'terminal' });
  assert.equal(result.command, 'come_to_coordinates');
  assert.deepEqual(calls, [{ name: 'move_to', args: { x: 120, y: 64, z: -30 } }]);
});

test('the first dimension packet keeps nearby players received during login valid', t => {
  const f = fixture(t);
  delete f.bot.game.dimension;
  attachPlayerTracking(f.bot);
  const owner = { id: 2, username: 'Owner', position: new Vec3(18, 64, 0), isValid: true };
  f.bot.players.Owner = { username: 'Owner', entity: owner };
  f.bot.entities[2] = owner;
  f.bot.emit('playerJoined', f.bot.players.Owner);
  f.bot.game.dimension = 'overworld';
  f.bot.emit('game');
  assert.equal(resolvePlayerTarget(f.bot, 'Owner').live, true);
  assert.equal(describePlayerTracking(f.bot, 'Owner').linkedEntityExcluded, false);
});

test('come waits for a delayed player update and then navigates without needing player movement', async t => {
  const f = fixture(t);
  f.bot.players.Owner = { username: 'Owner' };
  const pending = f.tool.execute({ username: 'Owner', comeOnce: true }, { bot: f.bot });
  queueMicrotask(() => {
    f.bot.players.Owner.entity = { id: 2, username: 'Owner', position: new Vec3(18, 64, 0) };
    f.bot.emit('playerUpdated', f.bot.players.Owner);
  });
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(f.legs.length, 1);
});

test('tracking remembers the final entity position before Minecraft removes it', t => {
  const f = fixture(t);
  const owner = { id: 2, username: 'Owner', position: new Vec3(12, 64, 0) };
  f.bot.players.Owner = { username: 'Owner', entity: owner };
  f.bot.entities[2] = owner;
  resolvePlayerTarget(f.bot, 'Owner');
  owner.position = new Vec3(20, 64, 0);
  f.bot.emit('entityGone', owner);
  owner.isValid = false;
  f.bot.players.Owner.entity = null;
  delete f.bot.entities[2];
  const known = resolvePlayerTarget(f.bot, 'Owner');
  assert.equal(known.live, false);
  assert.equal(known.position.x, 20);
});

test('a missing location produces inspectable tracking diagnostics and the wait is cancellable', async t => {
  const f = fixture(t);
  f.bot.players.Owner = { username: 'Owner' };
  const controller = new AbortController();
  const waiting = waitForPlayerTarget(f.bot, 'Owner', { abortSignal: controller.signal });
  controller.abort();
  await waiting;
  assert.equal(f.bot.listenerCount('playerUpdated'), 1, 'only the persistent tracker listener remains');
  const details = describePlayerTracking(f.bot, 'Owner');
  assert.equal(details.listedOnline, true);
  assert.equal(details.playerEntityLinked, false);
  assert.equal(details.cachedPositionAgeMs, null);
});
