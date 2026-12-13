'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('stream');
const EventEmitter = require('events');
const { Vec3 } = require('vec3');
const { buildConfig } = require('../src/utils/config');
const { OpenRouterClient } = require('../src/ai/openrouter');
const { TerminalPrompt } = require('../src/cli/terminal-prompt');
const { AutoLearner } = require('../src/memory/auto-learner');
const { SkillLoader } = require('../src/skills/skill-loader');
const fs = require('fs');
const path = require('path');
const os = require('os');

test('TerminalPrompt executes slash commands, switches model, and routes natural-language objectives', async () => {
  const cfg = buildConfig({
    MC_USERNAME: 'AI_Bot',
    OPENROUTER_MODEL: 'openai/gpt-4o-mini',
  });
  const openrouter = new OpenRouterClient(cfg, { fetchImpl: async () => ({}) });

  const input = new PassThrough();
  const output = new PassThrough();
  let printed = '';
  output.on('data', (chunk) => {
    printed += chunk.toString();
  });

  const routed = [];
  let stopCalled = false;
  let exitCalled = false;
  let rerunCalled = false;

  const fakeBot = {
    username: 'AI_Bot',
    health: 18,
    food: 16,
    entity: { position: new Vec3(10, 64, -5) },
    heldItem: { name: 'oak_log', count: 8 },
    inventory: {
      slots: new Array(46).fill(null),
      items: () => [{ name: 'oak_log', displayName: 'Oak Log', count: 8, slot: 9 }],
    },
  };

  const fakeConnectionManager = new EventEmitter();
  fakeConnectionManager.getStatus = () => ({ status: 'connected', host: 'demo.aternos.me', port: 25565, username: 'AI_Bot' });
  fakeConnectionManager.getBot = () => fakeBot;
  fakeConnectionManager.isConnected = () => true;

  const recentThoughts = [
    {
      timestamp: '2026-12-13T15:00:00.000Z',
      kind: 'thought',
      thought: 'Unequipping iron armor before depositing into base chest.',
    },
  ];
  const fakeTaskManager = new EventEmitter();
  fakeTaskManager.getStatusSnapshot = () => ({ activeTask: null, queuedCount: 0 });
  fakeTaskManager.getRecentThoughts = () => recentThoughts;
  fakeTaskManager.cancelAllTasks = () => {
    stopCalled = true;
  };
  fakeTaskManager.rerunLastTask = () => {
    rerunCalled = true;
    return { id: 'task_rerun_1', instruction: 'collect 32 oak logs and return to base' };
  };
  fakeTaskManager.pauseCurrentTask = () => false;
  fakeTaskManager.resumePersistedTasks = () => [];

  const fakeChatHandler = {
    executeCommand: async ({ instruction, requestedBy }) => {
      routed.push({ instruction, requestedBy });
      return { handled: true, mode: 'autonomous_task', taskId: 'task_term_1' };
    },
    sendChat: () => {},
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-term-learn-'));
  const autoLearner = new AutoLearner(path.join(tmpDir, 'learnings.md'));
  const skillLoader = new SkillLoader(path.join(__dirname, '..', 'skills'));

  const cli = new TerminalPrompt({
    config: cfg,
    connectionManager: fakeConnectionManager,
    taskManager: fakeTaskManager,
    chatHandler: fakeChatHandler,
    openrouter,
    autoLearner,
    skillLoader,
    input,
    output,
    onExit: async () => {
      exitCalled = true;
      cli.stop();
    },
  });

  cli.start();

  await cli.handleLine('/status');
  assert.match(printed, /Connection: connected/);
  assert.match(printed, /HP 18\/20/);

  await cli.handleLine('/inv');
  assert.match(printed, /oak_log x8/);

  await cli.handleLine('/model deepseek/deepseek-chat');
  assert.equal(openrouter.getModel(), 'deepseek/deepseek-chat');
  assert.match(printed, /Switched active OpenRouter model to: deepseek\/deepseek-chat/);

  await cli.handleLine('collect 32 oak logs and return to base');
  assert.equal(routed.length, 1);
  assert.equal(routed[0].requestedBy, 'terminal');
  assert.equal(routed[0].instruction, 'collect 32 oak logs and return to base');

  await cli.handleLine('/stop');
  assert.equal(stopCalled, true);

  await cli.handleLine('/rerun');
  assert.equal(rerunCalled, true);
  assert.match(printed, /Rerunning command/);

  await cli.handleLine('/learn Always keep torches in hotbar');
  assert.match(printed, /Saved to playbook/);

  await cli.handleLine('/learnings');
  assert.match(printed, /Always keep torches in hotbar/);
  assert.match(printed, /\[LEARNED\]\[notes\] Always keep torches in hotbar/);

  fakeTaskManager.emit('bot_thought', {
    kind: 'thought',
    thought: 'Equipping totem_of_undying into off-hand because HP is low.',
  });
  assert.match(printed, /\[THOUGHT\] Equipping totem_of_undying into off-hand because HP is low\./);

  await cli.handleLine('/thoughts');
  assert.match(printed, /Unequipping iron armor before depositing into base chest\./);

  await cli.handleLine('/skills');
  assert.match(printed, /builder-generators/);
  assert.match(printed, /armor-and-offhand/);

  await cli.handleLine('/skills reload');
  assert.match(printed, /Reloaded/);

  autoLearner.emit('task_reviewed', {
    source: 'local',
    summary: '"store armor" (2.0s): store_items | changes: unequipped torso:iron_chestplate',
    checkNote: 'Verified: 1 action(s) succeeded.',
  });
  assert.match(printed, /\[SUMMARY\] "store armor"/);
  assert.match(printed, /\[CHECK\] Verified: 1 action\(s\) succeeded\./);

  await cli.handleLine('/quit');
  assert.equal(exitCalled, true);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
