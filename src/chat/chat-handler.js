'use strict';

const EventEmitter = require('events');
const { isPlayerAuthorized } = require('../utils/safety');
const { summarizeInventory, getEquippedSlots } = require('../tools/inventory');
const { redactSecrets } = require('../utils/logger');

const VALID_MC_USERNAME = /^[A-Za-z0-9_]{1,16}$/;

function stripMcFormatting(text) {
  return String(text || '')
    .replace(/\u00a7[0-9a-fk-or]/gi, '')
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

function parseTpaSystemMessage(rawText) {
  const clean = stripMcFormatting(rawText);
  if (!clean) return null;

  // EssentialsX / CMI / SimpleTPA / Bukkit common request formats
  const patterns = [
    {
      re: /^([A-Za-z0-9_]{1,16})\s+has requested to teleport to you\.?/i,
      direction: 'here',
    },
    {
      re: /^([A-Za-z0-9_]{1,16})\s+has requested that you teleport to them\.?/i,
      direction: 'to_requester',
    },
    {
      re: /^([A-Za-z0-9_]{1,16})\s+(?:wants|asked|sent(?: you)? a(?: teleport| tpa)? request)\s+to teleport/i,
      direction: 'here',
    },
    {
      re: /^([A-Za-z0-9_]{1,16})\s+sent(?: you)? a (?:teleport|tpa) request/i,
      direction: 'here',
    },
    {
      re: /(?:teleport|tpa)\s+request\s+from\s+([A-Za-z0-9_]{1,16})/i,
      direction: 'here',
    },
    {
      re: /^\[(?:tpa|teleport)[^\]]*\]\s*([A-Za-z0-9_]{1,16})\s+(?:wants|requested)/i,
      direction: 'here',
    },
  ];

  for (const { re, direction } of patterns) {
    const match = clean.match(re);
    if (match && VALID_MC_USERNAME.test(match[1])) {
      return { requester: match[1], direction, raw: clean };
    }
  }
  return null;
}

function parseChatTpIntent(rawText, sender, botName = '') {
  const clean = stripMcFormatting(rawText);
  if (!clean) return null;
  const lower = clean.toLowerCase();

  // Accept incoming teleport / TPA requests
  if (
    /^(?:please\s+)?(?:accept\s+(?:the\s+|my\s+)?(?:tp|tpa|teleport)(?:\s+request)?|tpaccept|tpyes)(?:\s+[a-z0-9_]{1,16})?[.!?]*$/i.test(clean) ||
    /\b(?:accept\s+(?:my\s+|the\s+)?(?:tpa|tp)|run\s+\/?tpaccept|type\s+\/?tpaccept)\b/i.test(lower)
  ) {
    return { action: 'accept', targetPlayer: sender || null };
  }

  // Deny incoming teleport / TPA requests
  if (
    /^(?:please\s+)?(?:deny|reject|decline)\s+(?:the\s+|my\s+)?(?:tp|tpa|teleport)(?:\s+request)?[.!?]*$/i.test(clean) ||
    /^\/?tpdeny$/i.test(clean)
  ) {
    return { action: 'deny', targetPlayer: sender || null };
  }

  // Request bot to TPA / teleport to a player or "me"
  const tpaMatch = clean.match(
    /(?:send\s+(?:a\s+)?)?\btpa\s+(?:to\s+)?(me|here|[A-Za-z0-9_]{1,16})\b/i
  );
  if (tpaMatch) {
    const targetRaw = tpaMatch[1];
    const targetPlayer = ['me', 'here'].includes(targetRaw.toLowerCase()) ? sender : targetRaw;
    if (targetPlayer && VALID_MC_USERNAME.test(targetPlayer)) {
      return { action: 'tpa', targetPlayer };
    }
  }

  const tpMatch = clean.match(
    /\b(?:tp|teleport)\s+(?:to\s+)?(me|here|[A-Za-z0-9_]{1,16})\b/i
  );
  if (tpMatch) {
    const targetRaw = tpMatch[1];
    const targetPlayer = ['me', 'here'].includes(targetRaw.toLowerCase()) ? sender : targetRaw;
    if (
      targetPlayer &&
      VALID_MC_USERNAME.test(targetPlayer) &&
      targetPlayer.toLowerCase() !== String(botName || '').toLowerCase()
    ) {
      return { action: 'tp', targetPlayer, allowFallbackTpa: true };
    }
  }

  const tpahereMatch = clean.match(
    /\btpahere\s+(me|[A-Za-z0-9_]{1,16})\b/i
  );
  if (tpahereMatch) {
    const targetRaw = tpahereMatch[1];
    const targetPlayer = targetRaw.toLowerCase() === 'me' ? sender : targetRaw;
    if (targetPlayer && VALID_MC_USERNAME.test(targetPlayer)) {
      return { action: 'tpahere', targetPlayer };
    }
  }

  return null;
}

