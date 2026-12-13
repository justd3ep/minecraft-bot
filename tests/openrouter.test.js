'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildConfig, getPublicConfig, validateConfig } = require('../src/utils/config');
const { redactSecrets } = require('../src/utils/logger');
const { OpenRouterClient, OpenRouterError } = require('../src/ai/openrouter');

function makeTestConfig(overrides = {}) {
  return buildConfig({
    OPENROUTER_API_KEY: 'sk-or-v1-super-secret-test-key-123456',
    OPENROUTER_MODEL: 'openai/gpt-4o-mini',
    OPENROUTER_MAX_RETRIES: '2',
    OPENROUTER_TIMEOUT_MS: '5000',
    LLM_PROVIDER: 'openrouter',
    LLM_FALLBACK_ENABLED: 'false',
    NOUS_API_KEY: '',
    ...overrides,
  });
}

test('OpenRouter uses configurable low reasoning effort and reports output truncation', async () => {
  for (const effort of ['low', 'minimal', 'default']) {
    let body;
    const cfg = makeTestConfig({ OPENROUTER_REASONING_EFFORT: effort });
    const client = new OpenRouterClient(cfg, { fetchImpl: async (_, opts) => {
      body = JSON.parse(opts.body);
      return { ok: true, status: 200, text: async () => JSON.stringify({
        choices: [{ finish_reason: 'length', message: { role: 'assistant', content: '', reasoning: 'Thinking' } }],
        usage: { completion_tokens: 1500, completion_tokens_details: { reasoning_tokens: 1499 } },
      }) };
    } });
    const result = await client.chatCompletion({ messages: [{ role: 'user', content: 'repair house' }] });
    assert.deepEqual(body.reasoning, effort === 'default' ? undefined : { effort });
    assert.equal(result.finishReason, 'length');
    assert.equal(result.usage.reasoningTokens, 1499);
  }
  assert.equal(makeTestConfig({ OPENROUTER_REASONING_EFFORT: '' }).openrouter.reasoningEffort, 'low');
});

test('reasoning context is replayable and per-request minimal effort leaves the configured default intact', async () => {
  let body;
  const config = makeTestConfig();
  const client = new OpenRouterClient(config, { fetchImpl: async (_, opts) => {
    body = JSON.parse(opts.body);
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{
      message: { role: 'assistant', content: '', reasoning: 'Continue the same design from these coordinates.' }, finish_reason: 'length',
    }] }) };
  } });
  const result = await client.chatCompletion({ messages: [{ role: 'user', content: 'Build' }], reasoningEffort: 'minimal', maxTokens: 3000 });
  assert.deepEqual(body.reasoning, { effort: 'minimal' });
  assert.equal(body.max_tokens, 3000);
  assert.equal(config.openrouter.reasoningEffort, 'low');
  assert.equal(result.rawAssistantMessage.reasoning, result.reasoning);
});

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
  assert.deepEqual(JSON.parse(res.rawAssistantMessage.tool_calls[0].function.arguments), {});
});

