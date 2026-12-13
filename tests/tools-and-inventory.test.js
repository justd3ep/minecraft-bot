'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ToolRegistry } = require('../src/tools/registry');
const { summarizeInventory, countItem, getEquippedSlots } = require('../src/tools/inventory');
const { checkDropPermission, checkCombatPermission, isPlayerAuthorized } = require('../src/utils/safety');
const { buildConfig } = require('../src/utils/config');
const { stopPathfinder } = require('../src/bot/plugins');

test('ToolRegistry validates JSON Schema arguments, enforces timeouts, and rejects unknown tools', async () => {
  const cfg = buildConfig({ TOOL_EXECUTION_TIMEOUT_MS: '500' });
  const registry = new ToolRegistry({ config: cfg });

  registry.register({
    name: 'move_to',
    category: 'movement',
    description: 'Move to coords',
    requiresBot: false,
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        z: { type: 'number' },
      },
      required: ['x', 'y', 'z'],
      additionalProperties: false,
    },
    async execute({ x, y, z }) {
      return { ok: true, target: { x, y, z } };
    },
  });

  registry.register({
    name: 'slow_tool',
    category: 'system',
    requiresBot: false,
    timeoutMs: 60,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      await new Promise((r) => setTimeout(r, 300));
      return { ok: true };
    },
  });

  // Valid call
  const validRes = await registry.executeTool('move_to', { x: 10, y: 64, z: -5 }, {});
  assert.equal(validRes.ok, true);
  assert.deepEqual(validRes.target, { x: 10, y: 64, z: -5 });

  // Invalid missing field
  const badArgsRes = await registry.executeTool('move_to', { x: 10, y: 64 }, {});
  assert.equal(badArgsRes.ok, false);
  assert.equal(badArgsRes.errorCode, 'INVALID_ARGUMENTS');

  // Unknown extra field
  const extraFieldRes = await registry.executeTool('move_to', { x: 1, y: 2, z: 3, hack: true }, {});
  assert.equal(extraFieldRes.ok, false);
  assert.equal(extraFieldRes.errorCode, 'INVALID_ARGUMENTS');

  // Unknown tool
  const unknownRes = await registry.executeTool('exec_shell', { cmd: 'whoami' }, {});
  assert.equal(unknownRes.ok, false);
  assert.equal(unknownRes.errorCode, 'UNKNOWN_TOOL');

  // Execution timeout
  const timeoutRes = await registry.executeTool('slow_tool', {}, {});
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.errorCode, 'TOOL_TIMEOUT');
});

test('Inventory calculations accurately tally items, slots, and equipped gear', () => {
  const mockBot = {
    heldItem: { name: 'iron_pickaxe', count: 1 },
    inventory: {
      slots: (() => {
        const s = new Array(46).fill(null);
        s[5] = { name: 'iron_helmet', count: 1 };
        s[45] = { name: 'shield', count: 1 };
        return s;
      })(),
      items: () => [
        { name: 'oak_log', displayName: 'Oak Log', count: 12, slot: 9 },
        { name: 'oak_log', displayName: 'Oak Log', count: 4, slot: 10 },
        { name: 'cobblestone', displayName: 'Cobblestone', count: 32, slot: 11 },
        { name: 'iron_pickaxe', displayName: 'Iron Pickaxe', count: 1, slot: 36 },
      ],
    },
  };

  const summary = summarizeInventory(mockBot);
  assert.equal(summary.counts.oak_log, 16);
  assert.equal(summary.counts.cobblestone, 32);
  assert.equal(summary.totalStacks, 4);
  assert.equal(summary.emptySlots, 32);
  assert.equal(summary.isFull, false);
  assert.equal(countItem(mockBot, 'Oak Log'), 16);

  const eq = getEquippedSlots(mockBot);
  assert.equal(eq.hand.name, 'iron_pickaxe');
  assert.equal(eq.head.name, 'iron_helmet');
  assert.equal(eq.offHand.name, 'shield');
});

test('Safety policies enforce drop protection, PvP disabled, and player authorization', () => {
  const cfg = buildConfig({
    AUTHORIZED_PLAYERS: 'OwnerSteve, BuilderAlex',
    ALLOW_ALL_PLAYERS: 'false',
    ALLOW_PVP: 'false',
    ALLOW_DROP_ITEMS: 'true',
  });

  assert.equal(isPlayerAuthorized('OwnerSteve', cfg), true);
  assert.equal(isPlayerAuthorized('builderalex', cfg), true);
  assert.equal(isPlayerAuthorized('RandomGriefer', cfg), false);
  assert.equal(isPlayerAuthorized('AI_Bot', cfg), false);

  assert.equal(checkDropPermission('diamond_pickaxe', cfg).allowed, false);
  assert.equal(checkDropPermission('dirt', cfg).allowed, true);

  assert.equal(checkCombatPermission({ type: 'player', username: 'OwnerSteve' }, cfg).allowed, false);
  assert.equal(checkCombatPermission({ type: 'hostile', name: 'zombie' }, cfg).allowed, true);
  assert.equal(checkCombatPermission({ type: 'animal', name: 'cow' }, cfg).allowed, false);

  const hostPortCfg = buildConfig({ MC_HOST: 'example.aternos.me:24491', MC_PORT: '' });
  assert.equal(hostPortCfg.minecraft.host, 'example.aternos.me');
  assert.equal(hostPortCfg.minecraft.port, 24491);
});

test('stopPathfinder uses setGoal(null) instead of stop() to avoid poisoning next goto()', () => {
  let setGoalArg = 'unset';
  let stopCalled = false;
  let controlsCleared = false;
  const mockBot = {
    pathfinder: {
      setGoal: (g) => {
        setGoalArg = g;
      },
      stop: () => {
        stopCalled = true;
      },
    },
    clearControlStates: () => {
      controlsCleared = true;
    },
  };

  stopPathfinder(mockBot);
  assert.equal(setGoalArg, null);
  assert.equal(stopCalled, false);
  assert.equal(controlsCleared, true);
});
