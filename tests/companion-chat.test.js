'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('stream');
const EventEmitter = require('events');
const { Vec3 } = require('vec3');
const { buildConfig } = require('../src/utils/config');
const { MemoryManager } = require('../src/memory/memory-manager');
const { ChatHandler } = require('../src/chat/chat-handler');
const { TerminalPrompt } = require('../src/cli/terminal-prompt');
const { ConversationMemory } = require('../src/chat/conversation-memory');
const {
  CompanionChatResponder,
  classifyMessageIntent,
  sanitizeChatReply,
  boundChatSpeech,
} = require('../src/chat/companion-chat');

test('classifyMessageIntent separates casual chat and questions from actionable tasks', () => {
  const chatCases = [
    'hi',
    'hey how are you doing?',
    'what are you building right now?',
    'did you mine any diamonds yet?',
    'can you hear me?',
    'where is our base?',
    'lol good job',
    'bye',
  ];
  for (const msg of chatCases) {
    assert.equal(classifyMessageIntent(msg).intent, 'chat', `Expected chat for "${msg}"`);
  }

  const taskCases = [
    'mine 30 diamond',
    'collect 64 oak logs',
    'can you fix the house?',
    'hey, build a wooden shelter',
    'yo mine 16 coal',
    'repair the broken roof and walls',
    'go to -160 68 -52',
    'beat the game',
    'get gear and whatever you need to get to end and slay the dragon',
    'survive',
    'upgrade my armor and tools',
  ];
  for (const msg of taskCases) {
    assert.equal(classifyMessageIntent(msg).intent, 'task', `Expected task for "${msg}"`);
  }

  assert.equal(classifyMessageIntent('mine 10 oak logs', { mode: 'chat' }).intent, 'chat');
  assert.equal(classifyMessageIntent('hello there', { mode: 'task' }).intent, 'task');
});

test('sanitizeChatReply strips reasoning, tool JSON, labels, secrets, and trims at sentence boundaries', () => {
  const dirty =
    '<think>internal chain of thought sk-secret-999</think>\n' +
    'DimpyKhurana: *waves* I have **12 oak logs** near (-10, 64, 5). ' +
    '[THOUGHT] checking key sk-secret-999 ' +
    '{"action":"mine","target":"oak_log"}';
  const clean = sanitizeChatReply(dirty, {
    botName: 'DimpyKhurana',
    maxLength: 180,
    secretHints: ['sk-secret-999'],
  });

  assert.equal(clean.includes('<think>'), false);
  assert.equal(clean.includes('sk-secret-999'), false);
  assert.equal(clean.includes('*waves*'), false);
  assert.equal(clean.includes('**'), false);
  assert.equal(clean.startsWith('DimpyKhurana:'), false);
  assert.equal(clean.includes('{"action"'), false);
  assert.match(clean, /12 oak logs/);

  const unwrapped = sanitizeChatReply('```json\n{"speech":"Hey Samn_7, sorting planks!"}\n```', {
    botName: 'DimpyKhurana',
  });
  assert.equal(unwrapped, 'Hey Samn_7, sorting planks!');

  const bounded = boundChatSpeech(
    'First sentence fits comfortably. Second sentence is also quite short. Third sentence would overflow the tight character limit.',
    75
  );
  assert.ok(bounded.length <= 75);
  assert.equal(bounded, 'First sentence fits comfortably. Second sentence is also quite short.');
});

