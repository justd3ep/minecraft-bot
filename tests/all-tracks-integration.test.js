'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const path = require('path');
const http = require('http');
const nbt = require('prismarine-nbt');
const { buildConfig, getPublicConfig } = require('../src/utils/config');
const { LIBRARY, loadSchematic } = require('../src/builder/schematic-library');
const { validateArchitecture } = require('../src/builder/architecture-validator');
const { acquireMovement, releaseMovement, getMovementOwner, runWithMovementLock } = require('../src/planning/movement-arbiter');
const { MemoryManager } = require('../src/memory/memory-manager');
const { TaskExecutor } = require('../src/planning/executor');
const { RecoveryEngine } = require('../src/planning/recovery');
const { DashboardServer } = require('../src/server/dashboard-server');

test('loadSchematic supports vanilla .nbt, legacy .schematic, and .litematic with compatibility reports', async (t) => {
  const nbtName = `test-struct-${process.pid}.nbt`;
  const legName = `test-leg-${process.pid}.schematic`;
  const litName = `test-lit-${process.pid}.litematic`;

  const nbtBuf = nbt.writeUncompressed({
    type: 'compound',
    name: '',
    value: {
      size: { type: 'list', value: { type: 'int', value: [2, 1, 1] } },
      palette: {
        type: 'list',
        value: {
          type: 'compound',
          value: [{ Name: { type: 'string', value: 'minecraft:oak_planks' } }],
        },
      },
      blocks: {
        type: 'list',
        value: {
          type: 'compound',
          value: [
            { pos: { type: 'list', value: { type: 'int', value: [0, 0, 0] } }, state: { type: 'int', value: 0 } },
            { pos: { type: 'list', value: { type: 'int', value: [1, 0, 0] } }, state: { type: 'int', value: 0 } },
          ],
        },
      },
    },
  });

  const legBuf = nbt.writeUncompressed({
    type: 'compound',
    name: 'Schematic',
    value: {
      Materials: { type: 'string', value: 'Alpha' },
      Width: { type: 'short', value: 2 },
      Height: { type: 'short', value: 1 },
      Length: { type: 'short', value: 1 },
      Blocks: { type: 'byteArray', value: [5, 5] },
      Data: { type: 'byteArray', value: [0, 0] },
    },
  });

  // Pack two palette index 1s (2 bits each -> 0b01_01 = 5) in 64-bit word [0, 5]
  const litBuf = nbt.writeUncompressed({
    type: 'compound',
    name: '',
    value: {
      Regions: {
        type: 'compound',
        value: {
          Main: {
            type: 'compound',
            value: {
              Size: { type: 'compound', value: { x: { type: 'int', value: 2 }, y: { type: 'int', value: 1 }, z: { type: 'int', value: 1 } } },
              BlockStatePalette: {
                type: 'list',
                value: {
                  type: 'compound',
                  value: [
                    { Name: { type: 'string', value: 'minecraft:air' } },
                    { Name: { type: 'string', value: 'minecraft:cobblestone' } },
                  ],
                },
              },
              BlockStates: { type: 'longArray', value: [[0, 5]] },
            },
          },
        },
      },
    },
  });

  await Promise.all([
    fs.writeFile(path.join(LIBRARY, nbtName), nbtBuf),
    fs.writeFile(path.join(LIBRARY, legName), legBuf),
    fs.writeFile(path.join(LIBRARY, litName), litBuf),
  ]);
  t.after(async () => {
    await Promise.all([
      fs.unlink(path.join(LIBRARY, nbtName)).catch(() => {}),
      fs.unlink(path.join(LIBRARY, legName)).catch(() => {}),
      fs.unlink(path.join(LIBRARY, litName)).catch(() => {}),
    ]);
  });

  const loadedNbt = await loadSchematic(nbtName, '1.21.11');
  assert.equal(loadedNbt.format, 'vanilla_nbt');
  assert.equal(loadedNbt.blocks.length, 2);
  assert.equal(loadedNbt.compatibility.supported, true);

  const loadedLeg = await loadSchematic(legName, '1.21.11');
  assert.equal(loadedLeg.format, 'mcedit_legacy');
  assert.equal(loadedLeg.blocks[0].block, 'oak_planks');

  const loadedLit = await loadSchematic(litName, '1.21.11');
  assert.equal(loadedLit.format, 'litematica');
  assert.equal(loadedLit.blocks.length, 2);
  assert.equal(loadedLit.blocks[0].block, 'cobblestone');
});

