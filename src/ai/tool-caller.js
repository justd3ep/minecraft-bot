'use strict';

/**
 * Executes an LLM tool-calling reasoning cycle with bounded iterations,
 * conversation window management, and structured tool results.
 */
class ToolCaller {
  constructor({ openrouter, registry, config, logger } = {}) {
    this.openrouter = openrouter;
    this.registry = registry;
    this.config = config;
    this.logger = logger;
  }

  /**
   * Run a multi-turn tool calling loop for one planning cycle until either:
   * - The LLM emits a final answer without tool calls
   * - The max tool-call budget for this cycle is reached
   * - The abort signal cancels execution
   */
  async runCycle({
    systemPrompt,
    messages,
    toolContext,
    maxToolCalls,
    categories = null,
    onToolResult = null,
    onThought = null,
  }) {
    const limit = maxToolCalls ?? this.config?.ai?.maxToolCallsPerCycle ?? 8;
    const tools = this.registry.toOpenAITools(categories);
    const workingMessages = this._trimConversation(systemPrompt, messages);

    let totalToolCallsExecuted = 0;
    const executedTools = [];
    let finalText = '';
    let rounds = 0;

    while (rounds < limit + 1) {
      if (toolContext?.abortSignal?.aborted) {
        return {
          status: 'cancelled',
          finalText: 'Cycle cancelled.',
          executedTools,
          messages: workingMessages,
        };
      }

      rounds += 1;
      const completion = await this.openrouter.chatCompletion({
        messages: workingMessages,
        tools,
        // Keep 'auto' universally; providers like Meta reject tool_choice: 'none'
        toolChoice: 'auto',
        abortSignal: toolContext?.abortSignal || null,
      });

      workingMessages.push(completion.rawAssistantMessage);

      const rawThought = String(completion.reasoning || completion.content || '').trim();
      if (typeof onThought === 'function') {
        if (rawThought) {
          await onThought({
            thought: rawThought,
            kind: 'thought',
            round: rounds,
          });
        } else if (Array.isArray(completion.toolCalls) && completion.toolCalls.length > 0) {
          const summary = completion.toolCalls
            .map((t) => {
              const argsStr =
                t.arguments && Object.keys(t.arguments).length > 0 ? JSON.stringify(t.arguments) : '';
              return `${t.name}(${argsStr})`;
            })
            .join(' -> ');
          await onThought({
            thought: summary,
            kind: 'decision',
            round: rounds,
          });
        }
      }

      if (!completion.toolCalls || completion.toolCalls.length === 0) {
        finalText = completion.content || '';
        return {
          status: 'completed',
          finalText,
          executedTools,
          messages: workingMessages,
          usage: completion.usage,
        };
      }

      for (const tc of completion.toolCalls) {
        if (toolContext?.abortSignal?.aborted) {
          return {
            status: 'cancelled',
            finalText: 'Cycle cancelled during tool execution.',
            executedTools,
            messages: workingMessages,
          };
        }

        if (totalToolCallsExecuted >= limit) {
          const skippedResult = {
            ok: false,
            tool: tc.name,
            errorCode: 'TOOL_CALL_LIMIT_REACHED',
            error: `Reached maximum tool calls per cycle (${limit}). Stop calling tools and summarize progress or yield.`,
          };
          workingMessages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: JSON.stringify(skippedResult),
          });
          continue;
        }

        totalToolCallsExecuted += 1;
        let result;

        if (tc.parseError) {
          result = {
            ok: false,
            tool: tc.name,
            errorCode: 'MALFORMED_TOOL_ARGUMENTS',
            error: tc.parseError,
          };
        } else {
          if (this.logger) {
            this.logger.info(`Executing tool "${tc.name}" args=${JSON.stringify(tc.arguments)}`);
          }
          const enrichedContext = {
            ...toolContext,
            executeTool: (subName, subArgs, subCtx = toolContext) =>
              this.registry.executeTool(subName, subArgs, subCtx),
            onSubStepResult: async ({ toolCall: subCall, result: subRes, ignoredByChecklist = false }) => {
              executedTools.push({
                name: subCall.name,
                args: subCall.arguments,
                result: subRes,
                ignoredByChecklist,
              });
              if (typeof onToolResult === 'function') {
                await onToolResult({ toolCall: subCall, result: subRes, totalToolCallsExecuted });
              }
            },
          };
          result = await this.registry.executeTool(tc.name, tc.arguments, enrichedContext);
        }

        executedTools.push({
          name: tc.name,
          args: tc.arguments,
          result,
        });

        if (typeof onToolResult === 'function') {
          await onToolResult({ toolCall: tc, result, totalToolCallsExecuted });
        }

        workingMessages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: this._truncateToolOutput(result),
        });
      }

      if (totalToolCallsExecuted >= limit) {
        return {
          status: 'budget_exhausted',
          finalText: `Completed ${totalToolCallsExecuted} tool call(s) in this cycle; continuing in next cycle.`,
          executedTools,
          messages: workingMessages,
        };
      }
    }

    return {
      status: 'budget_exhausted',
      finalText: finalText || `Reached max tool-call budget (${limit}) for this planning cycle.`,
      executedTools,
      messages: workingMessages,
    };
  }

  _trimConversation(systemPrompt, messages) {
    const maxHistory = this.config?.ai?.contextHistoryLimit || 24;
    const clean = (messages || []).filter((m) => m && m.role !== 'system');
    let sliced = clean.length > maxHistory ? clean.slice(-maxHistory) : [...clean];

    // Never start with an orphaned 'tool' role message
    while (sliced.length > 0 && sliced[0].role === 'tool') {
      sliced = sliced.slice(1);
    }

    // Never keep an assistant(tool_calls) whose tool responses were truncated or incomplete
    const sanitized = [];
    for (let i = 0; i < sliced.length; i++) {
      const msg = sliced[i];
      if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        const expectedIds = new Set(msg.tool_calls.map((tc) => tc.id).filter(Boolean));
        const followingTools = [];
        let j = i + 1;
        while (j < sliced.length && sliced[j].role === 'tool') {
          if (expectedIds.has(sliced[j].tool_call_id)) {
            followingTools.push(sliced[j]);
          }
          j += 1;
        }
        if (followingTools.length === expectedIds.size && expectedIds.size > 0) {
          sanitized.push(msg, ...followingTools);
        }
        i = j - 1;
      } else if (msg.role !== 'tool') {
        sanitized.push(msg);
      }
    }

    return [{ role: 'system', content: systemPrompt }, ...sanitized];
  }

  _truncateToolOutput(result) {
    const serialized = JSON.stringify(result);
    if (serialized.length <= 10000) return serialized;
    return JSON.stringify({
      ok: result.ok,
      tool: result.tool,
      truncated: true,
      summary: serialized.slice(0, 9400) + '... [truncated]',
    });
  }
}

module.exports = {
  ToolCaller,
};