test('ConversationMemory tracks multi-turn history, dialogue focus window, and TTL', () => {
  const conv = new ConversationMemory({ maxTurns: 3, dialogueWindowMs: 5000, memoryTtlMs: 60000 });
  const t0 = 100000;

  assert.equal(conv.hasActiveDialogue({ speaker: 'Samn_7', channel: 'chat', now: t0 }), false);
  conv.recordTurn({ speaker: 'Samn_7', channel: 'chat', role: 'user', text: 'hey', timestamp: t0 });
  conv.recordTurn({ speaker: 'Samn_7', channel: 'chat', role: 'assistant', text: 'Hey Samn_7!', timestamp: t0 + 100 });

  assert.equal(conv.hasActiveDialogue({ speaker: 'Samn_7', channel: 'chat', now: t0 + 2000 }), true);
  assert.equal(conv.hasActiveDialogue({ speaker: 'Samn_7', channel: 'chat', now: t0 + 10000 }), false);
  assert.equal(conv.getHistory({ speaker: 'Samn_7', channel: 'chat', now: t0 + 2000 }).length, 2);

  conv.markDialogueEnded({ speaker: 'Samn_7', channel: 'chat', now: t0 + 2500 });
  assert.equal(conv.hasActiveDialogue({ speaker: 'Samn_7', channel: 'chat', now: t0 + 3000 }), false);
});

