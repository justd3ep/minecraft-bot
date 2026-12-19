'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PassThrough } = require('stream');
const { Vec3 } = require('vec3');
const { buildConfig } = require('../src/utils/config');
const { MemoryManager } = require('../src/memory/memory-manager');
const { ExperienceBrain } = require('../src/memory/experience-brain');
const { VoyagerCritic } = require('../src/memory/voyager-learner');
const { TaskExecutor } = require('../src/planning/executor');
const { RecoveryEngine } = require('../src/planning/recovery');
const { TerminalPrompt } = require('../src/cli/terminal-prompt');

function createTempVoyagerBrain(extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-voyager-test-'));
  const config = buildConfig({
    MC_HOST: 'voyager.local',
    MC_USERNAME: 'DimpyVoyager',
    EXPERIENCE_BRAIN_ENABLED: 'true',
    VOYAGER_LEARNING_ENABLED: 'true',
    VOYAGER_CRITIC_RETRY: 'true',
    BRAIN_LOCAL_ONLY: 'true',
    BRAIN_WRITE_SKILLS: 'true',
    BRAIN_SKILLS_DIR: path.join(dir, 'skills'),
    SQLITE_DB_PATH: path.join(dir, 'memory.db'),
    ...extraEnv,
  });
  const memoryManager = new MemoryManager(config.storage.sqliteDbPath);
  const brain = new ExperienceBrain({ memoryManager, config });
  memoryManager.experienceBrain = brain;
  return {
    dir,
    config,
    memoryManager,
    brain,
    cleanup: () => {
      brain.close();
      memoryManager.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

test('VoyagerCritic verifies quantitative goals strictly and rejects partial or read-only completions', () => {
  const critic = new VoyagerCritic();

  const partial = critic.evaluate({
    instruction: 'mine 8 iron ore',
    status: 'completed',
    _startSnapshot: { health: 20, inventoryCounts: { stone_pickaxe: 1 } },
    _endSnapshot: { health: 20, inventoryCounts: { stone_pickaxe: 1, raw_iron: 3 } },
    _toolHistory: [{ name: 'collect_blocks', ok: true, args: { blockType: 'iron_ore', count: 8 }, summary: { minedCount: 3 } }],
  });
  assert.equal(partial.success, false);
  assert.equal(partial.partialDeficit, true);
  assert.equal(partial.remainingCount, 5);
  assert.match(partial.critique, /3\/8/);

  const inflatedReport = critic.evaluate({
    instruction: 'collect 64 oak logs',
    status: 'completed',
    _startSnapshot: { health: 20, inventoryCounts: {} },
    _endSnapshot: { health: 20, inventoryCounts: { oak_log: 37 } },
    _toolHistory: [{ name: 'collect_blocks', ok: true, args: { blockType: 'oak_log', count: 64 }, summary: { minedCount: 64, minedBlock: 'oak_log' } }],
  }, { strictQuantity: true });
  assert.equal(inflatedReport.success, false);
  assert.equal(inflatedReport.remainingCount, 27);

  const readOnly = critic.evaluate({
    instruction: 'craft 1 iron_pickaxe',
    status: 'completed',
    _startSnapshot: { health: 20, inventoryCounts: {} },
    _endSnapshot: { health: 20, inventoryCounts: {} },
    _toolHistory: [{ name: 'get_inventory', ok: true, args: {} }],
  });
  assert.equal(readOnly.success, false);

  const succeeded = critic.evaluate({
    instruction: 'mine 8 iron ore',
    status: 'completed',
    _startSnapshot: { health: 20, inventoryCounts: { stone_pickaxe: 1 } },
    _endSnapshot: { health: 20, inventoryCounts: { stone_pickaxe: 1, raw_iron: 9 } },
    _toolHistory: [{ name: 'collect_blocks', ok: true, args: { blockType: 'iron_ore', count: 8, x: 12, y: 30, z: -5 }, summary: { minedCount: 9 } }],
  });
  assert.equal(succeeded.success, true);
  assert.equal(succeeded.safe, true);
  // Completion evidence preserves its exact arguments. Skill admission must
  // reject invalid/world-bound calls rather than silently deleting arguments.
  assert.deepEqual(succeeded.verifiedSteps[0].args, { blockType: 'iron_ore', count: 8, x: 12, y: 30, z: -5 });
});

test('VoyagerLearner stores verified skills, upgrades versions v1->v2, and retrieves top-k semantically', () => {
  const s = createTempVoyagerBrain();
  try {
    const events = [];
    s.brain.voyager.on('voyager_skill_learned', (ev) => events.push(ev));

    // Harmful run must NOT become a verified skill
    s.brain.voyager.recordTaskOutcome({
      id: 'harm-1',
      instruction: 'mine 5 diamond ore',
      status: 'completed',
      _deaths: 1,
      _startSnapshot: { health: 20, dimension: 'overworld', inventoryCounts: { iron_pickaxe: 1 } },
      _endSnapshot: { health: 0, dimension: 'overworld', inventoryCounts: { iron_pickaxe: 1, diamond: 5 } },
      _toolHistory: [{ name: 'collect_blocks', ok: true, args: { blockType: 'diamond_ore', count: 5 }, summary: { minedCount: 5 } }],
    }, { reward: 5 });
    assert.equal(s.brain.voyager.listSkills().length, 0);

    // Safe V1 requires two distinct successful episodes.
    const safeTask = {
      id: 'ok-1',
      instruction: 'mine 5 diamond ore',
      status: 'completed',
      _startSnapshot: { health: 20, gameMode: 'survival', dimension: 'overworld', inventoryCounts: { iron_pickaxe: 1 } },
      _endSnapshot: { health: 20, dimension: 'overworld', inventoryCounts: { iron_pickaxe: 1, diamond: 5 } },
      _toolHistory: [
        { name: 'collect_blocks', ok: true, args: { blockType: 'diamond_ore', count: 5 }, summary: { minedCount: 5, learning: { verified: true } } },
      ],
    };
    assert.equal(s.brain.voyager.recordTaskOutcome(safeTask, { reward: 15, durationMs: 12000 }).skill, null);
    s.brain.voyager.recordTaskOutcome({ ...safeTask, id: 'ok-confirm' }, { reward: 15, durationMs: 12000 });

    let retrieved = s.brain.voyager.retrieveSkills('need diamond pickaxe ore', 3);
    assert.equal(retrieved.length, 1);
    assert.equal(retrieved[0].version, 1);
    assert.ok(retrieved[0].reliability > 0 && retrieved[0].reliability < 1);
    assert.ok(fs.existsSync(s.brain.voyager.listSkills()[0].skillPath));

    // Shorter, higher-reward safe V2 upgrades the skill!
    s.brain.voyager.recordTaskOutcome({
      id: 'ok-2',
      instruction: 'mine 5 diamond ore',
      status: 'completed',
      _startSnapshot: { health: 20, gameMode: 'survival', dimension: 'overworld', inventoryCounts: { iron_pickaxe: 1 } },
      _endSnapshot: { health: 20, dimension: 'overworld', inventoryCounts: { iron_pickaxe: 1, diamond: 6 } },
      _toolHistory: [
        { name: 'collect_blocks', ok: true, args: { blockType: 'diamond_ore', count: 5 }, summary: { minedCount: 6, learning: { verified: true } } },
      ],
    }, { reward: 30, durationMs: 6000 });

    retrieved = s.brain.voyager.retrieveSkills('diamond', 3);
    assert.equal(retrieved[0].version, 2);
    assert.equal(retrieved[0].steps.length, 1);
    assert.equal(events.length, 2);
    assert.equal(events[1].upgraded, true);
  } finally {
    s.cleanup();
  }
});

test('VoyagerCurriculum tracks progress, detects full inventory cleanup, and updates terminal commands', async () => {
  const s = createTempVoyagerBrain();
  try {
    // Full inventory triggers Voyager's chest-dump task
    const fullProposal = s.brain.voyager.proposeNextTask({
      stateSnapshot: { health: 20, food: 20, inventoryCounts: { cobblestone: 2100 } },
    });
    assert.equal(fullProposal.key, 'inventory_cleanup');

    // Empty inventory starts at tier 1 (wood logs)
    const startProposal = s.brain.voyager.proposeNextTask({
      stateSnapshot: { health: 20, food: 20, inventoryCounts: {} },
    });
    assert.equal(startProposal.key, 'wood_logs');
    assert.equal(startProposal.tier, 1);

    // Complete tier 1 through ExperienceBrain -> Curriculum advances automatically to tier 2!
    const curriculumTask = {
      id: 'curr-1',
      instruction: 'Collect 6 wood logs',
      status: 'completed',
      _startSnapshot: { health: 20, gameMode: 'survival', dimension: 'overworld', inventoryCounts: {} },
      _endSnapshot: { health: 20, inventoryCounts: { oak_log: 6 } },
      _toolHistory: [{ name: 'collect_blocks', ok: true, args: { blockType: 'oak_log', count: 6 }, summary: { minedCount: 6, learning: { verified: true } } }],
    };
    s.brain.recordTaskOutcome(curriculumTask);
    s.brain.recordTaskOutcome({ ...curriculumTask, id: 'curr-confirm' });

    const nextProposal = s.brain.voyager.proposeNextTask({
      stateSnapshot: { health: 20, food: 20, inventoryCounts: { oak_log: 6 } },
    });
    assert.equal(nextProposal.key, 'wooden_pickaxe_table');

    const ctx = s.memoryManager.getRelevantContext({
      query: 'survival next step',
      stateSnapshot: { health: 20, food: 20, inventoryCounts: { oak_log: 6 } },
    });
    assert.equal(ctx.experienceBrain.voyager.suggestedNextTask.key, 'wooden_pickaxe_table');

    const input = new PassThrough();
    const output = new PassThrough();
    let cliOut = '';
    output.on('data', (chunk) => {
      cliOut += chunk.toString();
    });
    const cli = new TerminalPrompt({ config: s.config, experienceBrain: s.brain, input, output });
    await cli.handleLine('/brain voyager');
    await cli.handleLine('/curriculum');
    assert.match(cliOut, /Voyager Skill Library: 1 skill\(s\)/);
    assert.match(cliOut, /1\/12 milestones completed/);
    assert.match(cliOut, /wooden_pickaxe_table|Craft a crafting table/);
  } finally {
    s.cleanup();
  }
});

test('TaskExecutor invokes Voyager Critic to retry partial resource shortage automatically', async () => {
  const s = createTempVoyagerBrain();
  try {
    let ironCount = 0;
    let cycleNum = 0;
    const hints = [];
    const bot = {
      username: 'DimpyVoyager',
      health: 20,
      food: 20,
      game: { dimension: 'overworld' },
      entity: { position: new Vec3(0, 64, 0) },
      entities: {},
      inventory: {
        slots: [],
        items: () => (ironCount > 0 ? [{ name: 'raw_iron', count: ironCount }] : []),
      },
    };

    const executor = new TaskExecutor({
      config: s.config,
      memoryManager: s.memoryManager,
      recovery: new RecoveryEngine({ config: s.config }),
      planner: {
        decomposeObjective: async () => [{ title: 'Mine iron', status: 'in_progress' }],
        runReasoningCycle: async ({ recoveryHint }) => {
          cycleNum += 1;
          hints.push(recoveryHint);
          ironCount += 3;
          return {
            status: 'completed',
            finalText: `Mined batch ${cycleNum}.`,
            messages: [],
            executedTools: [
              {
                toolCall: { name: 'collect_blocks', arguments: { blockType: 'iron_ore', count: 6 } },
                result: { ok: true, blockType: 'iron_ore', minedCount: 3 },
              },
            ],
          };
        },
      },
    });

    const task = {
      id: 'critic-loop-1',
      instruction: 'mine 6 iron ore',
      status: 'pending',
      plan: [{ title: 'Mine iron', status: 'pending' }],
      currentStep: 0,
      progress: {},
      _toolHistory: [
        { name: 'collect_blocks', ok: true, args: { blockType: 'iron_ore', count: 6 }, summary: { minedCount: 3 } },
      ],
    };

    // Seed cycle 1's tool record when runReasoningCycle runs
    const origRun = executor.planner.runReasoningCycle;
    executor.planner.runReasoningCycle = async (params) => {
      if (cycleNum === 0) task._toolHistory = [];
      const res = await origRun(params);
      task._toolHistory.push({
        name: 'collect_blocks',
        ok: true,
        args: { blockType: 'iron_ore', count: 6 },
        summary: { minedCount: 3 },
      });
      return res;
    };

    const doneTask = await executor.executeTask(task, {
      getBot: () => bot,
      abortController: new AbortController(),
    });

    assert.equal(doneTask.status, 'completed');
    assert.equal(cycleNum, 2, 'Critic must trigger 1 continuation cycle when 3/6 iron mined');
    assert.match(String(hints[1]), /^\[VOYAGER CRITIC\] Inventory confirms 3\/6 iron/);
    assert.equal(ironCount, 6);
  } finally {
    s.cleanup();
  }
});

test('VoyagerLearner strips projectId, rejects bare continue_project chains, and AutoLearner keeps sanitized construction errors', () => {
  const { AutoLearner } = require('../src/memory/auto-learner');
  const s = createTempVoyagerBrain();
  try {
    // 1. Bare continue_project completion must not pollute voyager_skills with project-specific UUID chains
    const outcome = s.brain.voyager.recordTaskOutcome({
      id: 'proj-run-1',
      instruction: 'build a castle',
      status: 'completed',
      _startSnapshot: { health: 20, dimension: 'overworld', inventoryCounts: {} },
      _endSnapshot: { health: 20, dimension: 'overworld', inventoryCounts: {} },
      _toolHistory: [
        { name: 'continue_project', ok: true, args: { projectId: '7bc4b2dc-359c-43b0-8e14-bf7aebef0dac' }, summary: { placed: 50 } },
      ],
    }, { reward: 5 });
    assert.equal(outcome.skill, null);
    assert.equal(s.brain.voyager.listSkills().length, 0);

    // 2. Stale pre-existing continue_project-only skills are ignored by retrieveSkills()
    s.memoryManager.db.prepare(`
      INSERT INTO voyager_skills (scope, skill_name, version, description, keywords, preconditions_json, steps_json, expected_deltas_json, updated_at)
      VALUES (?, 'build_build', 1, 'old uuid chain', 'build house', '{}', ?, '{}', ?)
    `).run(s.brain.voyager.scope, JSON.stringify([{ tool: 'continue_project', args: { projectId: 'old-uuid' } }]), new Date().toISOString());
    s.memoryManager.db.prepare('INSERT INTO voyager_skill_tokens (scope, token, skill_name) VALUES (?, ?, ?)').run(s.brain.voyager.scope, 'build', 'build_build');
    assert.equal(s.brain.voyager.retrieveSkills('build house', 4).length, 0);

    // 3. Raw failures remain observations; they cannot become playbook rules.
    const mdPath = path.join(s.dir, 'learnings.md');
    const learner = new AutoLearner(mdPath, { llmReflectEnabled: false });
    const learned = learner.observeTaskFailure({
      status: 'failed',
      instruction: 'make door in house',
      errorCode: 'NO_PROGRESS',
      _toolHistory: [
        {
          name: 'place_block',
          ok: false,
          errorCode: 'DOOR_SUPPORT_INVALID',
          error: 'Server refused to place spruce_door at (96, 73, 160): cobblestone_stairs below',
        },
      ],
    });
    assert.equal(learned, null);
    assert.deepEqual(learner.getRelevantLearnings('make door', 5), []);
  } finally {
    s.cleanup();
  }
});
