'use strict';

const { parseToolArguments } = require('../utils/validation');

class OpenRouterError extends Error {
  constructor(message, { code = 'OPENROUTER_ERROR', status = 0, retryable = false, details = null } = {}) {
    super(message);
    this.name = 'OpenRouterError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    this.details = details;
  }
}

function sleep(ms, abortSignal = null) {
  return new Promise((resolve) => {
    if (abortSignal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    if (abortSignal) {
      abortSignal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * Dedicated OpenRouter API client (OpenAI-compatible chat completions with tool calling).
 */
class OpenRouterClient {
  constructor(config, { logger, memoryManager, fetchImpl } = {}) {
    this.config = config;
    this.logger = logger;
    this.memoryManager = memoryManager;
    this.fetch = fetchImpl || globalThis.fetch;

    if (typeof this.fetch !== 'function') {
      throw new Error('Global fetch is unavailable. Node.js 18+ is required.');
    }

    this.requestTimestamps = [];
    this._rateState = {
      openrouter: { timestamps: [], lastRequestAt: 0 },
      nous: { timestamps: [], lastRequestAt: 0 },
    };
    this._providerCooldownUntil = {
      openrouter: 0,
      nous: 0,
    };
    this._modelsWithoutCacheControl = new Set();
    const savedCooldowns = this.memoryManager?.getFact?.('provider_cooldowns');
    if (savedCooldowns) {
      try {
        const parsed = JSON.parse(savedCooldowns);
        const now = Date.now();
        if (Number(parsed.openrouter) > now) this._providerCooldownUntil.openrouter = Number(parsed.openrouter);
        if (Number(parsed.nous) > now) this._providerCooldownUntil.nous = Number(parsed.nous);
      } catch (_err) {
        // Ignore corrupt persisted cooldown JSON
      }
    }
    this.sessionUsage = {
      requests: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      errors: 0,
      lastProvider: this.getProvider(),
      lastModel: this.getModel(),
    };
  }

  getProvider() {
    return this.config.ai?.llmProvider === 'nous' ? 'nous' : 'openrouter';
  }

  getProviderConfig(providerName = null) {
    const name = providerName === 'nous' || (!providerName && this.getProvider() === 'nous')
      ? 'nous'
      : 'openrouter';
    const raw = name === 'nous' ? (this.config.nous || {}) : (this.config.openrouter || {});
    return {
      name,
      label: name === 'nous' ? 'Nous API' : 'OpenRouter',
      isOpenRouter: name === 'openrouter',
      apiKey: raw.apiKey || '',
      model: raw.model || '',
      baseUrl: String(
        raw.baseUrl || (name === 'nous' ? 'https://inference-api.nousresearch.com/v1' : 'https://openrouter.ai/api/v1')
      ).replace(/\/+$/, ''),
      timeoutMs: raw.timeoutMs || this.config.openrouter?.timeoutMs || 90000,
      maxTokens: raw.maxTokens ?? this.config.openrouter?.maxTokens ?? 1500,
      temperature: raw.temperature ?? this.config.openrouter?.temperature ?? 0.2,
      reasoningEffort: raw.reasoningEffort ?? 'low',
      maxRetries: raw.maxRetries ?? this.config.openrouter?.maxRetries ?? 3,
      requestsPerMinuteLimit:
        raw.requestsPerMinuteLimit ??
        (name === 'nous' ? 14 : this.config.ai?.requestsPerMinuteLimit || 20),
      minRequestIntervalMs: raw.minRequestIntervalMs ?? (name === 'nous' ? 4000 : 0),
      appName: this.config.openrouter?.appName || 'Minecraft-AI-Player',
      siteUrl: this.config.openrouter?.siteUrl || 'http://localhost:3001',
    };
  }

  setProvider(providerName) {
    const clean = String(providerName || '').trim().toLowerCase();
    if (clean !== 'openrouter' && clean !== 'nous') {
      throw new OpenRouterError('Provider must be "openrouter" or "nous".', {
        code: 'INVALID_PROVIDER',
      });
    }
    const targetCfg = this.getProviderConfig(clean);
    if (!targetCfg.apiKey) {
      throw new OpenRouterError(
        `${clean === 'nous' ? 'NOUS_API_KEY' : 'OPENROUTER_API_KEY'} is not configured in .env.`,
        { code: 'MISSING_API_KEY', status: 401 }
      );
    }
    if (!targetCfg.model) {
      throw new OpenRouterError(
        `${clean === 'nous' ? 'NOUS_MODEL' : 'OPENROUTER_MODEL'} is not configured in .env.`,
        { code: 'MISSING_MODEL', status: 400 }
      );
    }
    if (!this.config.ai) this.config.ai = {};
    this.config.ai.llmProvider = clean;
    this.sessionUsage.lastProvider = clean;
    this.sessionUsage.lastModel = targetCfg.model;
    if (this.logger) {
      this.logger.info(`Switched active LLM API provider to ${targetCfg.label} (${targetCfg.baseUrl}, model="${targetCfg.model}")`);
    }
    return {
      provider: clean,
      label: targetCfg.label,
      baseUrl: targetCfg.baseUrl,
      model: targetCfg.model,
    };
  }

  getModel() {
    return this.getProviderConfig().model;
  }

  setModel(modelName) {
    const clean = String(modelName || '').trim();
    if (!clean) {
      throw new OpenRouterError('Model name cannot be empty.', { code: 'INVALID_MODEL' });
    }
    const provider = this.getProvider();
    if (provider === 'nous') {
      if (!this.config.nous) this.config.nous = {};
      this.config.nous.model = clean;
    } else {
      this.config.openrouter.model = clean;
    }
    this.sessionUsage.lastModel = clean;
    if (this.logger) {
      this.logger.info(`Switched ${provider} model to "${clean}"`);
    }
    return clean;
  }

  getProviderCooldowns(now = Date.now()) {
    return {
      openrouter: {
        active: this._providerCooldownUntil.openrouter > now,
        remainingMs: Math.max(0, (this._providerCooldownUntil.openrouter || 0) - now),
      },
      nous: {
        active: this._providerCooldownUntil.nous > now,
        remainingMs: Math.max(0, (this._providerCooldownUntil.nous || 0) - now),
      },
    };
  }

  getUsageStats() {
    return {
      session: { ...this.sessionUsage },
      persistent: this.memoryManager ? this.memoryManager.getUsageSummary() : null,
      cooldowns: this.getProviderCooldowns(),
    };
  }

  /**
   * Enforce per-provider minimum thinking interval and sliding-window RPM cap.
   */
  async _waitForRateWindow(providerCfg = null, abortSignal = null) {
    const activeCfg = providerCfg || this.getProviderConfig();
    const providerKey = activeCfg.name === 'nous' ? 'nous' : 'openrouter';
    if (!this._rateState[providerKey]) {
      this._rateState[providerKey] = { timestamps: [], lastRequestAt: 0 };
    }
    const state = this._rateState[providerKey];

    const minIntervalMs = Math.max(0, Number(activeCfg.minRequestIntervalMs) || 0);
    if (minIntervalMs > 0 && state.lastRequestAt > 0) {
      const elapsed = Date.now() - state.lastRequestAt;
      if (elapsed < minIntervalMs) {
        const paceWaitMs = minIntervalMs - elapsed;
        if (this.logger) {
          this.logger.debug(`${activeCfg.label} thinking pace wait: ${paceWaitMs}ms`);
        }
        await sleep(paceWaitMs, abortSignal);
        if (abortSignal?.aborted) {
          throw new OpenRouterError('Request cancelled.', { code: 'CANCELLED', retryable: false });
        }
      }
    }

    const limit = Math.max(1, Number(activeCfg.requestsPerMinuteLimit) || (providerKey === 'nous' ? 16 : 20));
    const now = Date.now();
    state.timestamps = state.timestamps.filter((ts) => now - ts < 60000);
    if (state.timestamps.length >= limit) {
      const oldest = state.timestamps[0];
      const waitMs = Math.max(250, 60000 - (now - oldest) + 50);
      if (this.logger) {
        this.logger.warn(`${activeCfg.label} RPM limit (${limit}/min) reached; waiting ${waitMs}ms`);
      }
      await sleep(waitMs, abortSignal);
      if (abortSignal?.aborted) {
        throw new OpenRouterError('Request cancelled.', { code: 'CANCELLED', retryable: false });
      }
      return this._waitForRateWindow(activeCfg, abortSignal);
    }

    const sentAt = Date.now();
    state.timestamps.push(sentAt);
    state.lastRequestAt = sentAt;
    this.requestTimestamps = state.timestamps;
  }

  /**
   * Send a chat completion request with optional structured tool schemas.
   */
  async chatCompletion({
    messages,
    tools = [],
    toolChoice = 'auto',
    model,
    provider = null,
    maxTokens,
    reasoningEffort,
    temperature,
    abortSignal = null,
  }) {
    if (abortSignal?.aborted) {
      throw new OpenRouterError('Request cancelled.', { code: 'CANCELLED', retryable: false });
    }
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new OpenRouterError('messages array must be non-empty.', {
        code: 'INVALID_REQUEST',
        retryable: false,
      });
    }

    const requestedPrimary = provider || this.getProvider();
    const now = Date.now();
    let primaryName = requestedPrimary;
    const altOfRequested = requestedPrimary === 'nous' ? 'openrouter' : 'nous';
    const altOfRequestedCfg = this.getProviderConfig(altOfRequested);

    // If active provider is still on cooldown while 2nd provider is healthy, route directly to healthy provider
    if (
      !provider &&
      !model &&
      this.config.ai?.llmFallbackEnabled &&
      (this._providerCooldownUntil[requestedPrimary] || 0) > now &&
      (this._providerCooldownUntil[altOfRequested] || 0) <= now &&
      altOfRequestedCfg.apiKey &&
      altOfRequestedCfg.model
    ) {
      primaryName = altOfRequested;
      this.setProvider(primaryName);
    }

    const primaryCfg = this.getProviderConfig(primaryName);
    const activeModel = String(model || primaryCfg.model || '').trim();

    try {
      return await this._executeForProvider(primaryCfg, {
        messages,
        tools,
        toolChoice,
        activeModel,
        maxTokens,
        reasoningEffort,
        temperature,
        abortSignal,
      });
    } catch (err) {
      const fallbackEligibleCodes = new Set([
        'RATE_LIMITED',
        'PROVIDER_ERROR',
        'INSUFFICIENT_CREDITS',
        'INVALID_API_KEY',
        'TIMEOUT',
        'NETWORK_ERROR',
        'SERVER_ERROR',
      ]);

      this._recordProviderCooldown(primaryName, err);

      const secondaryName = primaryName === 'nous' ? 'openrouter' : 'nous';
      const secondaryCfg = this.getProviderConfig(secondaryName);
      const secondaryOnCooldown = (this._providerCooldownUntil[secondaryName] || 0) > Date.now();
      const canFallback =
        Boolean(this.config.ai?.llmFallbackEnabled) &&
        !provider &&
        !model &&
        !abortSignal?.aborted &&
        fallbackEligibleCodes.has(err.code) &&
        Boolean(secondaryCfg.apiKey) &&
        Boolean(secondaryCfg.model) &&
        !secondaryOnCooldown;

      if (canFallback) {
        const persistentFailover =
          err.code === 'INSUFFICIENT_CREDITS' ||
          err.code === 'INVALID_API_KEY' ||
          Boolean(err.details?.isDailyLimit) ||
          primaryName === 'nous';
        if (this.logger) {
          this.logger.warn(
            persistentFailover
              ? `${primaryCfg.label} failed (${err.code}: ${err.message}); directly switching active API to ${secondaryCfg.label} (model="${secondaryCfg.model}")`
              : `${primaryCfg.label} did not respond after retries (${err.code}: ${err.message}); using ${secondaryCfg.label} (model="${secondaryCfg.model}") for this request`
          );
        }

        if (persistentFailover) {
          // Persist provider switch so subsequent steps don't re-hit an exhausted/invalid API
          this.setProvider(secondaryName);
        }

        try {
          return await this._executeForProvider(secondaryCfg, {
            messages,
            tools,
            toolChoice,
            activeModel: secondaryCfg.model,
            maxTokens,
            reasoningEffort,
            temperature,
            abortSignal,
          });
        } catch (secErr) {
          this._recordProviderCooldown(secondaryName, secErr);
          // Only wait the cooldown before retrying when the rate-limited provider is Nous API (API 2)
          if (
            secondaryName === 'nous' &&
            secErr.code === 'RATE_LIMITED' &&
            !secErr.details?.isDailyLimit &&
            !abortSignal?.aborted
          ) {
            const waitMs = Math.max(1000, Number(secErr.details?.retryAfterMs) || 60000);
            if (this.logger) {
              this.logger.warn(
                `${secondaryCfg.label} temporarily rate limited; waiting ${Math.round(waitMs / 1000)}s cooldown before retrying ${secondaryCfg.label}...`
              );
            }
            await sleep(waitMs, abortSignal);
            return this._executeForProvider(secondaryCfg, {
              messages,
              tools,
              toolChoice,
              activeModel: secondaryCfg.model,
              maxTokens,
              reasoningEffort,
              temperature,
              abortSignal,
            });
          }
          throw secErr;
        }
      }

      // If API 2 (Nous) hit a temporary rate limit while API 1 is unavailable/on cooldown,
      // wait out the 1-minute cooldown on Nous instead of ping-ponging or failing immediately.
      if (
        primaryName === 'nous' &&
        this.config.ai?.llmFallbackEnabled &&
        !provider &&
        !model &&
        !abortSignal?.aborted &&
        err.code === 'RATE_LIMITED' &&
        !err.details?.isDailyLimit
      ) {
        const waitMs = Math.max(1000, Number(err.details?.retryAfterMs) || 60000);
        if (this.logger) {
          this.logger.warn(
            `${primaryCfg.label} rate limited (API 1 unavailable); waiting ${Math.round(waitMs / 1000)}s cooldown before retrying ${primaryCfg.label}...`
          );
        }
        await sleep(waitMs, abortSignal);
        if (abortSignal?.aborted) {
          throw new OpenRouterError('Request cancelled.', { code: 'CANCELLED', retryable: false });
        }
        return this._executeForProvider(primaryCfg, {
          messages,
          tools,
          toolChoice,
          activeModel,
          maxTokens,
          reasoningEffort,
          temperature,
          abortSignal,
        });
      }

      throw err;
    }
  }

  _recordProviderCooldown(providerName, err) {
    if (!providerName || !err) return;
    let cooldownMs = 0;
    if (err.code === 'INSUFFICIENT_CREDITS' || err.code === 'INVALID_API_KEY' || err.details?.isDailyLimit) {
      cooldownMs = 30 * 60 * 1000; // 30 minutes for daily limits / exhausted credits / bad key
    } else if (err.code === 'RATE_LIMITED') {
      // Only API 2 (Nous) needs rate-limit cooldown tracking; API 1 (OpenRouter) never sits on a 1-min cooldown
      cooldownMs = providerName === 'nous' ? Math.max(1000, Number(err.details?.retryAfterMs) || 60000) : 0;
    } else if (['PROVIDER_ERROR', 'TIMEOUT', 'NETWORK_ERROR', 'SERVER_ERROR'].includes(err.code)) {
      cooldownMs = 15000;
    }
    if (cooldownMs > 0) {
      this._providerCooldownUntil[providerName] = Date.now() + cooldownMs;
      this.memoryManager?.rememberFact?.({
        key: 'provider_cooldowns',
        topic: 'system',
        content: JSON.stringify(this._providerCooldownUntil),
        importance: 1,
      });
    }
  }

  _sanitizeOutboundMessages(messages) {
    return (messages || []).map((msg) => {
      if (!msg || msg.role !== 'assistant' || !Array.isArray(msg.tool_calls) || msg.tool_calls.length === 0) {
        return msg;
      }
      const cleanToolCalls = msg.tool_calls.map((tc) => {
        if (!tc?.function) return tc;
        const parsed = parseToolArguments(tc.function.arguments);
        if (parsed.ok) {
          return typeof tc.function.arguments === 'string'
            ? tc
            : { ...tc, function: { ...tc.function, arguments: JSON.stringify(parsed.value) } };
        }
        return {
          ...tc,
          function: {
            ...tc.function,
            arguments: '{}',
          },
        };
      });
      return { ...msg, tool_calls: cleanToolCalls };
    });
  }

  async _executeForProvider(
    providerCfg,
    { messages, tools, toolChoice, activeModel, maxTokens, reasoningEffort, temperature, abortSignal }
  ) {
    if (!providerCfg.apiKey) {
      const envKeyName = providerCfg.name === 'nous' ? 'NOUS_API_KEY' : 'OPENROUTER_API_KEY';
      throw new OpenRouterError(
        `${envKeyName} is not configured. Please set it in your .env file.`,
        { code: 'MISSING_API_KEY', status: 401, retryable: false }
      );
    }
    if (!activeModel) {
      const envModelName = providerCfg.name === 'nous' ? 'NOUS_MODEL' : 'OPENROUTER_MODEL';
      throw new OpenRouterError(
        `${envModelName} is empty. Set the exact model ID in your .env file.`,
        { code: 'MISSING_MODEL', status: 400, retryable: false }
      );
    }

    const preparedMessages = this._sanitizeOutboundMessages(messages);
    const usePromptCache =
      providerCfg.isOpenRouter &&
      this.config?.ai?.promptCacheEnabled !== false &&
      !this._modelsWithoutCacheControl.has(activeModel) &&
      preparedMessages.some((m) => m?.role === 'system' && typeof m.content === 'string' && m.content.length >= 256);

    const withCacheControl = (msgs) =>
      msgs.map((m) =>
        m?.role === 'system' && typeof m.content === 'string'
          ? { role: 'system', content: [{ type: 'text', text: m.content, cache_control: { type: 'ephemeral' } }] }
          : m
      );

    const body = {
      model: activeModel,
      messages: usePromptCache ? withCacheControl(preparedMessages) : preparedMessages,
      max_tokens: maxTokens ?? providerCfg.maxTokens,
      temperature: temperature ?? providerCfg.temperature,
    };
    const activeReasoningEffort = reasoningEffort ?? providerCfg.reasoningEffort;
    if (providerCfg.isOpenRouter && activeReasoningEffort !== 'default') {
      body.reasoning = { effort: activeReasoningEffort };
    }

    if (Array.isArray(tools) && tools.length > 0) {
      body.tools = tools;
      body.tool_choice = toolChoice;
    }

    if (providerCfg.name === 'nous') {
      const userTag = String(this.config.minecraft?.username || 'minecraft-ai-player').trim() || 'minecraft-ai-player';
      body.tags = [`user=${userTag}`, 'product=minecraft-ai-player'];
    }

    const maxRetries = providerCfg.maxRetries ?? 3;
    let lastError = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (abortSignal?.aborted) {
        throw new OpenRouterError('Request cancelled.', { code: 'CANCELLED', retryable: false });
      }
      await this._waitForRateWindow(providerCfg, abortSignal);

      let cacheFallbackDone = false;
      try {
        const result = await this._sendSingleRequest(providerCfg, body, activeModel, abortSignal);
        return result;
      } catch (err) {
        if (err.code === 'BAD_REQUEST' && usePromptCache && !cacheFallbackDone) {
          cacheFallbackDone = true;
          this._modelsWithoutCacheControl.add(activeModel);
          body.messages = preparedMessages;
          if (this.logger) {
            this.logger.debug(`${providerCfg.label} model "${activeModel}" rejected cache_control; retrying without prompt cache hints.`);
          }
          try {
            return await this._sendSingleRequest(providerCfg, body, activeModel, abortSignal);
          } catch (retryErr) {
            err = retryErr;
          }
        }
        lastError = err;
        if (err.code === 'CANCELLED' || abortSignal?.aborted) {
          throw new OpenRouterError('Request cancelled.', { code: 'CANCELLED', retryable: false });
        }
        this.sessionUsage.errors += 1;

        if (!err.retryable || attempt >= maxRetries) {
          throw err;
        }

        // Fail fast only on daily quota limits or when API 2 (Nous) hits rate limit;
        // for transient API 1 (OpenRouter) 429/timeout/network errors, wait and retry API 1 first before switching to API 2.
        if (err.code === 'RATE_LIMITED' && (err.details?.isDailyLimit || providerCfg.name === 'nous')) {
          throw err;
        }

        const retryAfterMs = err.details?.retryAfterMs || 0;
        const expDelay = Math.min(30000, 1000 * Math.pow(2, attempt) + Math.floor(Math.random() * 500));
        const waitMs = Math.max(retryAfterMs, expDelay);

        if (this.logger) {
          this.logger.warn(
            `${providerCfg.label} attempt ${attempt + 1}/${maxRetries + 1} failed (${err.code}); retrying in ${waitMs}ms: ${err.message}`
          );
        }
        await sleep(waitMs, abortSignal);
      }
    }

    throw lastError;
  }

  async _sendSingleRequest(providerCfg, body, activeModel, abortSignal = null) {
    const url = `${providerCfg.baseUrl}/chat/completions`;
    const timeoutMs = providerCfg.timeoutMs || 90000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onParentAbort = () => controller.abort();
    if (abortSignal) {
      if (abortSignal.aborted) {
        clearTimeout(timer);
        throw new OpenRouterError('Request cancelled.', { code: 'CANCELLED', retryable: false });
      }
      abortSignal.addEventListener('abort', onParentAbort, { once: true });
    }

    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${providerCfg.apiKey}`,
    };
    if (providerCfg.isOpenRouter) {
      headers['HTTP-Referer'] = providerCfg.siteUrl || 'http://localhost:3001';
      headers['X-Title'] = providerCfg.appName || 'Minecraft-AI-Player';
    }

    let response;
    try {
      this.sessionUsage.requests += 1;
      response = await this.fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      if (abortSignal) abortSignal.removeEventListener('abort', onParentAbort);
      if (abortSignal?.aborted) {
        throw new OpenRouterError('Request cancelled.', { code: 'CANCELLED', retryable: false });
      }
      if (err && err.name === 'AbortError') {
        throw new OpenRouterError(`${providerCfg.label} request timed out after ${timeoutMs}ms.`, {
          code: 'TIMEOUT',
          retryable: true,
        });
      }
      throw new OpenRouterError(`Network error contacting ${providerCfg.label}: ${err.message}`, {
        code: 'NETWORK_ERROR',
        retryable: true,
      });
    } finally {
      clearTimeout(timer);
      if (abortSignal) abortSignal.removeEventListener('abort', onParentAbort);
    }

    let rawText = '';
    try {
      rawText = await response.text();
    } catch (err) {
      throw new OpenRouterError(`Failed reading ${providerCfg.label} response body: ${err.message}`, {
        code: 'READ_ERROR',
        status: response.status,
        retryable: response.status >= 500,
      });
    }

    let data = null;
    if (rawText) {
      try {
        data = JSON.parse(rawText);
      } catch (_parseErr) {
        if (!response.ok) {
          throw new OpenRouterError(`${providerCfg.label} HTTP ${response.status}: non-JSON error response`, {
            code: response.status === 429 ? 'RATE_LIMITED' : 'HTTP_ERROR',
            status: response.status,
            retryable: response.status === 429 || response.status >= 500,
          });
        }
        throw new OpenRouterError(`Malformed JSON response received from ${providerCfg.label}.`, {
          code: 'MALFORMED_RESPONSE',
          status: response.status,
          retryable: true,
        });
      }
    }

    if (!response.ok) {
      throw this._classifyHttpError(response.status, response.headers, data, providerCfg.label);
    }

    return this._parseCompletionResponse(data, activeModel, providerCfg.name);
  }

  _classifyHttpError(status, headers, data, providerLabel = 'OpenRouter') {
    const baseMsg =
      data?.error?.message ||
      data?.message ||
      `HTTP ${status} from ${providerLabel}`;
    const providerName = data?.error?.metadata?.provider_name;
    const rawDetail = data?.error?.metadata?.raw;
    const detailSuffix = [
      providerName ? `provider=${providerName}` : '',
      rawDetail ? `detail=${typeof rawDetail === 'string' ? rawDetail.slice(0, 220) : JSON.stringify(rawDetail).slice(0, 220)}` : '',
    ]
      .filter(Boolean)
      .join(', ');
    const apiMessage = detailSuffix ? `${baseMsg} (${detailSuffix})` : baseMsg;

    if (status === 401 || status === 403) {
      return new OpenRouterError(`${providerLabel} authentication error (${status}): ${apiMessage}`, {
        code: 'INVALID_API_KEY',
        status,
        retryable: false,
      });
    }

    if (status === 402) {
      return new OpenRouterError(`Insufficient ${providerLabel} credits: ${apiMessage}`, {
        code: 'INSUFFICIENT_CREDITS',
        status,
        retryable: false,
      });
    }

    if (status === 429) {
      const retryHeader = headers && typeof headers.get === 'function' ? headers.get('retry-after') : null;
      const retrySec = retryHeader ? Number(retryHeader) : NaN;
      const defaultCooldown = /nous/i.test(providerLabel) ? 60000 : 3000;
      const retryAfterMs = Number.isFinite(retrySec)
        ? Math.min(120000, Math.max(1000, retrySec * 1000))
        : defaultCooldown;
      const isDailyLimit = /free-models-per-day|per-day|daily/i.test(apiMessage);
      return new OpenRouterError(`${providerLabel} rate limit exceeded: ${apiMessage}`, {
        code: 'RATE_LIMITED',
        status,
        retryable: !isDailyLimit,
        details: { retryAfterMs, isDailyLimit },
      });
    }

    // Invalid tool history cannot recover by resending the same payload.
    if ([400, 422].includes(status) && /arguments.*(?:valid JSON|invalid)|invalid_request_error|invalid_request\b/i.test(apiMessage)) {
      return new OpenRouterError(`${providerLabel} rejected tool arguments (${status}): ${apiMessage}`, {
        code: 'BAD_REQUEST',
        status,
        retryable: false,
      });
    }

    if (status === 400 && /provider returned error/i.test(baseMsg)) {
      return new OpenRouterError(`${providerLabel} upstream provider error (400): ${apiMessage}`, {
        code: 'PROVIDER_ERROR',
        status,
        retryable: true,
        details: { retryAfterMs: 1500 },
      });
    }

    if (status === 400 || status === 404 || status === 422) {
      return new OpenRouterError(`${providerLabel} rejected request (${status}): ${apiMessage}`, {
        code: 'BAD_REQUEST',
        status,
        retryable: false,
      });
    }

    return new OpenRouterError(`${providerLabel} server error (${status}): ${apiMessage}`, {
      code: 'SERVER_ERROR',
      status,
      retryable: status >= 500,
    });
  }

  _parseCompletionResponse(data, activeModel, providerName = 'openrouter') {
    if (!data || !Array.isArray(data.choices) || data.choices.length === 0) {
      throw new OpenRouterError('API returned empty or malformed choices array.', {
        code: 'MALFORMED_RESPONSE',
        retryable: true,
      });
    }

    const choice = data.choices[0];
    const message = choice?.message;
    if (!message || typeof message !== 'object') {
      throw new OpenRouterError('API response missing choice.message.', {
        code: 'MALFORMED_RESPONSE',
        retryable: true,
      });
    }

    const toolCalls = [];
    const normalizedRawToolCalls = [];
    if (Array.isArray(message.tool_calls)) {
      for (let i = 0; i < message.tool_calls.length; i++) {
        const tc = message.tool_calls[i];
        const fnName = tc?.function?.name;
        if (!fnName || typeof fnName !== 'string') {
          continue;
        }
        const tcId = tc.id || `call_${Date.now()}_${i}`;
        const parsedArgs = parseToolArguments(tc.function.arguments);
        toolCalls.push({
          id: tcId,
          name: fnName.trim(),
          rawArguments: tc.function.arguments,
          arguments: parsedArgs.ok ? parsedArgs.value : null,
          parseError: parsedArgs.ok ? null : parsedArgs.error,
        });
        normalizedRawToolCalls.push({
          id: tcId,
          type: 'function',
          function: {
            name: fnName.trim(),
            // Keep the parse error in the tool result, but never replay invalid
            // JSON in assistant history: providers reject it before generating a fix.
            arguments: JSON.stringify(parsedArgs.ok ? parsedArgs.value : {}),
          },
        });
      }
    }

    const usage = {
      model: data.model || activeModel,
      promptTokens: Number(data.usage?.prompt_tokens) || 0,
      completionTokens: Number(data.usage?.completion_tokens) || 0,
      reasoningTokens: Number(data.usage?.completion_tokens_details?.reasoning_tokens) || 0,
      totalTokens: Number(data.usage?.total_tokens) || 0,
    };

    this.sessionUsage.promptTokens += usage.promptTokens;
    this.sessionUsage.completionTokens += usage.completionTokens;
    this.sessionUsage.totalTokens += usage.totalTokens;
    this.sessionUsage.lastProvider = providerName;
    this.sessionUsage.lastModel = usage.model;

    if (this.memoryManager) {
      try {
        this.memoryManager.recordApiUsage(usage);
      } catch (_err) {
        // Non-fatal accounting error
      }
    }

    const reasoning =
      typeof message.reasoning === 'string' && message.reasoning.trim()
        ? message.reasoning.trim()
        : typeof message.reasoning_content === 'string' && message.reasoning_content.trim()
          ? message.reasoning_content.trim()
          : '';

    return {
      id: data.id || null,
      model: usage.model,
      finishReason: choice.finish_reason || null,
      content: typeof message.content === 'string' ? message.content : '',
      reasoning,
      toolCalls,
      rawAssistantMessage: {
        role: 'assistant',
        content: typeof message.content === 'string' ? message.content : '',
        ...(Array.isArray(message.reasoning_details) && message.reasoning_details.length
          ? { reasoning_details: message.reasoning_details }
          : reasoning ? { reasoning } : {}),
        ...(normalizedRawToolCalls.length > 0
          ? { tool_calls: normalizedRawToolCalls }
          : {}),
      },
      usage,
    };
  }

  /**
   * Fetch available models from OpenRouter (with tool-support filtering when possible).
   */
  async fetchAvailableModels() {
    const providerCfg = this.getProviderConfig();
    const url = `${providerCfg.baseUrl}/models`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await this.fetch(url, {
        headers: {
          ...(providerCfg.apiKey ? { Authorization: `Bearer ${providerCfg.apiKey}` } : {}),
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const data = await response.json();
      const models = Array.isArray(data?.data) ? data.data : [];
      return models
        .filter((m) => {
          const params = m.supported_parameters || [];
          return params.length === 0 || params.includes('tools');
        })
        .slice(0, 100)
        .map((m) => ({
          id: m.id,
          name: m.name || m.id,
          contextLength: m.context_length || null,
        }));
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Warm up HTTP/TLS keep-alive socket for the active LLM provider in the background
   * without consuming tokens or failing startup if offline.
   */
  async warmup() {
    const providerCfg = this.getProviderConfig();
    if (!providerCfg?.apiKey || !providerCfg?.baseUrl) return false;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      await this.fetch(`${providerCfg.baseUrl}/models`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${providerCfg.apiKey}`,
        },
        signal: controller.signal,
      });
      return true;
    } catch (_err) {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}

module.exports = {
  OpenRouterClient,
  OpenRouterError,
};