test('ChatHandler replies to conversational mentions and follow-ups without interrupting running tasks', async () => {
  const cfg = buildConfig({
    MC_USERNAME: 'DimpyKhurana',
    BOT_CHAT_PREFIX: '@DimpyKhurana',
    AUTHORIZED_PLAYERS: 'Samn_7',
    ALLOW_ALL_PLAYERS: 'false',
    CHAT_PUBLIC_CONVERSATION: 'false',
    CHAT_ALIASES: '',
    CHAT_COOLDOWN_MS: '0',
    CHAT_REPLY_COOLDOWN_MS: '0',
    CHAT_FOLLOWUP_WINDOW_MS: '45000',
  });
  const mem = new MemoryManager(':memory:');
  mem.saveLocation({ name: 'base', category: 'base', x: -160, y: 67, z: -52 });

  const sentChats = [];
  const whispered = [];
  const fakeBot = {
    username: 'DimpyKhurana',
    version: '1.21.1',
    health: 19,
    food: 18,
    game: { dimension: 'overworld', gameMode: 'survival' },
    time: { isDay: true, timeOfDay: 1000 },
    entity: { position: new Vec3(-158, 67, -50) },
    players: {
      DimpyKhurana: {},
      Samn_7: { entity: { position: new Vec3(-155, 67, -50) } },
      Steve: { entity: { position: new Vec3(-120, 67, -10) } },
    },
    inventory: {
      slots: new Array(46).fill(null),
      items: () => [{ name: 'oak_planks', displayName: 'Oak Planks', count: 48, slot: 9 }],
    },
    chat: (m) => sentChats.push(m),
    whisper: (u, m) => whispered.push({ user: u, msg: m }),
  };

  let enqueueCount = 0;
  let cancelledCount = 0;
  const activeTask = {
    id: 'task_build_1',
    instruction: 'repair starter house',
    status: 'running',
    currentStep: 0,
    plan: [{ title: 'Place missing roof planks', status: 'in_progress' }],
  };

  const fakeTaskManager = {
    activeTask,
    enqueueTask: (t) => {
      enqueueCount += 1;
      return { id: `t_${enqueueCount}`, ...t };
    },
    cancelAllTasks: () => {
      cancelledCount += 1;
    },
    getStatusSnapshot: () => ({ activeTask, queuedCount: 0 }),
    getRecentThoughts: () => [{ kind: 'thought', thought: 'Repairing roof at -160 72 -52.' }],
  };

  const llmCalls = [];
  const fakeOpenRouter = {
    async chatCompletion(req) {
      llmCalls.push(req);
      const turnNum = llmCalls.length;
      if (turnNum === 1) {
        return { content: 'Hey Samn_7! Just fixing up the house roof right now.' };
      }
      return { content: 'I have 48 oak planks in my pack near base (-160, 67, -52).' };
    },
  };

  const handler = new ChatHandler({
    config: cfg,
    logger: { warn: () => {}, info: () => {}, debug: () => {} },
    taskManager: fakeTaskManager,
    connectionManager: { getBot: () => fakeBot, isConnected: () => true, getStatus: () => ({ status: 'connected' }) },
    memoryManager: mem,
    openrouter: fakeOpenRouter,
  });

  // 1. Mid-sentence mention with conversational greeting
  const r1 = await handler.handleIncomingMessage({
    username: 'Samn_7',
    message: 'hey DimpyKhurana how is it going?',
  });
  assert.equal(r1.handled, true);
  assert.equal(r1.mode, 'chat_reply');
  assert.equal(enqueueCount, 0, 'Casual chat must NOT preempt or enqueue a task');
  assert.equal(cancelledCount, 0);
  assert.equal(sentChats.length, 1);
  assert.match(sentChats[0], /Samn_7/);
  assert.equal(llmCalls[0].tools.length, 0);
  assert.match(llmCalls[0].messages[0].content, /repair starter house/);
  assert.match(llmCalls[0].messages[0].content, /oak_planks x48/);

  // 2. Unprefixed follow-up in active conversation window continues multi-turn dialogue
  const r2 = await handler.handleIncomingMessage({
    username: 'Samn_7',
    message: 'do you have any oak planks left?',
  });
  assert.equal(r2.handled, true);
  assert.equal(r2.mode, 'chat_reply');
  assert.equal(enqueueCount, 0);
  assert.equal(llmCalls.length, 2);
  // Multi-turn history should include prior user & assistant turn
  assert.ok(llmCalls[1].messages.some((m) => m.role === 'assistant' && /fixing up the house roof/i.test(m.content)));

  // 3. Unprefixed message addressed to another online player is ignored cleanly
  const rOther = await handler.handleIncomingMessage({
    username: 'Samn_7',
    message: 'Steve did you grab food?',
  });
  assert.equal(rOther.ignored, true);
  assert.equal(rOther.reason, 'not_addressed');
  assert.equal(llmCalls.length, 2);

  // 4. Whisper conversational message replies via whisper without touching task queue
  const rWhisper = await handler.handleIncomingMessage({
    username: 'Samn_7',
    message: 'what are you doing?',
    channel: 'whisper',
  });
  assert.equal(rWhisper.handled, true);
  assert.equal(rWhisper.mode, 'chat_reply');
  assert.equal(whispered.length, 1);
  assert.equal(whispered[0].user, 'Samn_7');

  // 5. Explicit action command still enqueues autonomous task
  const rTask = await handler.handleIncomingMessage({
    username: 'Samn_7',
    message: 'hey DimpyKhurana, can you mine 16 coal',
  });
  assert.equal(rTask.handled, true);
  assert.equal(rTask.mode, 'autonomous_task');
  assert.equal(enqueueCount, 1);

  // 6. Unauthorized stranger still rejected without calling LLM
  const rUnauth = await handler.handleIncomingMessage({
    username: 'Griefer',
    message: 'hi DimpyKhurana',
  });
  assert.equal(rUnauth.handled, false);
  assert.equal(rUnauth.reason, 'unauthorized');
  assert.equal(llmCalls.length, 3);

  mem.close();
});

test('CompanionChatResponder throttles spam and falls back cleanly on LLM failure', async () => {
  const cfg = buildConfig({
    MC_USERNAME: 'DimpyKhurana',
    CHAT_REPLY_COOLDOWN_MS: '5000',
  });
  let shouldThrow = true;
  const responder = new CompanionChatResponder({
    config: cfg,
    logger: { warn: () => {}, info: () => {} },
    openrouter: {
      async chatCompletion() {
        if (shouldThrow) throw new Error('RATE_LIMITED');
        return { content: 'All good now!' };
      },
    },
    taskManager: { getStatusSnapshot: () => ({ activeTask: null, queuedCount: 0 }) },
    connectionManager: {
      getBot: () => ({
        entity: { position: new Vec3(5, 65, -2) },
        health: 20,
        food: 20,
        game: { dimension: 'overworld' },
        time: { isDay: true },
        inventory: { items: () => [] },
        players: {},
      }),
      getStatus: () => ({ status: 'connected' }),
    },
  });

  const first = await responder.generateReply({
    speaker: 'Samn_7',
    channel: 'chat',
    message: 'where are you?',
  });
  assert.equal(first.ok, true);
  assert.equal(first.source, 'fallback_error');
  assert.match(first.reply, /\(5, 65, -2\)/);

  const throttled = await responder.generateReply({
    speaker: 'Samn_7',
    channel: 'chat',
    message: 'hi again',
  });
  assert.equal(throttled.ok, false);
  assert.equal(throttled.reason, 'cooldown');
});

