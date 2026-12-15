'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ToolCaller } = require('../src/ai/tool-caller');
const { Planner } = require('../src/ai/planner');

test('a partial build invalidates cached scans before verification', async () => {
  let worldVersion = 0;
  let scans = 0;
  let calls = 0;
  const steps = ['scan_structure', 'edit_structure', 'scan_structure'];
  const registry = {
    toOpenAITools: () => [],
    get: name => ({ category: name === 'scan_structure' ? 'perception' : 'building' }),
    async executeTool(name) {
      if (name === 'scan_structure') {
        scans += 1;
        return { ok: true, worldVersion };
      }
      worldVersion += 1;
      return { ok: false, partial: true, placedCount: 1, errorCode: 'BUILD_INCOMPLETE' };
    },
  };
  const caller = new ToolCaller({
    registry,
    config: { ai: { maxObservationCalls: 6, maxRequestsPerTask: 6, contextHistoryLimit: 24 } },
    openrouter: {
      getProviderConfig: () => ({ maxTokens: 500 }),
      async chatCompletion() {
        const name = steps[calls];
        const id = `c${++calls}`;
        return {
          content: '',
          toolCalls: [{ id, name, arguments: {} }],
          rawAssistantMessage: { role: 'assistant', content: '', tool_calls: [{ id }] },
        };
      },
    },
  });

  const task = { instruction: 'fix this house', progress: {} };
  const result = await caller.runCycle({
    systemPrompt: 'system',
    messages: [{ role: 'user', content: 'CURRENT OBJECTIVE: fix this house' }],
    toolContext: { task },
    maxToolCalls: 3,
  });
  assert.equal(result.executedTools.length, 3);
  assert.equal(scans, 2);
  assert.equal(result.executedTools[2].result.worldVersion, 1);
  assert.equal(result.executedTools[2].result.cached, undefined);
});

test('continued planning refreshes guidance for the current checklist step', async () => {
  let selectedQuery;
  let sentMessages;
  const planner = new Planner({
    config: {
      minecraft: { username: 'Bot' },
      safety: { lowFoodThreshold: 14, criticalHealthThreshold: 5 },
      chat: {},
      ai: { fastMode: true, maxToolCallsPerCycle: 3 },
    },
    skillLoader: {
      preload() {},
      getRelevantSkills(query) {
        selectedQuery = query;
        return [
          { name: 'villager-trading', body: '# Villager Trading\n1. Inspect the current offer.\n2. Verify received items afterward.' },
          { name: 'farming-and-food-production', body: '# Farming\n1. Check nearby crops before gathering.' },
        ];
      },
    },
    toolCaller: {
      async runCycle(args) {
        sentMessages = args.messages;
        return { status: 'completed', messages: args.messages, executedTools: [], finalText: 'done' };
      },
    },
  });
  await planner.runReasoningCycle({
    task: {
      instruction: 'trade with a villager',
      currentStep: 1,
      plan: [{ title: 'Inspect offers', status: 'done' }, { title: 'Verify received goods', status: 'in_progress' }],
      progress: {},
    },
    bot: {},
    stateSnapshot: null,
    conversationHistory: [{ role: 'user', content: 'old context' }],
  });
  assert.match(selectedQuery, /Verify received goods/);
  assert.match(sentMessages.at(-1).content, /CURRENT SKILL GUIDANCE/);
  assert.match(sentMessages.at(-1).content, /Verify received items afterward/);
  assert.match(sentMessages.at(-1).content, /Check nearby crops before gathering/);

  // The old full context can be dropped from a long task. The current cycle
  // still carries actionable skill steps into the model request.
  const trimmer = new ToolCaller({ config: { ai: { contextHistoryLimit: 4 } } });
  const trimmed = trimmer._trimConversation('system', [
    { role: 'user', content: `CURRENT OBJECTIVE: trade with a villager\n\nMATCHED SKILLS: ${'old'.repeat(300)}` },
    ...Array.from({ length: 5 }, (_, i) => ({ role: 'user', content: `older turn ${i}` })),
    sentMessages.at(-1),
  ]);
  assert.match(trimmed.at(-1).content, /CURRENT SKILL GUIDANCE/);
  assert.match(trimmed.at(-1).content, /Verify received items afterward/);
});
