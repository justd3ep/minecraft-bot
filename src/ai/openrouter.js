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
    this.sessionUsage = {
      requests: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      errors: 0,
      lastModel: config.openrouter.model,
    };
  }

  getModel() {
    return this.config.openrouter.model;
  }

  setModel(modelName) {
    const clean = String(modelName || '').trim();
    if (!clean) {
      throw new OpenRouterError('Model name cannot be empty.', { code: 'INVALID_MODEL' });
    }
    this.config.openrouter.model = clean;
    this.sessionUsage.lastModel = clean;
    if (this.logger) {
      this.logger.info(`Switched OpenRouter model to "${clean}"`);
    }
    return clean;
  }

  getUsageStats() {
    return {
      session: { ...this.sessionUsage },
      persistent: this.memoryManager ? this.memoryManager.getUsageSummary() : null,
    };
  }

  /**
   * Enforce local sliding-window RPM rate limit before sending requests.
   */
  async _waitForRateWindow() {
    const limit = this.config.ai?.requestsPerMinuteLimit || 20;
    const now = Date.now();
    this.requestTimestamps = this.requestTimestamps.filter((ts) => now - ts < 60000);
    if (this.requestTimestamps.length >= limit) {
      const oldest = this.requestTimestamps[0];
      const waitMs = Math.max(250, 60000 - (now - oldest) + 50);
      if (this.logger) {
        this.logger.warn(`Local API RPM limit (${limit}/min) reached; waiting ${waitMs}ms`);
      }
      await sleep(waitMs);
      return this._waitForRateWindow();
    }
    this.requestTimestamps.push(Date.now());
  }

  /**
   * Send a chat completion request with optional structured tool schemas.
   */
  async chatCompletion({
    messages,
    tools = [],
    toolChoice = 'auto',
    model,
    maxTokens,
    temperature,
    abortSignal = null,
  }) {
    if (abortSignal?.aborted) {
      throw new OpenRouterError('Request cancelled.', { code: 'CANCELLED', retryable: false });
    }
    const apiKey = this.config.openrouter.apiKey;
    if (!apiKey) {
      throw new OpenRouterError(
        'OPENROUTER_API_KEY is not configured. Please set it in your .env file.',
        { code: 'MISSING_API_KEY', status: 401, retryable: false }
      );
    }

    if (!Array.isArray(messages) || messages.length === 0) {
      throw new OpenRouterError('messages array must be non-empty.', {
        code: 'INVALID_REQUEST',
        retryable: false,
      });
    }

    const activeModel = String(model || this.config.openrouter.model || '').trim();
    if (!activeModel) {
      throw new OpenRouterError(
        'OPENROUTER_MODEL is empty. Set the exact OpenRouter model ID in your .env file.',
        { code: 'MISSING_MODEL', status: 400, retryable: false }
      );
    }

    const body = {
      model: activeModel,
      messages,
      max_tokens: maxTokens ?? this.config.openrouter.maxTokens,
      temperature: temperature ?? this.config.openrouter.temperature,
    };

    if (Array.isArray(tools) && tools.length > 0) {
      body.tools = tools;
      body.tool_choice = toolChoice;
    }

    const maxRetries = this.config.openrouter.maxRetries ?? 3;
    let lastError = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (abortSignal?.aborted) {
        throw new OpenRouterError('Request cancelled.', { code: 'CANCELLED', retryable: false });
      }
      await this._waitForRateWindow();

      try {
        const result = await this._sendSingleRequest(body, activeModel, abortSignal);
        return result;
      } catch (err) {
        lastError = err;
        if (err.code === 'CANCELLED' || abortSignal?.aborted) {
          throw new OpenRouterError('Request cancelled.', { code: 'CANCELLED', retryable: false });
        }
        this.sessionUsage.errors += 1;

        if (!err.retryable || attempt >= maxRetries) {
          throw err;
        }

        const retryAfterMs = err.details?.retryAfterMs || 0;
        const expDelay = Math.min(30000, 1000 * Math.pow(2, attempt) + Math.floor(Math.random() * 500));
        const waitMs = Math.max(retryAfterMs, expDelay);

        if (this.logger) {
          this.logger.warn(
            `OpenRouter attempt ${attempt + 1}/${maxRetries + 1} failed (${err.code}); retrying in ${waitMs}ms: ${err.message}`
          );
        }
        await sleep(waitMs, abortSignal);
      }
    }

    throw lastError;
  }

  async _sendSingleRequest(body, activeModel, abortSignal = null) {
    const url = `${this.config.openrouter.baseUrl}/chat/completions`;
    const timeoutMs = this.config.openrouter.timeoutMs || 45000;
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

    let response;
    try {
      response = await this.fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.config.openrouter.apiKey}`,
          'HTTP-Referer': this.config.openrouter.siteUrl || 'http://localhost:3001',
          'X-Title': this.config.openrouter.appName || 'Minecraft-AI-Player',
        },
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
        throw new OpenRouterError(`OpenRouter request timed out after ${timeoutMs}ms.`, {
          code: 'TIMEOUT',
          retryable: true,
        });
      }
      throw new OpenRouterError(`Network error contacting OpenRouter: ${err.message}`, {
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
      throw new OpenRouterError(`Failed reading OpenRouter response body: ${err.message}`, {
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
          throw new OpenRouterError(`OpenRouter HTTP ${response.status}: non-JSON error response`, {
            code: response.status === 429 ? 'RATE_LIMITED' : 'HTTP_ERROR',
            status: response.status,
            retryable: response.status === 429 || response.status >= 500,
          });
        }
        throw new OpenRouterError('Malformed JSON response received from OpenRouter.', {
          code: 'MALFORMED_RESPONSE',
          status: response.status,
          retryable: true,
        });
      }
    }

    if (!response.ok) {
      throw this._classifyHttpError(response.status, response.headers, data);
    }

    return this._parseCompletionResponse(data, activeModel);
  }

  _classifyHttpError(status, headers, data) {
    const baseMsg =
      data?.error?.message ||
      data?.message ||
      `HTTP ${status} from OpenRouter`;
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
      return new OpenRouterError(`OpenRouter authentication error (${status}): ${apiMessage}`, {
        code: 'INVALID_API_KEY',
        status,
        retryable: false,
      });
    }

    if (status === 402) {
      return new OpenRouterError(`Insufficient OpenRouter credits: ${apiMessage}`, {
        code: 'INSUFFICIENT_CREDITS',
        status,
        retryable: false,
      });
    }

    if (status === 429) {
      const retryHeader = headers && typeof headers.get === 'function' ? headers.get('retry-after') : null;
      const retrySec = retryHeader ? Number(retryHeader) : NaN;
      const retryAfterMs = Number.isFinite(retrySec) ? Math.min(60000, Math.max(1000, retrySec * 1000)) : 3000;
      return new OpenRouterError(`OpenRouter rate limit exceeded: ${apiMessage}`, {
        code: 'RATE_LIMITED',
        status,
        retryable: true,
        details: { retryAfterMs },
      });
    }

    if (status === 400 && /provider returned error/i.test(baseMsg)) {
      return new OpenRouterError(`OpenRouter upstream provider error (400): ${apiMessage}`, {
        code: 'PROVIDER_ERROR',
        status,
        retryable: true,
        details: { retryAfterMs: 1500 },
      });
    }

    if (status === 400 || status === 404 || status === 422) {
      return new OpenRouterError(`OpenRouter rejected request (${status}): ${apiMessage}`, {
        code: 'BAD_REQUEST',
        status,
        retryable: false,
      });
    }

    return new OpenRouterError(`OpenRouter server error (${status}): ${apiMessage}`, {
      code: 'SERVER_ERROR',
      status,
      retryable: status >= 500,
    });
  }

  _parseCompletionResponse(data, activeModel) {
    if (!data || !Array.isArray(data.choices) || data.choices.length === 0) {
      throw new OpenRouterError('OpenRouter returned empty or malformed choices array.', {
        code: 'MALFORMED_RESPONSE',
        retryable: true,
      });
    }

    const choice = data.choices[0];
    const message = choice?.message;
    if (!message || typeof message !== 'object') {
      throw new OpenRouterError('OpenRouter response missing choice.message.', {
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
        const rawArgsStr =
          typeof tc.function.arguments === 'string'
            ? tc.function.arguments
            : JSON.stringify(tc.function.arguments || {});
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
            arguments: rawArgsStr,
          },
        });
      }
    }

    const usage = {
      model: data.model || activeModel,
      promptTokens: Number(data.usage?.prompt_tokens) || 0,
      completionTokens: Number(data.usage?.completion_tokens) || 0,
      totalTokens: Number(data.usage?.total_tokens) || 0,
    };

    this.sessionUsage.requests += 1;
    this.sessionUsage.promptTokens += usage.promptTokens;
    this.sessionUsage.completionTokens += usage.completionTokens;
    this.sessionUsage.totalTokens += usage.totalTokens;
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
    const url = `${this.config.openrouter.baseUrl}/models`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await this.fetch(url, {
        headers: {
          ...(this.config.openrouter.apiKey ? { Authorization: `Bearer ${this.config.openrouter.apiKey}` } : {}),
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
}

module.exports = {
  OpenRouterClient,
  OpenRouterError,
};