test('TerminalPrompt routes bare lines to autonomous tasks (companion chat stays in Minecraft chat)', async () => {
  const cfg = buildConfig({
    MC_USERNAME: 'DimpyKhurana',
    OPENROUTER_API_KEY: 'test-key',
  });
  const sentToMinecraft = [];
  const enqueued = [];
  const fakeBot = {
    username: 'DimpyKhurana',
    health: 20,
    food: 20,
    entity: { position: new Vec3(0, 64, 0) },
    inventory: { slots: [], items: () => [] },
    chat: (m) => sentToMinecraft.push(m),
  };
  const fakeConnectionManager = Object.assign(new EventEmitter(), {
    getBot: () => fakeBot,
    isConnected: () => true,
    getStatus: () => ({ status: 'connected', host: 'demo', port: 25565, username: 'DimpyKhurana' }),
  });
  const fakeTaskManager = Object.assign(new EventEmitter(), {
    getStatusSnapshot: () => ({ activeTask: { id: 't1', instruction: 'mine 10 iron_ore', status: 'running' }, queuedCount: 0 }),
    getRecentThoughts: () => [],
    enqueueTask: (t) => {
      enqueued.push(t);
      return { id: 't2', ...t };
    },
  });

  const handler = new ChatHandler({
    config: cfg,
    logger: { warn: () => {}, info: () => {} },
    taskManager: fakeTaskManager,
    connectionManager: fakeConnectionManager,
    openrouter: {
      async chatCompletion() {
        return { content: 'Still mining iron ore, doing fine here!' };
      },
    },
  });

  const input = new PassThrough();
  const output = new PassThrough();
  let printed = '';
  output.on('data', (c) => {
    printed += c.toString();
  });

  const cli = new TerminalPrompt({
    config: cfg,
    connectionManager: fakeConnectionManager,
    taskManager: fakeTaskManager,
    chatHandler: handler,
    input,
    output,
  });
  cli.start();

  await cli.handleLine('/chat how is it going?');
  assert.match(printed, /\[CHAT\] DimpyKhurana: Still mining iron ore/);
  assert.equal(enqueued.length, 0);
  assert.equal(sentToMinecraft.length, 0, 'Terminal chat must not leak to Minecraft public chat');

  await cli.handleLine('what are you doing?');
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].instruction, 'what are you doing?');

  await cli.handleLine('collect 16 oak logs');
  assert.equal(enqueued.length, 2);
  assert.equal(enqueued[1].instruction, 'collect 16 oak logs');

  cli.stop();
});

