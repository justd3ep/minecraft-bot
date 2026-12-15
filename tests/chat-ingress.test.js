'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { buildConfig } = require('../src/utils/config');
const { ChatHandler } = require('../src/chat/chat-handler');

const ownerUuid = '11111111-1111-1111-1111-111111111111';
const strangerUuid = '22222222-2222-2222-2222-222222222222';
const flush = () => new Promise(resolve => setImmediate(resolve));

function setup() {
  const config = buildConfig({ MC_USERNAME: 'suzuu', BOT_CHAT_PREFIX: '@OldName', AUTHORIZED_PLAYERS: 'Cigaro',
    ALLOW_ALL_PLAYERS: 'false', CHAT_CONVERSATION_ENABLED: 'false', CHAT_COOLDOWN_MS: '0' });
  const bot = Object.assign(new EventEmitter(), { username: 'suzuu', entity: {},
    players: { Cigaro: { uuid: ownerUuid }, Stranger: { uuid: strangerUuid }, suzuu: { uuid: '33333333-3333-3333-3333-333333333333' } },
    sent: [], chat(text) { this.sent.push(text); },
  });
  const queued = [], logs = [];
  const handler = new ChatHandler({ config, logger: Object.fromEntries(['info', 'warn', 'error', 'debug'].map(level => [level, text => logs.push(text)])),
    taskManager: { enqueueTask: task => { queued.push(task); return { ...task, id: 'task-' + queued.length }; } },
    connectionManager: { getBot: () => bot },
  });
  handler.attachToBot(bot);
  return { bot, handler, queued, logs };
}

test('authorization alone does not address a task; current bot name works despite an old configured prefix', async () => {
  const { handler, queued, logs } = setup();
  const ignored = await handler.handleIncomingMessage({ username: 'Cigaro', message: 'build a tower' });
  assert.equal(ignored.reason, 'not_addressed'); assert.equal(queued.length, 0);
  assert.ok(logs.some(line => /Ignored unaddressed.*@suzuu/.test(line)));
  const accepted = await handler.handleIncomingMessage({ username: 'cigaro', message: '@suzuu build a tower' });
  assert.equal(accepted.mode, 'autonomous_task'); assert.equal(queued[0].instruction, 'build a tower');
});

test('modern player messages route by sender UUID even if the legacy chat event never fires', async () => {
  const { bot, queued } = setup();
  bot.emit('messagestr', '[Owner] Cigaro » @suzuu build a tower', 'chat', {
    translate: 'chat.type.text', with: [{ text: '[Owner] Cigaro' }, { text: '@suzuu build a tower' }],
  }, ownerUuid.replaceAll('-', ''), null);
  await flush();
  assert.equal(queued.length, 1); assert.equal(queued[0].requestedBy, 'Cigaro'); assert.equal(queued[0].instruction, 'build a tower');
});

test('legacy and modern notifications for one packet execute exactly once, while distinct repeats remain valid', async () => {
  const { bot, queued } = setup();
  const packet = { translate: 'chat.type.text', with: [{ text: 'Cigaro' }, { text: '@suzuu build a tower' }] };
  bot.emit('chat', 'Cigaro', '@suzuu build a tower', 'chat.type.text', packet);
  bot.emit('messagestr', '<Cigaro> @suzuu build a tower', 'chat', packet, ownerUuid, true);
  await flush(); assert.equal(queued.length, 1);
  bot.emit('messagestr', '<Cigaro> @suzuu build a tower', 'chat', { ...packet }, ownerUuid, true);
  await flush(); assert.equal(queued.length, 2);
});

test('sender UUID overrides a forged display name; invalid signatures and unknown senders cannot fall back to legacy authorization', async () => {
  const { bot, queued } = setup();
  const message = '@suzuu build a tower';
  const forged = { translate: 'chat.type.text', with: [{ text: 'Cigaro' }, { text: message }] };
  bot.emit('chat', 'Cigaro', message, 'chat.type.text', forged);
  bot.emit('messagestr', '<Cigaro> ' + message, 'chat', forged, strangerUuid, null);
  const invalid = { ...forged };
  bot.emit('chat', 'Cigaro', message, 'chat.type.text', invalid);
  bot.emit('messagestr', '<Cigaro> ' + message, 'chat', invalid, ownerUuid, false);
  const unknown = { ...forged };
  bot.emit('chat', 'Cigaro', message, 'chat.type.text', unknown);
  bot.emit('messagestr', '<Cigaro> ' + message, 'chat', unknown, '44444444-4444-4444-4444-444444444444', null);
  const unparsed = { text: '<Cigaro> ' + message };
  bot.emit('chat', 'Cigaro', message, null, unparsed);
  bot.emit('messagestr', '<Cigaro> ' + message, 'chat', unparsed, strangerUuid, null);
  await flush(); assert.equal(queued.length, 0);
});

test('private translated messages need no public mention and action bars cannot start tasks', async () => {
  const { bot, queued } = setup();
  bot.emit('messagestr', 'Cigaro whispers to you: build a tower', 'chat', {
    translate: 'commands.message.display.incoming', with: [{ text: 'Cigaro' }, { text: 'build a tower' }],
  }, ownerUuid, null);
  bot.emit('messagestr', '<Cigaro> @suzuu build a tower', 'game_info', {
    translate: 'chat.type.text', with: [{ text: 'Cigaro' }, { text: '@suzuu build a tower' }],
  }, ownerUuid, null);
  await flush(); assert.equal(queued.length, 1); assert.equal(queued[0].instruction, 'build a tower');
});

test('legacy vanilla chat and whispers still work; plain system text does not impersonate an authorized command', async () => {
  const { bot, queued } = setup();
  bot.emit('chat', 'Cigaro', '@suzuu build a tower');
  bot.emit('whisper', 'Cigaro', 'build a bridge');
  bot.emit('messagestr', '<Cigaro> @suzuu build a castle', 'system');
  await flush(); assert.deepEqual(queued.map(task => task.instruction), ['build a tower', 'build a bridge']);
});

test('custom player format can use UUID-backed rendering, and reconnect removes old listeners', async () => {
  const { bot, handler, queued } = setup();
  bot.emit('messagestr', '[Owner] Cigaro » @suzuu build a tower', 'chat', { text: '[Owner] Cigaro » @suzuu build a tower' }, ownerUuid, null);
  await flush(); assert.equal(queued.length, 1);
  const next = Object.assign(new EventEmitter(), { username: 'suzuu', players: {}, entity: {} });
  handler.attachToBot(next);
  assert.equal(bot.listenerCount('chat'), 0); assert.equal(bot.listenerCount('messagestr'), 0);
  handler.attachToBot(next); assert.equal(next.listenerCount('chat'), 1);
});

test('async chat failures are logged instead of becoming unhandled rejections', async () => {
  const { bot, handler, logs } = setup();
  handler.taskManager.enqueueTask = () => { throw Error('queue unavailable'); };
  bot.emit('chat', 'Cigaro', '@suzuu build a tower');
  await flush(); assert.ok(logs.some(line => /Minecraft chat handling failed: queue unavailable/.test(line)));
});
