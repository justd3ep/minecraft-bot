'use strict';

const crypto = require('crypto');
const { BatchExecutor } = require('./batch-executor');
const { fault } = require('./protocol');

class TeamWorkerRuntime {
  constructor({ client, gateway, config, logger, createBotImpl, executorOptions = {} }) {
    Object.assign(this, { client, gateway, config, logger, createBotImpl, executorOptions });
    this.bot = null;
    this.connected = false;
    this.connecting = false;
    this.blocked = false;
    this.lastError = '';
    this.notifiedNonCreative = false;
  }

  async connect() {
    const registration = this.client.registration;
    if (!registration.executionEnabled) return;
    if (this.gateway.bot) {
      this.gateway = new (require('./action-gateway').ActionGateway)({ identity: this.client.identity(), world: registration.world, authorityKey: registration.authorityKey });
      this.client.attachGateway(this.gateway);
    }
    this.connecting = true;
    this.lastError = '';
    this.logger.info(`Connecting team worker ${registration.username} to ${registration.world.host}:${registration.world.port} (auth=offline, version=${registration.world.version || 'auto'})...`);
    const createBot = this.createBotImpl || require('mineflayer').createBot;
    const botOptions = { host: registration.world.host, port: registration.world.port, version: registration.world.version,
      username: registration.username, auth: 'offline', hideErrors: true };
    const { isAternosHost, createAternosConnect } = require('../bot/aternos-route');
    if (isAternosHost(registration.world.host)) {
      botOptions.connect = createAternosConnect(registration.world, this.logger);
    }
    const bot = createBot(botOptions);
    this.bot = bot;
    bot.teamConnectionId = crypto.randomUUID();
    this.transportEnded = false;
    const record = { ...this.client.identity(), connectionId: bot.teamConnectionId, sessionSecret: this.client.profile.sessionSecret,
      eventId: crypto.randomUUID(), url: this.config.team.url };
    this.client.profile.trackConnection?.(record);
    const gateway = this.gateway;
    let resolveEnd;
    this.endPromise = new Promise((resolve) => { resolveEnd = resolve; });
    bot._client.once('end', () => {
      if (this.bot === bot) { this.transportEnded = true; this.connected = false; }
      this.client.queueRetirement({ ...record, ended: true, drained: gateway.pending.size === 0 });
      resolveEnd();
    });
    this.gateway.enableBuildAdapters();
    this.gateway.attach(bot);
    bot.on('error', (error) => {
      const msg = error?.message || String(error);
      this.lastError = msg;
      this.logger.warn(`Team Minecraft connection: ${msg}`);
    });
    bot.on('kicked', (reason) => {
      const msg = typeof reason === 'string' ? reason : JSON.stringify(reason);
      this.lastError = `Kicked: ${msg}`;
      this.logger.warn(`Team worker ${registration.username} kicked: ${msg}`);
    });
    bot.on('end', () => {
      const wasConnected = this.bot === bot && this.connected;
      if (this.bot === bot) this.connected = false;
      if (wasConnected) this.logger.info(`Team worker ${registration.username} disconnected from Minecraft.`);
    });
    try {
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => done(fault(409, 'TEAM_CONNECT_TIMEOUT', 'Team Minecraft login timed out.')), this.config.minecraft.connectTimeoutMs);
        const done = (error) => {
          clearTimeout(timeout); bot.off('spawn', ready); bot.off('error', failed); bot.off('end', ended);
          error ? reject(error) : resolve();
        };
        const ready = () => done();
        const failed = (error) => done(error);
        const ended = () => done(fault(409, 'TEAM_CONNECTION_ENDED', 'Connection ended before spawn.'));
        bot.once('spawn', ready); bot.once('error', failed); bot.once('end', ended);
      });
      this.gateway.installMethods();
      await this.client.connectionOpened(bot.teamConnectionId);
      if (this.transportEnded) throw fault(409, 'TEAM_CONNECTION_ENDED', 'Connection ended during enrollment.');
      this.connected = true;
      this.lastError = '';
      this.notifiedNonCreative = false;
      bot.on('chat', (speaker, message) => {
        if (speaker.toLowerCase() === registration.username.toLowerCase()) return;
        const prefixes = ['@team', this.config.chat?.prefix].filter(Boolean);
        if (!prefixes.some((prefix) => String(message).toLowerCase().startsWith(`${prefix.toLowerCase()} `))) return;
        const playerPosition = bot.players?.[speaker]?.entity?.position;
        const origin = playerPosition ? { x: Math.floor(playerPosition.x) + 2, y: Math.floor(playerPosition.y), z: Math.floor(playerPosition.z) + 2 } : undefined;
        this.client.request('objectives/chat', this.client.profile.sessionSecret, { ...this.client.identity(), speaker, message, origin }).then((response) => {
          if (response.primary) this.gateway.sendNotice(`Objective ${response.objectiveId} received by the boss. See team status for its result.`);
        }).catch((error) => { if (!['UNAUTHORIZED_PLAYER', 'TEAMMATE_CHAT'].includes(error.code)) this.logger.warn(`Team chat request: ${error.message}`); });
      });
      const mode = bot.game?.gameMode === 1 ? 'creative' : (bot.game?.gameMode ?? 'unknown');
      this.logger.info(`Team worker ${registration.username} joined ${registration.world.host}:${registration.world.port} (version=${bot.version || registration.world.version || 'auto'}, mode=${mode}); no standalone tasks or survival routines loaded.`);
    } catch (error) { this.lastError = error?.message || String(error); this.disconnect(); this.bot = null; throw error; }
    finally { this.connecting = false; }
  }

  live() {
    const world = this.client.registration.world;
    const mode = this.bot.game?.gameMode;
    return { ...world, gameMode: mode === 1 ? 'creative' : mode, dimension: this.bot.game?.dimension, version: this.bot.version,
      connectionId: this.bot.teamConnectionId, position: { x: this.bot.entity.position.x, y: this.bot.entity.position.y, z: this.bot.entity.position.z } };
  }

  async step() {
    await this.client.flushRetirements();
    if (this.client.controlMode !== 'active') {
      this.wasPaused = true;
      if (this.client.controlMode === 'stopped') this.disconnect();
      return;
    }
    if (this.wasPaused) { this.blocked = false; this.connectAttempts = 0; this.wasPaused = false; }
    if (this.blocked) return;
    if (this.bot && !this.connected) {
      if (!this.transportEnded) return;
      this.bot = null;
    }
    if (!this.bot) {
      const permit = await this.client.connectionPermit();
      this.waitingForRetirement = !permit.ready;
      if (!permit.ready) return;
      try { await this.connect(); this.connectAttempts = 0; }
      catch (error) {
        this.connectAttempts = (this.connectAttempts || 0) + 1;
        this.lastError = error?.message || String(error);
        this.blocked = this.connectAttempts >= this.config.minecraft.reconnectMaxAttempts;
        if (this.blocked) this.logger.warn(`Team Minecraft login blocked after ${this.connectAttempts} attempts: ${this.lastError}.`);
        else this.logger.warn(`Team Minecraft login unavailable: ${this.lastError}. No assignment was started.`);
        return;
      }
    }
    if (!this.connected) return;
    const mode = this.live().gameMode;
    if (mode !== 'creative') { // stay online so an operator can change mode
      if (!this.notifiedNonCreative) {
        this.notifiedNonCreative = true;
        this.logger.warn(`Team worker ${this.client.registration.username} is in ${mode ?? 'unknown'} mode; switch it to Creative mode to accept build tasks.`);
      }
      return;
    }
    this.notifiedNonCreative = false;
    await this.client.reportLive(this.live());
    const envelope = await this.client.nextAssignment(crypto.randomUUID());
    if (!envelope) return;
    const lease = envelope.payload;
    let stopped = false;
    let timer;
    let renewal = Promise.resolve();
    const schedule = () => {
      if (stopped) return;
      timer = setTimeout(() => {
        renewal = (async () => {
          await this.client.heartbeat();
          await this.client.renewAssignment();
        })();
        renewal.then(schedule).catch(() => this.gateway.revoke('Lease renewal failed'));
      }, 2000);
    };
    const stopRenewal = async () => { stopped = true; clearTimeout(timer); await renewal; };
    schedule();
    try {
      const executor = new BatchExecutor({ bot: this.bot, gateway: this.gateway, config: this.config, ...this.executorOptions, beforeFinish: stopRenewal });
      const result = await executor.execute();
      const body = { ...result, eventId: crypto.randomUUID(), assignmentId: lease.assignmentId, epoch: lease.epoch };
      let response;
      for (let attempt = 0; attempt < 2; attempt++) {
        try { response = await this.client.reportResults(body); break; }
        catch (error) { if (attempt || error.status && error.status < 500) throw error; }
      }
      this.logger.info(`Team ${lease.kind} batch ${lease.batchId}: ${result.observations.length} measured cells; project ${response.project.state}.`);
    } catch (error) {
      this.gateway.revoke('Batch stopped without accepted evidence');
      await this.client.stopAssignment().catch(() => {});
      this.logger.warn(`Team work stopped: ${error.code || 'WORKER_ERROR'}: ${error.message}. Uncertain cells remain quarantined.`);
    } finally { await stopRenewal().catch(() => {}); }
  }

  disconnect() {
    this.connected = false;
    this.gateway.revoke('Worker disconnected');
    try { this.bot?.end?.('Team worker stopped'); } catch { /* coordinator retains uncertain work */ }
  }

  async waitForEnd(timeoutMs = 3000) {
    if (!this.bot || this.transportEnded) return true;
    let timer;
    const ended = await Promise.race([this.endPromise.then(() => true), new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); })]);
    clearTimeout(timer); return ended;
  }
}

module.exports = { TeamWorkerRuntime };