test('Public conversation and aliases allow chatting in-game without granting command permissions', async () => {
  const { buildSystemPrompt } = require('../src/ai/prompts');
  const cfg = buildConfig({
    MC_USERNAME: 'DimpyKhurana',
    AUTHORIZED_PLAYERS: 'Samn_7',
    ALLOW_ALL_PLAYERS: 'false',
    CHAT_PUBLIC_CONVERSATION: 'true',
    CHAT_ALLOW_AUTONOMOUS_CHAT: 'true',
    CHAT_ALIASES: 'Dimpy,@Dimpy',
    CHAT_COOLDOWN_MS: '0',
    CHAT_REPLY_COOLDOWN_MS: '0',
  });

  const sysPrompt = buildSystemPrompt({ botUsername: 'DimpyKhurana', config: cfg });
  assert.match(sysPrompt, /full permission to use send_chat/i);

  const sentChats = [];
  let enqueued = 0;
  let stopped = false;
  const fakeBot = {
    username: 'DimpyKhurana',
    health: 20,
    food: 20,
    entity: { position: new Vec3(0, 64, 0) },
    players: { DimpyKhurana: {}, suzuu: {} },
    inventory: { slots: [], items: () => [] },
    chat: (m) => sentChats.push(m),
  };

  const handler = new ChatHandler({
    config: cfg,
    logger: { warn: () => {}, info: () => {} },
    taskManager: {
      enqueueTask: (t) => {
        enqueued += 1;
        return { id: 't1', ...t };
      },
      cancelAllTasks: () => {
        stopped = true;
      },
      getStatusSnapshot: () => ({ activeTask: null, queuedCount: 0 }),
    },
    connectionManager: { getBot: () => fakeBot, isConnected: () => true, getStatus: () => ({ status: 'connected' }) },
    openrouter: {
      async chatCompletion() {
        return { content: 'Hey suzuu, I am just passing through nearby!' };
      },
    },
  });

  // Non-authorized player can converse using alias
  const chatRes = await handler.handleIncomingMessage({
    username: 'suzuu',
    message: 'hey Dimpy what are you doing?',
  });
  assert.equal(chatRes.handled, true);
  assert.equal(chatRes.mode, 'chat_reply');
  assert.equal(enqueued, 0);
  assert.match(sentChats[sentChats.length - 1], /Hey suzuu/);

  // Non-authorized player STILL cannot execute world commands or instant control commands
  const mineCmd = await handler.handleIncomingMessage({
    username: 'suzuu',
    message: 'Dimpy mine 10 diamond',
  });
  assert.equal(mineCmd.handled, false);
  assert.equal(mineCmd.reason, 'unauthorized');
  assert.equal(enqueued, 0);

  const stopCmd = await handler.handleIncomingMessage({
    username: 'suzuu',
    message: '@Dimpy stop',
  });
  assert.equal(stopCmd.handled, false);
  assert.equal(stopCmd.reason, 'unauthorized');
  assert.equal(stopped, false);
});

test('ChatHandler auto-accepts TPA from authorized players only and handles tpaccept commands', async () => {
  const cfg = buildConfig({
    MC_USERNAME: 'DimpyKhurana',
    AUTHORIZED_PLAYERS: 'Samn_7',
    ALLOW_ALL_PLAYERS: 'false',
    CHAT_PUBLIC_CONVERSATION: 'true',
    CHAT_AUTO_ACCEPT_TPA: 'true',
    CHAT_COOLDOWN_MS: '0',
  });

  const sentChats = [];
  const fakeBot = Object.assign(new EventEmitter(), {
    username: 'DimpyKhurana',
    entity: { position: new Vec3(0, 64, 0) },
    chat: (m) => sentChats.push(m),
  });

  let enqueueCount = 0;
  const handler = new ChatHandler({
    config: cfg,
    logger: { warn: () => {}, info: () => {} },
    taskManager: {
      enqueueTask: () => {
        enqueueCount += 1;
        return { id: 't1' };
      },
      getStatusSnapshot: () => ({ activeTask: null, queuedCount: 0 }),
    },
    connectionManager: { getBot: () => fakeBot, isConnected: () => true },
  });
  handler.attachToBot(fakeBot);

  // Authorized player TPA system message triggers /tpaccept automatically
  fakeBot.emit('messagestr', '§6Samn_7§r has requested to teleport to you.', 'system');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sentChats.includes('/tpaccept'), true);

  // Unauthorized player TPA system message is ignored
  sentChats.length = 0;
  fakeBot.emit('messagestr', 'suzuu has requested to teleport to you.', 'system');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sentChats.includes('/tpaccept'), false);

  // Spoofed player chat line <Samn_7> must not trigger system handler
  fakeBot.emit('messagestr', '<Samn_7> suzuu has requested to teleport to you.', 'chat');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sentChats.length, 0);

  // Explicit authorized chat command "can you accept my tp request?" executes /tpaccept directly
  const askTp = await handler.handleIncomingMessage({
    username: 'Samn_7',
    message: '@DimpyKhurana can you accept my tp request?',
  });
  assert.equal(askTp.handled, true);
  assert.equal(askTp.command, 'tpaccept');
  assert.equal(enqueueCount, 0);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sentChats.includes('/tpaccept'), true);
});