test('invalid JSON provider errors stop after one request, including with fallback enabled', async () => {
  const cfg = makeTestConfig({ LLM_FALLBACK_ENABLED: 'true', NOUS_API_KEY: 'test-nous', NOUS_MODEL: 'test-model' });
  let requests = 0;
  const client = new OpenRouterClient(cfg, { fetchImpl: async () => {
    requests += 1;
    return { ok: false, status: 400, headers: new Map(), text: async () => JSON.stringify({
      error: { message: 'Provider returned error', metadata: { raw: JSON.stringify({
        error: { message: '`arguments` must be valid JSON', type: 'invalid_request_error' },
      }) } },
    }) };
  } });
  await assert.rejects(() => client.chatCompletion({ messages: [{ role: 'user', content: 'repair house' }] }),
    err => err.code === 'BAD_REQUEST' && !err.retryable);
  assert.equal(requests, 1);
  assert.equal(client.getUsageStats().session.requests, 1);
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

test('OpenRouterClient supports 2nd Nous API location, direct rate-limit switch, and secret redaction', async () => {
  const cfg = makeTestConfig({
    LLM_PROVIDER: 'openrouter',
    LLM_FALLBACK_ENABLED: 'true',
    OPENROUTER_MAX_RETRIES: '3',
    NOUS_API_KEY: 'sk-nous-test-secret-key-987654',
    NOUS_MODEL: 'upstage/solar-mini-4-5:free',
    NOUS_BASE_URL: 'https://inference-api.nousresearch.com/v1',
    NOUS_MIN_REQUEST_INTERVAL_MS: '0',
  });

  const pub = getPublicConfig(cfg);
  assert.equal(pub.nous.hasApiKey, true);
  assert.equal(pub.nous.model, 'upstage/solar-mini-4-5:free');
  assert.equal(pub.nous.baseUrl, 'https://inference-api.nousresearch.com/v1');
  assert.equal(pub.nous.apiKey, undefined);

  const calls = [];
  const client = new OpenRouterClient(cfg, {
    fetchImpl: async (url, opts) => {
      const body = JSON.parse(opts.body);
      calls.push({ url, auth: opts.headers.Authorization, model: body.model, tags: body.tags });
      if (url.startsWith('https://openrouter.ai')) {
        return {
          ok: false,
          status: 429,
          headers: new Map(),
          text: async () => JSON.stringify({ error: { message: 'Rate limit exceeded: free-models-per-day-high-balance.' } }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Map(),
        text: async () =>
          JSON.stringify({
            model: body.model,
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'From Nous!' } }],
          }),
      };
    },
  });

  // Immediate switch from OpenRouter -> 2nd API (Nous) without retrying OpenRouter 4 times
  const fallbackRes = await client.chatCompletion({ messages: [{ role: 'user', content: 'Hi' }] });
  assert.equal(fallbackRes.content, 'From Nous!');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].tags, undefined);
  assert.equal(calls[1].url, 'https://inference-api.nousresearch.com/v1/chat/completions');
  assert.equal(calls[1].auth, 'Bearer sk-nous-test-secret-key-987654');
  assert.equal(calls[1].model, 'upstage/solar-mini-4-5:free');
  assert.ok(Array.isArray(calls[1].tags) && calls[1].tags.some((t) => t.startsWith('user=')));
  assert.equal(client.getProvider(), 'nous', 'Should switch active provider to nous after failover');

  // Next call goes straight to Nous without hitting OpenRouter again
  const directRes = await client.chatCompletion({ messages: [{ role: 'user', content: 'Hi directly' }] });
  assert.equal(directRes.content, 'From Nous!');
  assert.equal(calls.length, 3);
  assert.equal(calls[2].url, 'https://inference-api.nousresearch.com/v1/chat/completions');

  // Redacts sk-nous-* keys
  const sanitized = redactSecrets('Leaked sk-nous-test-secret-key-987654 here');
  assert.equal(sanitized, 'Leaked [REDACTED] here');
});