test('validateArchitecture flags missing interior lighting and obstructed doorway headroom', () => {
  const res = validateArchitecture({
    dimensions: { width: 6, height: 4, length: 6 },
    blocks: [
      { dx: 0, dy: 0, dz: 0, block: 'cobblestone' },
      { dx: 2, dy: 0, dz: 0, block: 'oak_door', properties: { half: 'lower' } },
      { dx: 2, dy: 1, dz: 0, block: 'cobblestone' },
    ],
  });
  assert.equal(res.ok, false);
  assert.ok(res.warnings.some((w) => /upper door block/i.test(w)));
  assert.ok(res.warnings.some((w) => /light source/i.test(w)));
});

test('MovementArbiter grants higher-priority survival preemption and blocks lower-priority movement while held', async () => {
  const bot = { pathfinder: { setGoal: () => {} } };
  assert.equal(acquireMovement(bot, 'navigation', 50).acquired, true);
  const surv = acquireMovement(bot, 'survival', 100);
  assert.equal(surv.acquired, true);
  assert.equal(surv.preempted, 'navigation');
  assert.equal(getMovementOwner(bot).owner, 'survival');

  await assert.rejects(
    runWithMovementLock(bot, 'navigation', 50, async () => {}),
    { code: 'MOVEMENT_BUSY' }
  );
  assert.equal(releaseMovement(bot, 'survival'), true);
});

test('TaskExecutor pauses cleanly on exhausted RATE_LIMITED provider outages and preserves build progress', async () => {
  const cfg = buildConfig({});
  const rateErr = Object.assign(new Error('Rate limited everywhere'), {
    code: 'RATE_LIMITED',
    details: { retryAfterMs: 45000 },
  });
  const executor = new TaskExecutor({
    planner: {
      decomposeObjective: async () => [{ title: 'Resume house', type: 'build' }],
      runReasoningCycle: async () => { throw rateErr; },
    },
    recovery: {
      analyzeFailure: () => ({ recoverable: false, action: 'abort', errorCode: 'RATE_LIMITED', reason: 'exhausted' }),
    },
    config: cfg,
  });

  const task = {
    id: 'task_pause_outage',
    instruction: 'finish house',
    plan: [{ title: 'Resume house', status: 'pending' }],
    progress: { activeBuildSite: { origin: { x: 0, y: 64, z: 0 }, remainingBlocks: 12 } },
  };
  const finished = await executor.executeTask(task, {
    getBot: () => ({ entity: { position: { x: 0, y: 64, z: 0 } }, game: { dimension: 'overworld' } }),
    abortController: new AbortController(),
  });
  assert.equal(finished.status, 'paused');
  assert.equal(finished.errorCode, 'PROVIDER_COOLDOWN_PAUSED');
  assert.ok(finished.resumeAfterMs >= 5000);
});

test('DashboardServer enforces optional authToken without leaking it and exposes typed memory snapshots', async (t) => {
  const cfg = buildConfig({ DASHBOARD_AUTH_TOKEN: 'secret-token-123', DASHBOARD_HOST: '127.0.0.1', DASHBOARD_PORT: '0' });
  assert.equal(getPublicConfig(cfg).dashboard.hasAuthToken, true);
  assert.equal(getPublicConfig(cfg).dashboard.authToken, undefined);

  const mem = new MemoryManager(':memory:');
  const ds = new DashboardServer({ config: cfg, memoryManager: mem });
  await new Promise((resolve) => ds.server.listen(0, '127.0.0.1', resolve));
  const port = ds.server.address().port;
  t.after(() => { ds.server.close(); mem.close(); });

  const req = (urlPath, headers = {}) =>
    new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: urlPath, headers }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(body) }));
      }).on('error', reject);
    });

  const denied = await req('/api/state');
  assert.equal(denied.status, 401);

  const okState = await req('/api/state', { Authorization: 'Bearer secret-token-123' });
  assert.equal(okState.status, 200);
  assert.ok(okState.json.data.memory.typed);
});
