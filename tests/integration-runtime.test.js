'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { buildConfig } = require('../src/utils/config');
const { createLogger } = require('../src/utils/logger');
const { MemoryManager } = require('../src/memory/memory-manager');
const { createDefaultToolRegistry } = require('../src/tools');
const { OpenRouterClient } = require('../src/ai/openrouter');
const { ChatHandler } = require('../src/chat/chat-handler');
const { DashboardServer } = require('../src/server/dashboard-server');

const EXPECTED_TOOLS = [
  'creative_get_item',
  'get_player_status',
  'get_inventory',
  'look_around',
  'inspect_block',
  'inspect_blocks',
  'scan_structure',
  'find_nearest_block',
  'find_nearest_entity',
  'get_nearby_players',
  'move_to',
  'follow_player',
  'stop_following',
  'explore_area',
  'return_to_base',
  'go_to_surface',
  'mine_block',
  'collect_blocks',
  'collect_items',
  'excavate_pattern',
  'clear_area',
  'plan_crafting_dependencies',
  'craft_item',
  'smelt_item',
  'equip_item',
  'unequip_item',
  'attack_entity',
  'hunt_food',
  'flee',
  'eat_food',
  'equip_weapon',
  'place_block',
  'edit_structure',
  'rollback_structure_edits',
  'add_upper_floor',
  'build_blueprint',
  'clear_build_area',
  'list_schematics',
  'inspect_schematic',
  'build_schematic',
  'inspect_build_area',
  'find_flat_build_site',
  'list_build_generators',
  'open_chest',
  'store_items',
  'retrieve_items',
  'drop_items',
  'sleep_in_bed',
  'activate_block',
  'use_item_on',
  'get_villager_trades',
  'trade_with_villager',
  'stop_current_task',
  'get_task_status',
  'save_location',
  'remember_fact',
  'recall_memory',
  'send_chat',
  'run_checklist',
  'continue_project',
];

test('createDefaultToolRegistry registers every required gameplay tool with valid OpenAI schema', () => {
  const cfg = buildConfig();
  const mem = new MemoryManager(':memory:');
  const registry = createDefaultToolRegistry({
    config: cfg,
    memoryManager: mem,
    getTaskManager: () => null,
  });

  for (const name of EXPECTED_TOOLS) {
    assert.ok(registry.has(name), `Expected tool "${name}" to be registered`);
  }

  const openAITools = registry.toOpenAITools();
  assert.equal(openAITools.length, EXPECTED_TOOLS.length);
  for (const def of openAITools) {
    assert.equal(def.type, 'function');
    assert.ok(def.function.name);
    assert.ok(def.function.description.length > 5);
    assert.equal(def.function.parameters.type, 'object');
  }
  mem.close();
});

test('send_chat tool sends sanitized chat message to Minecraft server', async () => {
  const secret = 'sk-or-v1-secret-should-never-appear';
  const cfg = buildConfig({ OPENROUTER_API_KEY: secret });
  const mem = new MemoryManager(':memory:');
  const chatSent = [];
  const registry = createDefaultToolRegistry({
    config: cfg,
    memoryManager: mem,
    getTaskManager: () => null,
    getChatHandler: () => ({ sendChat: (m) => chatSent.push(m) }),
  });

  const res = await registry.executeTool(
    'send_chat',
    { message: `Hello players! key=${secret}` },
    { bot: { entity: { position: { x: 0, y: 64, z: 0 } } }, config: cfg }
  );
  assert.equal(res.ok, true);
  assert.equal(chatSent.length, 1);
  assert.equal(chatSent[0].includes('sk-or-v1'), false);
  assert.match(chatSent[0], /^Hello players!/);
  mem.close();
});

test('DashboardServer exposes state, model switching, and chat APIs without exposing API key', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-dash-test-'));
  const secretKey = 'sk-or-v1-never-leak-this-secret-key';
  const cfg = buildConfig({
    OPENROUTER_API_KEY: secretKey,
    DASHBOARD_PORT: '39147',
    DASHBOARD_HOST: '127.0.0.1',
    SQLITE_DB_PATH: path.join(tmpDir, 'mem.db'),
    LOG_DIR: path.join(tmpDir, 'logs'),
  });

  const logger = createLogger({ logDir: cfg.logging.dir, silent: true, apiKeyHint: secretKey });
  const memoryManager = new MemoryManager(cfg.storage.sqliteDbPath, logger);
  const openrouter = new OpenRouterClient(cfg, { logger, memoryManager });
  const queued = [];
  const fakeTaskManager = {
    queue: [],
    activeTask: null,
    enqueueTask: (t) => {
      const task = { id: 'dash_task_1', ...t };
      queued.push(task);
      return task;
    },
    cancelAllTasks: () => {},
    pauseCurrentTask: () => false,
    resumePersistedTasks: () => [],
    getStatusSnapshot: () => ({ activeTask: null, queuedCount: queued.length, queue: queued, recentTasks: [] }),
    on: () => {},
  };
  const fakeConnectionManager = {
    getBot: () => null,
    isConnected: () => false,
    getStatus: () => ({ status: 'disconnected', host: 'demo.aternos.me', port: 25565, username: 'AI_Bot', auth: 'offline' }),
    on: () => {},
  };
  const chatHandler = new ChatHandler({
    config: cfg,
    logger,
    taskManager: fakeTaskManager,
    connectionManager: fakeConnectionManager,
    memoryManager,
  });

  const server = new DashboardServer({
    config: cfg,
    logger,
    connectionManager: fakeConnectionManager,
    taskManager: fakeTaskManager,
    openrouter,
    memoryManager,
    chatHandler,
  });

  await server.start();
  try {
    const stateRes = await fetch('http://127.0.0.1:39147/api/state');
    const stateText = await stateRes.text();
    assert.equal(stateRes.status, 200);
    assert.equal(stateText.includes(secretKey), false, 'API key must never appear in /api/state');
    const stateJson = JSON.parse(stateText);
    assert.equal(stateJson.data.config.openrouter.hasApiKey, true);

    const modelRes = await fetch('http://127.0.0.1:39147/api/config/model', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'google/gemini-2.0-flash-001' }),
    });
    const modelJson = await modelRes.json();
    assert.equal(modelJson.ok, true);
    assert.equal(openrouter.getModel(), 'google/gemini-2.0-flash-001');

    const chatRes = await fetch('http://127.0.0.1:39147/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Collect 16 oak logs' }),
    });
    const chatJson = await chatRes.json();
    assert.equal(chatJson.ok, true);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].instruction, 'Collect 16 oak logs');
  } finally {
    await server.stop();
    memoryManager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
