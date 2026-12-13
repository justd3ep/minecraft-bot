'use strict';

const EventEmitter = require('events');
const { isPlayerAuthorized } = require('../utils/safety');
const { summarizeInventory } = require('../tools/inventory');
const { redactSecrets } = require('../utils/logger');

/**
 * Listens to Minecraft chat, validates player authorization, handles instant
 * utility commands, and enqueues natural-language tasks for the autonomous planner.
 */
class ChatHandler extends EventEmitter {
  constructor({ config, logger, taskManager, registry, connectionManager, memoryManager } = {}) {
    super();
    this.config = config;
    this.logger = logger;
    this.taskManager = taskManager;
    this.registry = registry;
    this.connectionManager = connectionManager;
    this.memoryManager = memoryManager;

    this.lastChatSentAt = 0;
    this.chatQueue = [];
    this.sendingQueue = false;
    this.recentMessages = [];
    this._attachedBot = null;
  }

  attachToBot(bot) {
    if (!bot || this._attachedBot === bot) return;
    this._attachedBot = bot;

    bot.on('chat', (username, message) => {
      this.handleIncomingMessage({ username, message, channel: 'chat' });
    });

    bot.on('whisper', (username, message) => {
      this.handleIncomingMessage({ username, message, channel: 'whisper' });
    });
  }

  /**
   * Wire TaskManager lifecycle events so only authorized in-game chat commands
   * optionally emit chat updates (never leak terminal/dashboard prompts to MC chat).
   */
  bindTaskUpdates() {
    if (!this.taskManager) return;

    const shouldAnnounce = (task) => {
      if (!task) return false;
      if (['terminal', 'dashboard', 'system'].includes(task.requestedBy)) {
        return false; // Never show terminal or dashboard prompts in public Minecraft chat
      }
      return Boolean(this.config.chat.announceTasks);
    };

    this.taskManager.on('task_started', (task) => {
      if (shouldAnnounce(task)) {
        this.sendChat(`Starting: "${task.instruction}"`);
      }
    });

    this.taskManager.on('task_completed', (task) => {
      if (shouldAnnounce(task)) {
        const summary = task.resultSummary ? ` - ${task.resultSummary}` : '';
        this.sendChat(`Done: "${task.instruction}"${summary}`);
      }
    });

    this.taskManager.on('task_failed', (task) => {
      if (shouldAnnounce(task)) {
        this.sendChat(`Failed "${task.instruction}": ${task.errorMessage || 'Unknown error'}`);
      }
    });

    this.taskManager.on('task_cancelled', (task) => {
      if (shouldAnnounce(task)) {
        this.sendChat(`Stopped task: "${task.instruction}"`);
      }
    });
  }

  getRecentMessages(limit = 50) {
    return this.recentMessages.slice(-limit);
  }

