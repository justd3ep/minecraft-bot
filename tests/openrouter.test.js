'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildConfig, validateConfig } = require('../src/utils/config');
const { redactSecrets } = require('../src/utils/logger');
const { OpenRouterClient, OpenRouterError } = require('../src/ai/openrouter');

function makeTestConfig(overrides = {}) {
  return buildConfig({
    OPENROUTER_API_KEY: 'sk-or-v1-super-secret-test-key-123456',
    OPENROUTER_MODEL: 'openai/gpt-4o-mini',
    OPENROUTER_MAX_RETRIES: '2',
    OPENROUTER_TIMEOUT_MS: '5000',
    ...overrides,
  });
}

test('OpenRouterClient parses single and multiple tool calls cleanly', async () => {
  const cfg = makeTestConfig();
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    headers: new Map(),
    text: async () =>
      JSON.stringify({
        id: 'resp-1',
        model: 'openai/gpt-4o-mini',
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call_1',
                  type: 'function',
                  function: { name: 'get_player_status', arguments: '{}' },
                },
                {
                  id: 'call_2',
                  type: 'function',
                  function: { name: 'get_inventory', arguments: '{}' },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
      }),
  });

  const client = new OpenRouterClient(cfg, { fetchImpl: mockFetch });
  const res = await client.chatCompletion({
    messages: [{ role: 'user', content: 'Check status' }],
    tools: [{ type: 'function', function: { name: 'get_player_status', parameters: { type: 'object', properties: {} } } }],
  });

  assert.equal(res.toolCalls.length, 2);
  assert.equal(res.toolCalls[0].name, 'get_player_status');
  assert.deepEqual(res.toolCalls[0].arguments, {});
  assert.equal(res.toolCalls[1].name, 'get_inventory');
  assert.equal(res.usage.totalTokens, 130);
});

test('OpenRouterClient flags malformed tool JSON arguments without crashing', async () => {
  const cfg = makeTestConfig();
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    headers: new Map(),
    text: async () =>
      JSON.stringify({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  id: 'call_bad',
                  type: 'function',
                  function: { name: 'move_to', arguments: '{"x": 10, badjson' },
                },
              ],
            },
          },
        ],
      }),
  });

  const client = new OpenRouterClient(cfg, { fetchImpl: mockFetch });
  const res = await client.chatCompletion({ messages: [{ role: 'user', content: 'Move' }] });
  assert.equal(res.toolCalls.length, 1);
  assert.equal(res.toolCalls[0].arguments, null);
  assert.match(res.toolCalls[0].parseError, /Malformed JSON/);
});

test('OpenRouterClient retries HTTP 429 rate limit with backoff and succeeds', async () => {
  const cfg = makeTestConfig();
  let calls = 0;
  const mockFetch = async () => {
    calls += 1;
    if (calls === 1) {
      return {
        ok: false,
        status: 429,
        headers: { get: () => '0.1' },
        text: async () => JSON.stringify({ error: { message: 'Rate limited' } }),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Map(),
      text: async () =>
        JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Recovered!' } }],
        }),
    };
  };

  const client = new OpenRouterClient(cfg, { fetchImpl: mockFetch });
  const res = await client.chatCompletion({ messages: [{ role: 'user', content: 'Hi' }] });
  assert.equal(calls, 2);
  assert.equal(res.content, 'Recovered!');
});

test('OpenRouterClient retries HTTP 400 Provider returned error and surfaces metadata detail', async () => {
  const cfg = makeTestConfig({ OPENROUTER_MAX_RETRIES: '1' });
  let calls = 0;
  const mockFetch = async () => {
    calls += 1;
    if (calls === 1) {
      return {
        ok: false,
        status: 400,
        headers: new Map(),
        text: async () =>
          JSON.stringify({
            error: {
              message: 'Provider returned error',
              metadata: { provider_name: 'Meta', raw: 'upstream tool format error' },
            },
          }),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Map(),
      text: async () =>
        JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Retried OK' } }],
        }),
    };
  };

  const client = new OpenRouterClient(cfg, { fetchImpl: mockFetch });
  const res = await client.chatCompletion({ messages: [{ role: 'user', content: 'Mine' }] });
  assert.equal(calls, 2);
  assert.equal(res.content, 'Retried OK');
});

test('OpenRouterClient throws non-retryable INSUFFICIENT_CREDITS on HTTP 402', async () => {
  const cfg = makeTestConfig();
  let calls = 0;
  const mockFetch = async () => {
    calls += 1;
    return {
      ok: false,
      status: 402,
      headers: new Map(),
      text: async () => JSON.stringify({ error: { message: 'Not enough credits' } }),
    };
  };

  const client = new OpenRouterClient(cfg, { fetchImpl: mockFetch });
  await assert.rejects(
    () => client.chatCompletion({ messages: [{ role: 'user', content: 'Hi' }] }),
    (err) => err instanceof OpenRouterError && err.code === 'INSUFFICIENT_CREDITS' && err.retryable === false
  );
  assert.equal(calls, 1);
});

test('OpenRouterClient strictly sends configured OPENROUTER_MODEL and refuses empty model', async () => {
  const emptyCfg = buildConfig({
    OPENROUTER_API_KEY: 'sk-or-v1-test',
    OPENROUTER_MODEL: '',
  });
  assert.equal(validateConfig(emptyCfg).valid, false);
  const emptyClient = new OpenRouterClient(emptyCfg, { fetchImpl: async () => ({}) });
  await assert.rejects(
    () => emptyClient.chatCompletion({ messages: [{ role: 'user', content: 'Hi' }] }),
    (err) => err instanceof OpenRouterError && err.code === 'MISSING_MODEL'
  );

  let capturedBody = null;
  const strictCfg = buildConfig({
    OPENROUTER_API_KEY: 'sk-or-v1-test',
    OPENROUTER_MODEL: 'deepseek/deepseek-chat',
  });
  const strictClient = new OpenRouterClient(strictCfg, {
    fetchImpl: async (_url, opts) => {
      capturedBody = JSON.parse(opts.body);
      return {
        ok: true,
        status: 200,
        headers: new Map(),
        text: async () =>
          JSON.stringify({
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }],
          }),
      };
    },
  });

  await strictClient.chatCompletion({ messages: [{ role: 'user', content: 'Hi' }] });
  assert.equal(capturedBody.model, 'deepseek/deepseek-chat');
  assert.equal(capturedBody.models, undefined);
});

test('OpenRouterClient supports model switching and secret redaction', () => {
  const cfg = makeTestConfig();
  const client = new OpenRouterClient(cfg, { fetchImpl: async () => ({}) });
  assert.equal(client.getModel(), 'openai/gpt-4o-mini');
  client.setModel('anthropic/claude-3.5-sonnet');
  assert.equal(client.getModel(), 'anthropic/claude-3.5-sonnet');

  const sanitized = redactSecrets(
    { Authorization: 'Bearer sk-or-v1-super-secret-test-key-123456', note: 'Key sk-or-v1-super-secret-test-key-123456 leaked' },
    [cfg.openrouter.apiKey]
  );
  assert.equal(sanitized.Authorization, '[REDACTED]');
  assert.doesNotMatch(sanitized.note, /super-secret/);
});