test('Nous API enforces under-20 RPM cap and thinking interval pacing', async () => {
  // Default and clamped max stay strictly below 20 RPM
  const defaultNousCfg = makeTestConfig({
    NOUS_API_KEY: 'sk-nous-test',
    NOUS_REQUESTS_PER_MINUTE_LIMIT: '',
    NOUS_MIN_REQUEST_INTERVAL_MS: '',
  });
  assert.equal(defaultNousCfg.nous.requestsPerMinuteLimit, 14);
  assert.equal(defaultNousCfg.nous.minRequestIntervalMs, 4000);

  const clampedNousCfg = makeTestConfig({
    NOUS_API_KEY: 'sk-nous-test',
    NOUS_REQUESTS_PER_MINUTE_LIMIT: '50',
  });
  assert.equal(clampedNousCfg.nous.requestsPerMinuteLimit, 19);

  // Verify spacing between consecutive Nous requests
  const pacedCfg = makeTestConfig({
    LLM_PROVIDER: 'nous',
    NOUS_API_KEY: 'sk-nous-test',
    NOUS_MODEL: 'upstage/solar-mini-4-5:free',
    NOUS_REQUESTS_PER_MINUTE_LIMIT: '14',
    NOUS_MIN_REQUEST_INTERVAL_MS: '80',
  });

  const timestamps = [];
  const client = new OpenRouterClient(pacedCfg, {
    fetchImpl: async () => {
      timestamps.push(Date.now());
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

  await client.chatCompletion({ messages: [{ role: 'user', content: 'step 1' }] });
  await client.chatCompletion({ messages: [{ role: 'user', content: 'step 2' }] });
  assert.equal(timestamps.length, 2);
  assert.ok(timestamps[1] - timestamps[0] >= 70, `Expected >=70ms gap, got ${timestamps[1] - timestamps[0]}ms`);
});

test('OpenRouterClient stops provider ping-ponging on daily limit and waits cooldown on transient 429', async () => {
  const cfg = makeTestConfig({
    LLM_PROVIDER: 'openrouter',
    LLM_FALLBACK_ENABLED: 'true',
    OPENROUTER_API_KEY: 'sk-or-test',
    NOUS_API_KEY: 'sk-nous-test',
    NOUS_BASE_URL: 'https://inference-api.nousresearch.com/v1',
    NOUS_MODEL: 'upstage/solar-mini-4-5:free',
    NOUS_REQUESTS_PER_MINUTE_LIMIT: '14',
    NOUS_MIN_REQUEST_INTERVAL_MS: '10',
  });

  const callLog = [];
  let nousCalls = 0;

  const client = new OpenRouterClient(cfg, {
    fetchImpl: async (url) => {
      const target = String(url);
      callLog.push({ target, at: Date.now() });

      if (target.includes('openrouter.ai')) {
        return {
          ok: false,
          status: 429,
          headers: new Map(),
          text: async () =>
            JSON.stringify({
              error: { message: 'Rate limit exceeded: free-models-per-day-high-balance.' },
            }),
        };
      }

      nousCalls += 1;
      if (nousCalls === 1) {
        return {
          ok: false,
          status: 429,
          headers: { get: (name) => (String(name).toLowerCase() === 'retry-after' ? '0.05' : null) },
          text: async () =>
            JSON.stringify({
              error: { message: "Hold up for a bit, you've exceeded the rate limit on your API key." },
            }),
        };
      }

      return {
        ok: true,
        status: 200,
        headers: new Map(),
        text: async () =>
          JSON.stringify({
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Recovered on Nous' } }],
          }),
      };
    },
  });

  // Verify default retry-after backoff is 20s when provider omits Retry-After header
  const defaultRateErr = client._classifyHttpError(
    429,
    new Map(),
    JSON.stringify({ error: { message: "Hold up for a bit, you've exceeded the rate limit on your API key." } }),
    'Nous API'
  );
  assert.equal(defaultRateErr.code, 'RATE_LIMITED');
  assert.equal(defaultRateErr.details.retryAfterMs, 20000);

  // Call 1: OpenRouter hits daily limit -> switches directly to Nous and succeeds
  const firstRes = await client.chatCompletion({
    messages: [{ role: 'user', content: 'ping 1' }],
  });
  assert.equal(firstRes.content, 'Recovered on Nous');
  // Wait: on first call, nousCalls === 1 actually failed once with 429, so if OpenRouter was put on
  // cooldown first, client should NOT ping-pong back to OpenRouter; instead it waits on Nous and retries Nous!
  assert.equal(client.getProvider(), 'nous');
  const openrouterCount = callLog.filter((entry) => entry.target.includes('openrouter.ai')).length;
  assert.equal(openrouterCount, 1, 'Should not ping-pong back to OpenRouter after daily limit');
  assert.equal(nousCalls, 2, 'Should wait and retry Nous when OpenRouter is on daily cooldown');
  assert.ok(client._providerCooldownUntil.openrouter > Date.now(), 'OpenRouter should be placed on long cooldown');

  const nousFirst = callLog.find((entry) => entry.target.includes('nousresearch.com'));
  const nousSecond = callLog.filter((entry) => entry.target.includes('nousresearch.com'))[1];
  const waitMs = nousSecond.at - nousFirst.at;
  assert.ok(waitMs >= 900, `Expected cooldown wait >=900ms before retrying Nous, got ${waitMs}ms`);
});