/**
 * Listens to Minecraft chat & server messages, validates authorization for
 * commands, handles autonomous conversational replies + TPA/teleport events,
 * and enqueues natural-language tasks for the autonomous planner.
 */
class ChatHandler extends EventEmitter {
  constructor({
    config,
    logger,
    taskManager,
    registry,
    connectionManager,
    memoryManager,
    openrouter,
    autoLearner,
  } = {}) {
    super();
    this.config = config;
    this.logger = logger;
    this.taskManager = taskManager;
    this.registry = registry;
    this.connectionManager = connectionManager;
    this.memoryManager = memoryManager;
    this.openrouter = openrouter || null;
    this.autoLearner = autoLearner || null;

    this.lastChatSentAt = 0;
    this.lastAutoReplyAt = 0;
    this._autoReplyInFlight = false;
    this.pendingTpa = null;
    this.chatQueue = [];
    this.sendingQueue = false;
    this.recentMessages = [];
    this._recentIncomingChat = [];
    this._attachedBot = null;
  }

  attachToBot(bot) {
    if (!bot || this._attachedBot === bot) return;
    this._attachedBot = bot;

    bot.on('chat', (username, message) => {
      this._recentIncomingChat.push({ username, message: String(message || '').trim(), ts: Date.now() });
      if (this._recentIncomingChat.length > 20) this._recentIncomingChat.shift();
      this.handleIncomingMessage({ username, message, channel: 'chat' });
    });

    bot.on('whisper', (username, message) => {
      this.handleIncomingMessage({ username, message, channel: 'whisper' });
    });

    bot.on('messagestr', (message, messagePosition) => {
      if (messagePosition === 'chat') return;
      this.handleSystemMessage(message, messagePosition);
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
      message: redactSecrets(entry.message, [this.config.openrouter.apiKey]),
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

    const liveBotName = this.connectionManager?.getBot()?.username;
    const botName = liveBotName || this.config.minecraft.username;
    const prefix = this.config.chat.prefix || `@${botName}`;
    const candidates = Array.from(
      new Set([prefix, `@${botName}`, botName, `@${this.config.minecraft.username}`, this.config.minecraft.username])
    ).filter(Boolean);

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

  /**
   * Handle server system/plugin messages (such as EssentialsX / TPA prompts).
   */
  async handleSystemMessage(rawMessage, position = 'system') {
    const clean = stripMcFormatting(rawMessage);
    if (!clean) return { ignored: true, reason: 'empty' };

    // Avoid echoing our own chat back or duplicating recent chat event strings
    const now = Date.now();
    const recentlyMatchedChat = this._recentIncomingChat.some(
      (c) => now - c.ts < 800 && c.message && clean.includes(c.message)
    );
    const recentlySentOutgoing = this.recentMessages
      .slice(-8)
      .some((m) => m.direction === 'outgoing' && m.message && clean.includes(m.message));
    if (recentlyMatchedChat || recentlySentOutgoing) {
      return { ignored: true, reason: 'duplicate_chat' };
    }

    this._recordMessage({
      sender: 'SERVER',
      message: clean,
      channel: 'system',
      direction: 'incoming',
      position,
    });

    const tpa = parseTpaSystemMessage(clean);
    if (!tpa) {
      return { handled: false, channel: 'system' };
    }

    this.pendingTpa = {
      from: tpa.requester,
      direction: tpa.direction,
      timestamp: Date.now(),
      raw: clean,
    };
    this.emit('tpa_received', this.pendingTpa);

    if (!this.config.chat.autoAcceptTpa) {
      return { handled: true, mode: 'tpa_logged', tpa: this.pendingTpa };
    }

    if (
      this.config.chat.autoAcceptTpaOnlyAuthorized &&
      !isPlayerAuthorized(tpa.requester, this.config)
    ) {
      if (this.logger) {
        this.logger.warn(`Ignoring TPA from unauthorized player "${tpa.requester}" (AUTO_ACCEPT_TPA_ONLY_AUTHORIZED=true).`);
      }
      this.sendChat(`Sorry ${tpa.requester}, I only accept teleport requests from authorized players.`);
      return { handled: false, reason: 'tpa_unauthorized', requester: tpa.requester };
    }

    const res = await this.executeTeleportAction({
      action: 'accept',
      targetPlayer: tpa.requester,
      bot: this.connectionManager?.getBot(),
    });

    if (res.ok) {
      this.pendingTpa = null;
      this.sendChat(`Accepted teleport request from ${tpa.requester}!`);
      this.emit('auto_action', {
        type: 'tpa_accept',
        target: tpa.requester,
        commandSent: res.commandSent,
      });
      if (this.autoLearner) {
        this.autoLearner.recordLesson({
          category: 'notes',
          key: 'tpa auto accept',
          text: `Auto-accepted teleport request from ${tpa.requester} with ${res.commandSent}.`,
        });
      }
    }
    return { handled: true, mode: 'auto_tpa_accept', requester: tpa.requester, res };
  }

  /**
   * Execute an allowlisted teleport/TPA server command safely.
   */
  async executeTeleportAction({ action, targetPlayer = null, allowFallbackTpa = false, bot = null } = {}) {
    const activeBot = bot || this.connectionManager?.getBot();
    if (!activeBot || !activeBot.entity) {
      return {
        ok: false,
        errorCode: 'BOT_NOT_CONNECTED',
        error: 'Bot is not connected/spawned on the server.',
      };
    }

    const cleanPlayer = targetPlayer ? String(targetPlayer).trim() : null;
    if (cleanPlayer && !VALID_MC_USERNAME.test(cleanPlayer)) {
      return {
        ok: false,
        errorCode: 'INVALID_PLAYER_NAME',
        error: `Invalid Minecraft username "${cleanPlayer}".`,
      };
    }

    let cmd = null;
    if (action === 'accept') {
      cmd = '/tpaccept';
    } else if (action === 'deny') {
      cmd = '/tpdeny';
    } else if (['tpa', 'tpahere', 'tp'].includes(action)) {
      if (!cleanPlayer) {
        return {
          ok: false,
          errorCode: 'MISSING_TARGET_PLAYER',
          error: `Target player username is required for /${action}.`,
        };
      }
      cmd = `/${action} ${cleanPlayer}`;
    } else {
      return {
        ok: false,
        errorCode: 'INVALID_TP_ACTION',
        error: `Unsupported teleport action "${action}".`,
      };
    }

    const captureFeedback = (waitMs = 900) =>
      new Promise((resolve) => {
        if (typeof activeBot.on !== 'function' || typeof activeBot.removeListener !== 'function') {
          resolve('');
          return;
        }
        const collected = [];
        const listener = (msg, pos) => {
          if (pos === 'chat') return;
          const clean = stripMcFormatting(msg);
          if (clean) collected.push(clean);
        };
        activeBot.on('messagestr', listener);
        setTimeout(() => {
          activeBot.removeListener('messagestr', listener);
          resolve(collected.join(' | '));
        }, waitMs);
      });

    if (this.logger) {
      this.logger.info(`Sending teleport command: ${cmd}`);
    }

    const feedbackPromise = captureFeedback(850);
    activeBot.chat(cmd);
    let feedback = await feedbackPromise;

    // If /tp failed on non-OP TPA server, automatically fall back to /tpa <player>
    if (
      action === 'tp' &&
      allowFallbackTpa &&
      cleanPlayer &&
      /(unknown|incomplete command|permission|do not have|no permission|not allowed)/i.test(feedback)
    ) {
      const fallbackCmd = `/tpa ${cleanPlayer}`;
      if (this.logger) {
        this.logger.info(`"/tp" rejected by server ("${feedback}"); falling back to "${fallbackCmd}"`);
      }
      const fallbackPromise = captureFeedback(850);
      activeBot.chat(fallbackCmd);
      const fallbackFeedback = await fallbackPromise;
      return {
        ok: true,
        action: 'tpa',
        commandSent: fallbackCmd,
        fallbackFrom: cmd,
        serverFeedback: fallbackFeedback || feedback,
      };
    }

    if (action === 'accept' || action === 'deny') {
      this.pendingTpa = null;
    }

    return {
      ok: true,
      action,
      commandSent: cmd,
      serverFeedback: feedback || null,
    };
  }

  _shouldConsiderAutoReply(rawMessage, username, bot) {
    if (!this.config.chat.autoReply || !this.openrouter || !bot?.entity) {
      return false;
    }
    const clean = stripMcFormatting(rawMessage);
    if (!clean || clean.startsWith('/')) return false;

    const now = Date.now();
    const cooldown = this.config.chat.autoReplyCooldownMs || 5000;
    if (this._autoReplyInFlight || now - this.lastAutoReplyAt < cooldown) {
      return false;
    }

    const lower = clean.toLowerCase();
    const botNames = [
      bot.username,
      this.config.minecraft.username,
      this.config.chat.prefix?.replace(/^@/, ''),
    ]
      .filter(Boolean)
      .map((n) => n.toLowerCase());

    if (botNames.some((n) => lower.includes(n))) return true;
    if (/\b(bot|ai)\b/i.test(lower)) return true;
    if (clean.includes('?')) return true;
    if (/^(hi|hello|hey|yo|sup|hola|namaste|good morning|good evening|gg|thanks|thank you|ty|thx|anyone|anybody|who|what|where|why|how|can|will|do|are)\b/i.test(lower)) {
      return true;
    }

    const otherPlayers = Object.keys(bot.players || {}).filter(
      (p) => p.toLowerCase() !== String(bot.username || '').toLowerCase()
    );
    if (otherPlayers.length > 0 && otherPlayers.length <= 2) {
      return true;
    }

    return false;
  }

  async _generateAutonomousReply({ username, message, channel = 'chat', bot }) {
    if (!this.openrouter || this._autoReplyInFlight) return null;
    this._autoReplyInFlight = true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9000);

    try {
      const pos = bot?.entity?.position;
      const snap = this.taskManager?.getStatusSnapshot?.() || { activeTask: null };
      const recentChat = this.getRecentMessages(8).map((m) => `[${m.channel}] ${m.sender}: ${m.message}`);

      const invSummary = bot ? summarizeInventory(bot) : { counts: {} };
      const topInv = Object.fromEntries(
        Object.entries(invSummary.counts || {})
          .sort((a, b) => b[1] - a[1])
          .slice(0, 8)
      );
      const statusSummary = {
        position: pos ? { x: Math.round(pos.x), y: Math.round(pos.y), z: Math.round(pos.z) } : null,
        health: bot?.health ?? 20,
        food: bot?.food ?? 20,
        equipped: bot ? getEquippedSlots(bot) : {},
        inventory: topInv,
        activeTask: snap.activeTask?.instruction || 'idle',
        pendingTpa: this.pendingTpa || null,
      };

      const completion = await this.openrouter.chatCompletion({
        messages: [
          {
            role: 'system',
            content:
              `You are "${bot?.username || this.config.minecraft.username}", an autonomous Minecraft player chatting in-game. Look at the recent chat and write ONE short, natural, friendly plain-text sentence (max 120 chars, no markdown, no code) replying to the player. If the message is clearly meant only for someone else and doesn't need your reply, output exactly [SILENT].`,
          },
          {
            role: 'user',
            content: JSON.stringify({
              latestSender: username,
              latestChannel: channel,
              latestMessage: message,
              recentChat,
              botState: statusSummary,
            }),
          },
        ],
        maxTokens: 90,
        temperature: 0.4,
        abortSignal: controller.signal,
      });

      const reply = stripMcFormatting(completion?.content || '');
      if (!reply || /^\[?silent\]?$/i.test(reply)) {
        return null;
      }

      this.lastAutoReplyAt = Date.now();
      this.sendChat(reply);
      this.emit('auto_action', {
        type: 'auto_chat_reply',
        target: username,
        incoming: message,
        reply,
      });
      return reply;
    } catch (err) {
      if (this.logger) {
        this.logger.debug(`Autonomous chat reply failed: ${err.message}`);
      }
      return null;
    } finally {
      clearTimeout(timer);
      this._autoReplyInFlight = false;
    }
  }

  async handleIncomingMessage({ username, message, channel = 'chat' }) {
    const bot = this.connectionManager?.getBot();
    const myName = bot?.username || this.config.minecraft.username;

    if (!username || username.toLowerCase() === myName.toLowerCase()) {
      return { ignored: true, reason: 'own_message' };
    }

    this._recordMessage({ sender: username, message, channel, direction: 'incoming' });

    // Whispers are directly addressed; public chat requires prefix/mention for commands
    const instruction =
      channel === 'whisper'
        ? String(message || '').trim()
        : this.parseAddressedInstruction(message);

    if (instruction) {
      if (!isPlayerAuthorized(username, this.config)) {
        this.logger.warn(`Unauthorized chat command from "${username}": "${instruction}"`);
        this.sendChat(`Sorry ${username}, you are not authorized to command me.`);
        return { handled: false, reason: 'unauthorized' };
      }

      return this.executeCommand({ instruction, requestedBy: username });
    }

    // Autonomous handling of unprefixed social chat & teleport requests
    const tpIntent = this.config.chat.autoTpRequests
      ? parseChatTpIntent(message, username, myName)
      : null;

    if (tpIntent) {
      if (tpIntent.action === 'accept' || tpIntent.action === 'deny') {
        const hasPending =
          Boolean(this.pendingTpa) && Date.now() - this.pendingTpa.timestamp < 120000;
        if (hasPending || /\b(tpaccept|tpdeny|accept\s+(?:tp|tpa)|deny\s+(?:tp|tpa))\b/i.test(message)) {
          const authOk =
            !this.config.chat.autoAcceptTpaOnlyAuthorized || isPlayerAuthorized(username, this.config);
          if (!this.config.chat.autoAcceptTpa || !authOk) {
            return { ignored: true, reason: 'tpa_policy_blocked' };
          }
          const res = await this.executeTeleportAction({
            action: tpIntent.action,
            targetPlayer: tpIntent.targetPlayer,
            bot,
          });
          if (res.ok) {
            this.sendChat(
              tpIntent.action === 'accept'
                ? `Accepted teleport request from ${username}!`
                : `Declined teleport request from ${username}.`
            );
            this.emit('auto_action', {
              type: `tpa_${tpIntent.action}`,
              target: username,
              commandSent: res.commandSent,
            });
          }
          return { handled: true, mode: 'auto_tp', action: tpIntent.action, res };
        }
      } else {
        const tpAuthOk =
          !this.config.chat.autoTpOnlyAuthorized || isPlayerAuthorized(username, this.config);
        if (!tpAuthOk) {
          this.sendChat(`Sorry ${username}, add your username to AUTHORIZED_PLAYERS or send /tpa ${myName}!`);
          return { handled: false, reason: 'tp_unauthorized' };
        }
        const res = await this.executeTeleportAction({
          action: tpIntent.action,
          targetPlayer: tpIntent.targetPlayer,
          allowFallbackTpa: Boolean(tpIntent.allowFallbackTpa),
          bot,
        });
        if (res.ok) {
          this.sendChat(`Teleporting to ${tpIntent.targetPlayer} (${res.commandSent})!`);
          this.emit('auto_action', {
            type: 'chat_tp',
            target: tpIntent.targetPlayer,
            commandSent: res.commandSent,
          });
        }
        return { handled: true, mode: 'auto_tp', action: tpIntent.action, res };
      }
    }

    if (this._shouldConsiderAutoReply(message, username, bot)) {
      const reply = await this._generateAutonomousReply({ username, message, channel, bot });
      if (reply) {
        return { handled: true, mode: 'auto_reply', reply };
      }
    }

    return { ignored: true, reason: 'not_addressed' };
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
        `Commands: ${this.config.chat.prefix} <goal> | stop | status | inventory | follow me | tp to me | accept tp | return to base`
      );
      return { handled: true, mode: 'instant', command: 'help' };
    }

    // Instant TP / TPA commands when directly addressed (0 LLM tokens)
    const directTp = parseChatTpIntent(clean, requestedBy, bot?.username || this.config.minecraft.username);
    if (
      directTp &&
      /^(?:please\s+)?(?:accept\b|deny\b|reject\b|decline\b|tpaccept\b|tpdeny\b|tp\b|tpa\b|tpahere\b|teleport\b|send\s+(?:a\s+)?tpa\b)/i.test(clean)
    ) {
      if (!bot?.entity) {
        replyInGame('I am not connected to the server right now.');
        return { handled: true, mode: 'instant', command: 'teleport_offline' };
      }
      const res = await this.executeTeleportAction({
        action: directTp.action,
        targetPlayer: directTp.targetPlayer,
        allowFallbackTpa: Boolean(directTp.allowFallbackTpa),
        bot,
      });
      if (res.ok) {
        replyInGame(
          directTp.action === 'accept'
            ? `Accepted teleport (${res.commandSent}).`
            : directTp.action === 'deny'
              ? `Declined teleport (${res.commandSent}).`
              : `Executed ${res.commandSent}.`
        );
      } else {
        replyInGame(res.error);
      }
      return { handled: true, mode: 'instant', command: 'teleport_action', res };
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
    const clean = redactSecrets(String(rawText || ''), [this.config.openrouter.apiKey])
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