test('Terminal goal-resume commands with trailing questions route as tasks and chat avoids dangling cutoffs', async () => {
  assert.equal(
    classifyMessageIntent("right get back to the goal of killing the dragon what's the progress?").intent,
    'task'
  );
  assert.equal(classifyMessageIntent('back to killing the dragon').intent, 'task');
  assert.equal(classifyMessageIntent('resume slaying the ender dragon').intent, 'task');
  assert.equal(classifyMessageIntent("what's the status?").intent, 'chat');
  assert.equal(classifyMessageIntent("what's the progress?").intent, 'chat');
  assert.equal(classifyMessageIntent('did you get back to base?').intent, 'chat');

  const clipped = sanitizeChatReply(
    "I'm hanging out at (-34, 67, 33) in the overworld. Health's down to ~13, hunger's okay at 15, and I'm",
    { botName: 'DimpyKhurana', maxLength: 500 }
  );
  assert.equal(clipped.endsWith("I'm"), false);
  assert.equal(clipped.endsWith('.'), true);

  const cfg = buildConfig({ MC_USERNAME: 'DimpyKhurana', CHAT_REPLY_COOLDOWN_MS: '0' });
  const capturedCalls = [];
  const fakeBot = {
    username: 'DimpyKhurana',
    health: 13,
    food: 15,
    game: { dimension: 'overworld' },
    entity: { position: new Vec3(-34, 67, 33) },
    entities: {},
    inventory: { slots: [], items: () => [] },
    time: { timeOfDay: 14000 },
  };
  const enqueued = [];
  const handler = new ChatHandler({
    config: cfg,
    logger: { warn: () => {}, info: () => {} },
    taskManager: {
      enqueueTask: (t) => {
        enqueued.push(t.instruction);
        return { id: 't_dragon' };
      },
      getStatusSnapshot: () => ({ activeTask: null, queuedCount: 0 }),
      getRecentThoughts: () => [],
    },
    connectionManager: { getBot: () => fakeBot, isConnected: () => true },
    openrouter: {
      chatCompletion: async (req) => {
        capturedCalls.push(req);
        return { content: "All good at (-34, 67, 33), just keeping watch." };
      },
    },
  });

  const input = new PassThrough();
  const output = new PassThrough();
  const prompt = new TerminalPrompt({
    config: cfg,
    chatHandler: handler,
    connectionManager: { getBot: () => fakeBot, isConnected: () => true },
    input,
    output,
  });

  const statusChat = await handler.companionChat.generateReply({
    speaker: 'Samn_7',
    channel: 'terminal',
    message: "what's the status?",
    bypassCooldown: true,
  });
  assert.equal(statusChat.ok, true);
  assert.ok(capturedCalls[0].maxTokens >= 700);

  const terminalLine = await prompt.handleLine("what's the status?");
  assert.equal(terminalLine.command, 'objective');
  assert.equal(enqueued.length, 1);

  const taskRes = await prompt.handleLine("right get back to the goal of killing the dragon what's the progress?");
  assert.equal(taskRes.command, 'objective');
  assert.equal(enqueued.length, 2);
  assert.match(enqueued[1], /killing the dragon/);
});
