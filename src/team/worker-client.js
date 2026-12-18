'use strict';

const { performance } = require('perf_hooks');
const crypto = require('crypto');
const { PROTOCOL_VERSION, normalizeWorld, validId, digest } = require('./protocol');

class WorkerClient {
  constructor({ config, profile, fingerprint, fetchImpl = fetch }) {
    this.config = config;
    this.profile = profile;
    this.fingerprint = fingerprint;
    this.fetch = fetchImpl;
    this.registration = null;
    this.retirements = [];
    this.controlMode = 'active';
    this.pinKey = `${config.team.teamId}:${config.team.url}`;
  }

  async request(endpoint, secret, body) {
    const response = await this.fetch(`${this.config.team.url}/api/v1/${endpoint}`, {
      method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(4000),
      redirect: 'error',
    });
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.error?.message || 'Coordinator request failed.'), { code: result.error?.code, status: response.status });
    return result;
  }

  async register(rotations = 0) {
    await this.flushRetirements();
    const { team } = this.config;
    const { workerId, workerSecret, sessionId, sessionSecret } = this.profile;
    const world = normalizeWorld(this.config);
    const expectedWorld = { dimension: world.dimension, epoch: world.epoch };
    if (team.localServerConfigured) Object.assign(expectedWorld, { host: world.host, port: world.port, version: world.version });
    let result;
    try { result = await this.request('workers/register', team.enrollmentToken, {
      protocolVersion: PROTOCOL_VERSION, fingerprint: this.fingerprint, teamId: team.teamId,
      bossId: this.profile.getPinnedBoss(this.pinKey), expectedWorld,
      workerId, workerSecret, sessionId, sessionSecret,
      requestedUsername: team.usernameMode === 'manual' ? this.config.minecraft.username : null,
    }); } catch (error) {
      if (['SESSION_ROTATION_REQUIRED', 'SESSION_STOPPED'].includes(error.code) && rotations < 1) {
        this.rotateSession();
        return this.register(rotations + 1);
      }
      throw error;
    }
    if (result.protocolVersion !== PROTOCOL_VERSION || !validId(result.bossId) || result.teamId !== team.teamId || result.workerId !== workerId || result.sessionId !== sessionId || typeof result.executionEnabled !== 'boolean' || !/^[A-Za-z0-9_]{1,16}$/.test(result.username)) throw new Error('Unexpected coordinator registration response; worker execution remains disabled.');
    for (const [key, value] of Object.entries(expectedWorld)) {
      if (value !== false && result.world?.[key] !== value) throw new Error('Coordinator returned a different world scope; worker remains stopped.');
    }
    this.profile.pinBoss(this.pinKey, result.bossId);
    this.profile.pinBoss(`${this.pinKey}:signing-key`, digest(result.authorityKey));
    this.registration = result;
    this.controlMode = result.controlMode || 'active';
    return result;
  }

  identity() {
    return { bossId: this.registration.bossId, teamId: this.config.team.teamId, workerId: this.profile.workerId, sessionId: this.profile.sessionId };
  }

  rotateSession() {
    if (this.profile.rotateSession) this.profile.rotateSession();
    else { this.profile.sessionId = crypto.randomUUID(); this.profile.sessionSecret = crypto.randomBytes(32).toString('hex'); }
    this.registration = null;
  }

  attachGateway(gateway) {
    this.gateway?.revoke('session replaced');
    this.gateway = gateway;
  }

  async heartbeat() {
    try {
      const result = await this.request('workers/heartbeat', this.profile.sessionSecret, this.identity());
      this.controlMode = result.controlMode || 'active';
      if (result.revocations?.some((entry) => entry.assignmentId === this.gateway?.lease?.assignmentId)) {
        this.gateway.revoke('boss revoked assignment');
        await this.stopAssignment();
      }
      return result;
    } catch (error) { this.gateway?.revoke('boss contact lost'); throw error; }
  }

  async claimBatch(batchId, requestId) {
    if (!this.gateway) throw new Error('Install the action gateway before claiming work.');
    const started = performance.now();
    try {
      const envelope = await this.request('assignments/claim', this.profile.sessionSecret, { ...this.identity(), batchId, requestId });
      this.gateway.acceptLease(envelope, started);
      return envelope;
    } catch (error) { this.gateway?.revoke('claim failed'); throw error; }
  }

  async renewAssignment() {
    const lease = this.gateway?.lease;
    if (!lease) throw new Error('No active reservation to renew.');
    const started = performance.now();
    try {
      const envelope = await this.request('assignments/renew', this.profile.sessionSecret, { ...this.identity(), assignmentId: lease.assignmentId, epoch: lease.epoch });
      this.gateway.acceptLease(envelope, started);
      return envelope;
    } catch (error) { this.gateway.revoke('renewal failed'); throw error; }
  }

  async stopAssignment() {
    const stopped = await this.gateway?.stopAndDrain();
    if (stopped?.assignmentId) return this.request('assignments/stopped', this.profile.sessionSecret, { ...this.identity(), ...stopped });
  }

  async nextAssignment(requestId) {
    if (!this.gateway) throw new Error('Install a gateway before claiming work.');
    const started = performance.now();
    const envelope = await this.request('assignments/next', this.profile.sessionSecret, { ...this.identity(), requestId, waitMs: 1000 });
    if (envelope.idle) return null;
    this.gateway.acceptLease(envelope, started);
    return envelope;
  }

  reportLive(live) { return this.request('workers/live', this.profile.sessionSecret, { ...this.identity(), live }); }
  reportResults(body) { return this.request('assignments/results', this.profile.sessionSecret, { ...this.identity(), ...body }); }
  connectionPermit() { return this.request('workers/connection-permit', this.profile.sessionSecret, this.identity()); }
  connectionOpened(connectionId) { return this.request('workers/connection-opened', this.profile.sessionSecret, { ...this.identity(), connectionId }); }
  queueRetirement(record) {
    if (this.profile.recordConnectionEnd) this.profile.recordConnectionEnd(record);
    else this.retirements.push(record);
  }
  async flushRetirements() {
    const records = this.profile.pendingRetirements ? this.profile.pendingRetirements() : this.retirements;
    for (const record of records) {
      if (record.url !== this.config.team.url || record.teamId !== this.config.team.teamId) continue;
      const { sessionSecret, url, ...body } = record;
      let result;
      // A boss restart can leave one stale pooled HTTP socket. Retirement has a
      // stable event ID, so retrying a transport failure cannot duplicate it.
      for (let attempt = 0; attempt < 2; attempt++) {
        try { result = await this.request('workers/connection-ended', sessionSecret, body); break; }
        catch (error) { if (attempt || error.status) throw error; }
      }
      if (result.accepted) {
        this.profile.ackRetirement?.(record.connectionId);
        this.retirements = this.retirements.filter((entry) => entry.eventId !== record.eventId);
      }
    }
  }
  async stop() {
    if (this.registration) await this.request('workers/stop', this.profile.sessionSecret, this.identity());
  }
}

module.exports = { WorkerClient };