  _recordMessage(entry) {
    const clean = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: new Date().toISOString(),
      ...entry,
      message: redactSecrets(
        entry.message,
        [this.config.openrouter?.apiKey, this.config.nous?.apiKey].filter(Boolean)
      ),
    };
    this.recentMessages.push(clean);
    if (this.recentMessages.length > 100) {
      this.recentMessages.shift();
    }
    this.emit('chat_message', clean);
  }

  parseAddressedInstruction(rawMessage) {
    const trimmed = String(rawMessage || '').trim();
    if (!trimmed) return null;

    const botName = this.config.minecraft.username;
    const prefix = this.config.chat.prefix || `@${botName}`;
    const candidates = [prefix, `@${botName}`, botName].filter(Boolean);

    const lower = trimmed.toLowerCase();
    for (const p of candidates) {
      const pLower = p.toLowerCase();
      if (lower.startsWith(pLower)) {
        const remainder = trimmed.slice(p.length).replace(/^[:,.\s]+/, '').trim();
        return remainder || null;
      }
    }
    return null;
  }

  async handleIncomingMessage({ username, message, channel = 'chat' }) {
    const bot = this.connectionManager?.getBot();
    const myName = bot?.username || this.config.minecraft.username;

    if (!username || username.toLowerCase() === myName.toLowerCase()) {
      return { ignored: true, reason: 'own_message' };
    }

    this._recordMessage({ sender: username, message, channel, direction: 'incoming' });

    // Whispers are directly addressed; public chat requires prefix/mention
    const instruction =
      channel === 'whisper'
        ? String(message || '').trim()
        : this.parseAddressedInstruction(message);

    if (!instruction) {
      return { ignored: true, reason: 'not_addressed' };
    }

    if (!isPlayerAuthorized(username, this.config)) {
      this.logger.warn(`Unauthorized chat command from "${username}": "${instruction}"`);
      this.sendChat(`Sorry ${username}, you are not authorized to command me.`);
      return { handled: false, reason: 'unauthorized' };
    }

    return this.executeCommand({ instruction, requestedBy: username });
  }

  async executeCommand({ instruction, requestedBy = 'dashboard' }) {
    const clean = String(instruction || '').trim();
    if (!clean) return { handled: false, reason: 'empty' };

    const lower = clean.toLowerCase();
    const bot = this.connectionManager?.getBot();

    if (this.memoryManager && requestedBy !== 'dashboard' && requestedBy !== 'system') {
      this.memoryManager.upsertPlayer({ username: requestedBy });
    }

    const isRemoteOperator = ['dashboard', 'system', 'terminal'].includes(requestedBy);
    const replyInGame = (msg) => {
      if (!isRemoteOperator) {
        this.sendChat(msg);
      }
    };

    // Literal chat write shortcut: "say: hello" (0 LLM tokens)
    const literalSayMatch = clean.match(/^(?:say|chat)\s*:\s*(.+)$/i);
    if (literalSayMatch) {
      const msg = literalSayMatch[1].trim();
      if (msg) {
        this.sendChat(msg);
        return { handled: true, mode: 'instant', command: 'say', message: msg };
      }
    }

    // 1. Instant local control commands (zero LLM tokens, instant response)
    if (['stop', 'cancel', 'abort', 'halt'].includes(lower)) {
      this.taskManager.cancelAllTasks(`Stopped by ${requestedBy}`);
      replyInGame('Stopped all tasks and movement.');
      return { handled: true, mode: 'instant', command: 'stop' };
    }

    if (['rerun', 'retry'].includes(lower)) {
      const rerunTask = this.taskManager.rerunLastTask({ requestedBy });
      if (!rerunTask) {
        replyInGame('No previous command found to rerun.');
        return { handled: true, mode: 'instant', command: 'rerun_empty' };
      }
      return { handled: true, mode: 'autonomous_task', command: 'rerun', taskId: rerunTask.id };
    }

    if (lower === 'status') {
      const snap = this.taskManager.getStatusSnapshot();
      const pos = bot?.entity?.position;
      const posText = pos ? `(${Math.round(pos.x)}, ${Math.round(pos.y)}, ${Math.round(pos.z)})` : 'offline';
      const hp = bot?.health !== undefined ? `HP ${Math.round(bot.health)}/20` : '';
      const taskText = snap.activeTask
        ? `Working on "${snap.activeTask.instruction}" (${snap.activeTask.status})`
        : 'Idle';
      replyInGame(`${taskText} | Pos ${posText} ${hp}`.trim());
      return { handled: true, mode: 'instant', command: 'status' };
    }

    if (lower === 'what is in your inventory?' || lower === 'inventory' || lower === 'inv') {
      if (!bot || !bot.entity) {
        replyInGame('I am not connected to the server right now.');
        return { handled: true, mode: 'instant', command: 'inventory' };
      }
      const inv = summarizeInventory(bot);
      const entries = Object.entries(inv.counts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([k, v]) => `${k} x${v}`);
      replyInGame(entries.length > 0 ? `Inventory: ${entries.join(', ')}` : 'My inventory is empty.');
      return { handled: true, mode: 'instant', command: 'inventory' };
    }

    if (lower === 'stop following' || lower === 'unfollow') {
      if (bot?.entity) {
        await this.registry.executeTool('stop_following', {}, { bot, config: this.config });
      }
      replyInGame('Stopped following.');
      return { handled: true, mode: 'instant', command: 'stop_following' };
    }

    if (lower === 'eat' || lower === 'eat food') {
      if (bot?.entity) {
        const res = await this.registry.executeTool('eat_food', {}, { bot, config: this.config });
        replyInGame(res.ok ? `Ate ${res.ate}.` : res.error);
        return { handled: true, mode: 'instant', command: 'eat_food', res };
      }
    }

    const followMatch = clean.match(/^follow\s+([A-Za-z0-9_]{1,16})$/i);
    if (followMatch && bot?.entity) {
      const targetUser = followMatch[1].toLowerCase() === 'me' && !isRemoteOperator ? requestedBy : followMatch[1];
      if (targetUser.toLowerCase() !== 'me') {
        const res = await this.registry.executeTool(
          'follow_player',
          { username: targetUser, comeOnce: false },
          { bot, config: this.config }
        );
        replyInGame(res.ok ? `Following ${targetUser}.` : res.error);
        return { handled: true, mode: 'instant', command: 'follow_player', res };
      }
    }

    const comeMatch = clean.match(/^come\s+(?:to\s+)?([A-Za-z0-9_]{1,16})$/i);
    if (comeMatch && bot?.entity) {
      const word = comeMatch[1].toLowerCase();
      if (word !== 'here' && (word !== 'me' || !isRemoteOperator)) {
        const targetUser = word === 'me' ? requestedBy : comeMatch[1];
        const res = await this.registry.executeTool(
          'follow_player',
          { username: targetUser, comeOnce: true },
          { bot, config: this.config }
        );
        replyInGame(res.ok ? `Came to ${targetUser}.` : res.error);
        return { handled: true, mode: 'instant', command: 'come_to_player', res };
      }
    }

    if (lower === 'come here' && !isRemoteOperator && bot?.entity) {
      const res = await this.registry.executeTool(
        'follow_player',
        { username: requestedBy, comeOnce: true },
        { bot, config: this.config }
      );
      replyInGame(res.ok ? `Came to ${requestedBy}.` : res.error);
      return { handled: true, mode: 'instant', command: 'come_to_me', res };
    }

    if (lower === 'return to base' || lower === 'go home' || lower === 'go to base') {
      if (bot?.entity) {
        replyInGame('Returning to saved base...');
        const res = await this.registry.executeTool(
          'return_to_base',
          { locationName: 'base' },
          { bot, config: this.config, memoryManager: this.memoryManager }
        );
        replyInGame(res.ok ? 'Arrived back at base.' : res.error);
        return { handled: true, mode: 'instant', command: 'return_to_base', res };
      }
    }

    if (lower === 'help') {
      replyInGame(
        `Commands: ${this.config.chat.prefix} <goal> | stop | status | inventory | follow me | come to me | return to base`
      );
      return { handled: true, mode: 'instant', command: 'help' };
    }

    // 2. Natural-language objective -> immediately preempts any running task
    const task = this.taskManager.enqueueTask({
      instruction: clean,
      requestedBy,
      priority: 5,
      replaceCurrent: true,
    });

    return { handled: true, mode: 'autonomous_task', taskId: task.id };
  }

  sendChat(rawText) {
    const clean = redactSecrets(
      String(rawText || ''),
      [this.config.openrouter?.apiKey, this.config.nous?.apiKey].filter(Boolean)
    )
      .replace(/[\r\n]+/g, ' ')
      .trim();
    if (!clean) return;

    const maxLen = this.config.chat.maxMessageLength || 180;
    const text = clean.length > maxLen ? `${clean.slice(0, maxLen - 3)}...` : clean;

    this._recordMessage({
      sender: this.config.minecraft.username,
      message: text,
      channel: 'chat',
      direction: 'outgoing',
    });

    this.chatQueue.push(text);
    this._flushChatQueue();
  }

  async _flushChatQueue() {
    if (this.sendingQueue) return;
    this.sendingQueue = true;
    try {
      while (this.chatQueue.length > 0) {
        const bot = this.connectionManager?.getBot();
        if (!bot || !bot.entity) {
          this.chatQueue = [];
          break;
        }

        const elapsed = Date.now() - this.lastChatSentAt;
        const cooldown = this.config.chat.cooldownMs || 1500;
        if (elapsed < cooldown) {
          await new Promise((r) => setTimeout(r, cooldown - elapsed));
        }

        const msg = this.chatQueue.shift();
        if (msg && this.connectionManager?.getBot()?.entity) {
          try {
            bot.chat(msg);
            this.lastChatSentAt = Date.now();
          } catch (_err) {
            // Ignore chat send failure during disconnect
          }
        }
      }
    } finally {
      this.sendingQueue = false;
    }
  }
}

module.exports = {
  ChatHandler,
};
