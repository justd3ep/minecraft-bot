'use strict';

const EventEmitter = require('events');
const mineflayer = require('mineflayer');
const { loadBotPlugins, configureBotMovements } = require('./plugins');
const { attachBotEvents } = require('./events');
const { bindConnection, scopeFor } = require('./runtime-context');
const { isAternosHost, createAternosConnect } = require('./aternos-route');
const endpointKey = endpoint => endpoint && `${endpoint.host}:${endpoint.port}`;

/**
 * Manages the Mineflayer client lifecycle, offline Aternos authentication,
 * downtime detection, and exponential-backoff reconnection.
 */
class BotConnectionManager extends EventEmitter {
  constructor({ config, logger, memoryManager, createBotImpl } = {}) {
    super();
    this.config = config;
    this.logger = logger;
    this.memoryManager = memoryManager;
    this.createBotImpl = createBotImpl || mineflayer.createBot;

    this.bot = null;
    this.status = 'disconnected';
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.manualStop = false;
    this.lastError = null;
    this.lastDisconnectReason = null;
    this.connectedAt = null;
    this.nextReconnectAt = null;
    this.hasSpawnedOnce = false;
    this.failedDirectRoute = null;
  }

  getBot() {
    return this.bot;
  }

  isConnected() {
    return Boolean(this.bot && this.bot.entity && this.status === 'connected');
  }

  _connectionEndpoint() {
    const mc = this.config.minecraft;
    return mc.directEndpoint && endpointKey(mc.directEndpoint) !== this.failedDirectRoute ? mc.directEndpoint : mc;
  }

  getStatus() {
    return {
      status: this.status,
      host: this.config.minecraft.host,
      port: this.config.minecraft.port,
      ...(this._connectionEndpoint() === this.config.minecraft.directEndpoint ? { directEndpoint: { ...this.config.minecraft.directEndpoint } } : {}),
      username: this.config.minecraft.username,
      version: this.bot?.version || this.config.minecraft.version || 'auto',
      auth: 'offline',
      reconnectAttempt: this.reconnectAttempt,
      maxReconnectAttempts: this.config.minecraft.reconnectMaxAttempts,
      nextReconnectAt: this.nextReconnectAt,
      connectedAt: this.connectedAt,
      lastError: this.lastError,
      lastDisconnectReason: this.lastDisconnectReason,
    };
  }

  _setStatus(newStatus) {
    if (this.status !== newStatus) {
      this.status = newStatus;
      this.emit('status_change', this.getStatus());
    }
  }

  async connect() {
    if (this.config.team?.role && this.config.team.role !== 'standalone') {
      const error = new Error('Team Minecraft connections require the stage 3 assignment executor; standalone connection startup is disabled for team roles.');
      error.code = 'TEAM_EXECUTION_DISABLED';
      throw error;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.nextReconnectAt = null;
    }

    this.manualStop = false;
    this.lastError = null;
    this._cleanupCurrentBot();
    this._setStatus(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');

    const mc = this.config.minecraft;
    const endpoint = this._connectionEndpoint();
    const usingDirect = endpoint === mc.directEndpoint;
    const fallBackFromDirect = reason => {
      if (!usingDirect || this.failedDirectRoute === endpointKey(endpoint)) return;
      this.failedDirectRoute = endpointKey(endpoint);
      this.logger.warn(`Direct route ${endpoint.host}:${endpoint.port} failed (${reason}). The next reconnect will use ${mc.host}:${mc.port}. Direct addresses may change when the server restarts.`);
    };
    this.memoryManager?.setWorldScope?.(scopeFor(this.config));
    const direct = usingDirect ? ` via ${endpoint.host}:${endpoint.port}` : '';
    this.logger.info(
      `Connecting to Minecraft server ${mc.host}:${mc.port}${direct} as "${mc.username}" (auth=offline, version=${mc.version || 'auto'})...`
    );

    return new Promise((resolve, reject) => {
      let settled = false;
      let kickReason = null;
      const connectTimeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          const err = new Error(`Connection timed out after ${mc.connectTimeoutMs}ms`);
          this.lastError = err.message;
          this.logger.error(err.message);
          fallBackFromDirect('connect_timeout');
          this._cleanupCurrentBot();
          this._scheduleReconnect('connect_timeout');
          reject(err);
        }
      }, mc.connectTimeoutMs);

      const botOptions = {
        host: endpoint.host,
        port: endpoint.port,
        username: mc.username,
        auth: 'offline', // Enforced offline/cracked mode for Aternos
        hideErrors: false,
        checkTimeoutInterval: Math.max(30000, mc.connectTimeoutMs),
      };
      if (mc.version) {
        botOptions.version = mc.version;
      }
      if (!usingDirect && isAternosHost(mc.host)) {
        botOptions.connect = createAternosConnect(mc, this.logger);
      }

      let bot;
      try {
        bot = this.createBotImpl(botOptions);
        bindConnection(bot, this.config);
        this.bot = bot;
        loadBotPlugins(bot);
      } catch (err) {
        clearTimeout(connectTimeout);
        this.lastError = err.message;
        this.logger.error(`Failed to initialize Mineflayer bot: ${err.message}`);
        if (String(err.message || '').includes('unsupported protocol version')) {
          const latest = mineflayer.latestSupportedVersion || '26.1';
          this.logger.error(
            `Mineflayer (${mineflayer.testedVersions ? `supports ${mineflayer.oldestSupportedVersion} to ${latest}` : `latest supported: ${latest}`}) does not yet support MC_VERSION="${mc.version}". Set MC_VERSION to a supported version (e.g. 26.1, 1.21.11, 1.21.4, 1.20.4) or leave MC_VERSION blank to auto-detect.`
          );
        }
        this._setStatus('disconnected');
        if (!settled) {
          settled = true;
          reject(err);
        }
        return;
      }

      attachBotEvents(bot, {
        config: this.config,
        logger: this.logger,
        memoryManager: this.memoryManager,
        emitter: this,
      });

      bot.once('spawn', () => {
        clearTimeout(connectTimeout);
        this.reconnectAttempt = 0;
        this.nextReconnectAt = null;
        this.connectedAt = new Date().toISOString();
        this.lastDisconnectReason = null;

        try {
          configureBotMovements(bot, {
            config: this.config,
            memoryManager: this.memoryManager,
            logger: this.logger,
          });
        } catch (cfgErr) {
          this.logger.warn(`Movement configuration warning: ${cfgErr.message}`);
        }

        // Save initial spawn position as fallback base if none is recorded yet
        if (this.memoryManager && bot.entity?.position) {
          const existingBase = this.memoryManager.getBaseLocation();
          if (!existingBase) {
            this.memoryManager.saveLocation({
              name: 'base',
              category: 'base',
              dimension: bot.game?.dimension || 'overworld',
              x: bot.entity.position.x,
              y: bot.entity.position.y,
              z: bot.entity.position.z,
              notes: 'Initial spawn base location (auto-saved)',
            });
            this.logger.info(
              `Saved initial base location at (${Math.round(bot.entity.position.x)}, ${Math.round(
                bot.entity.position.y
              )}, ${Math.round(bot.entity.position.z)})`
            );
          }
        }

        const isReconnect = this.hasSpawnedOnce;
        this.hasSpawnedOnce = true;
        this._setStatus('connected');

        this.logger.info(
          `Bot spawned in "${bot.game?.dimension || 'overworld'}" (MC ${bot.version}) at (${Math.round(
            bot.entity.position.x
          )}, ${Math.round(bot.entity.position.y)}, ${Math.round(bot.entity.position.z)}).`
        );

        this.emit('bot_ready', { bot, isReconnect });

        if (!settled) {
          settled = true;
          resolve(bot);
        }
      });

      bot.on('kicked', (reason) => {
        const text = typeof reason === 'string' ? reason : JSON.stringify(reason);
        kickReason = `Kicked: ${text}`;
        this.lastDisconnectReason = kickReason;
        this.logger.warn(`Bot was kicked from server: ${text}`);
        this.emit('kicked', text);
      });

      bot.on('error', (err) => {
        const msg = err?.message || String(err);
        this.lastError = msg;
        if (this._isServerOfflineError(msg)) {
          this.logger.warn(`Server appears offline or unreachable (${msg}).`);
        } else {
          this.logger.error(`Mineflayer connection error: ${msg}`);
        }

        if (!settled) {
          clearTimeout(connectTimeout);
          settled = true;
          if (!kickReason && this._isServerOfflineError(msg)) fallBackFromDirect(msg);
          this._cleanupCurrentBot();
          this._scheduleReconnect(msg);
          reject(err);
        }
      });

      bot.on('end', (reason) => {
        clearTimeout(connectTimeout);
        const endReason = kickReason || reason || 'connection_closed';
        this.lastDisconnectReason = String(endReason);
        this.connectedAt = null;
        this.logger.warn(`Disconnected from server: ${endReason}`);
        this.emit('disconnected', { reason: endReason });

        if (!settled) {
          settled = true;
          if (!kickReason && !this.manualStop && /socketclosed|connection_closed|econn|timeout|timedout/i.test(endReason)) fallBackFromDirect(endReason);
          this._cleanupCurrentBot();
          if (!this.manualStop) {
            this._scheduleReconnect(endReason);
          }
          reject(new Error(`Disconnected before spawn: ${endReason}`));
          return;
        }

        this._cleanupCurrentBot();
        if (!this.manualStop) {
          this._scheduleReconnect(endReason);
        } else {
          this._setStatus('stopped');
        }
      });
    });
  }

  _isServerOfflineError(message) {
    const lower = String(message || '').toLowerCase();
    return (
      lower.includes('econnrefused') ||
      lower.includes('etimedout') ||
      lower.includes('enotfound') ||
      lower.includes('econnreset') ||
      lower.includes('server closed') ||
      lower.includes('restarting') ||
      lower.includes('offline')
    );
  }

  _isFatalVersionError(message) {
    return /unsupported protocol version|this server is version .+ you are using version|please specify the correct version/i.test(String(message || ''));
  }

  _scheduleReconnect(reason) {
    if (this.manualStop || this.reconnectTimer) return;
    if (this._isFatalVersionError(reason)) {
      const latest = mineflayer.latestSupportedVersion || '26.1';
      this._setStatus('disconnected');
      this.logger.error(
        `Stopping automatic reconnect: Minecraft version mismatch (${reason}). Mineflayer supports up to ${latest}; install ViaVersion/ViaBackwards on the server or switch server/MC_VERSION to a supported version.`
      );
      this.emit('reconnect_exhausted', { attempts: this.reconnectAttempt, reason, fatal: true });
      return;
    }

    const mc = this.config.minecraft;
    if (this.reconnectAttempt >= mc.reconnectMaxAttempts) {
      this._setStatus('disconnected');
      this.logger.error(
        `Reached max reconnect attempts (${mc.reconnectMaxAttempts}). Stopping automatic reconnection to avoid spamming Aternos.`
      );
      this.emit('reconnect_exhausted', { attempts: this.reconnectAttempt, reason });
      return;
    }

    const attemptIndex = this.reconnectAttempt;
    this.reconnectAttempt += 1;

    const exp = mc.reconnectInitialDelayMs * Math.pow(2, attemptIndex);
    const jitter = Math.floor(Math.random() * 1500);
    const delayMs = Math.min(mc.reconnectMaxDelayMs, exp + jitter);

    this.nextReconnectAt = new Date(Date.now() + delayMs).toISOString();
    this._setStatus('reconnecting');

    this.logger.info(
      `Scheduling reconnect attempt ${this.reconnectAttempt}/${mc.reconnectMaxAttempts} in ${Math.round(
        delayMs / 1000
      )}s (reason: ${reason})`
    );
    this.emit('reconnecting', {
      attempt: this.reconnectAttempt,
      maxAttempts: mc.reconnectMaxAttempts,
      delayMs,
      nextReconnectAt: this.nextReconnectAt,
    });

    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      this.nextReconnectAt = null;
      if (this.manualStop) return;
      try {
        await this.connect();
      } catch (_err) {
        // Reconnect loop handles scheduling inside connect() error/end paths
      }
    }, delayMs);
  }

  _cleanupCurrentBot() {
    if (!this.bot) return;
    const current = this.bot;
    this.bot = null;
    try {
      current.removeAllListeners();
      if (current.pathfinder && typeof current.pathfinder.stop === 'function') {
        current.pathfinder.stop();
      }
      if (current.pvp && typeof current.pvp.forceStop === 'function') {
        current.pvp.forceStop();
      }
      if (typeof current.end === 'function') {
        current.end('cleanup');
      }
    } catch (_err) {
      // Best-effort cleanup
    }
  }

  disconnect() {
    this.manualStop = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.nextReconnectAt = null;
    }
    if (this.bot) {
      try {
        this.bot.quit('Shutting down gracefully');
      } catch (_err) {
        // Ignore
      }
    }
    this._cleanupCurrentBot();
    this._setStatus('stopped');
    this.logger.info('Bot disconnected cleanly.');
  }
}

module.exports = {
  BotConnectionManager,
};
