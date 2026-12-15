import React, { useEffect, useMemo, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import {
  Activity,
  Bot,
  Box,
  CheckCircle2,
  Compass,
  Cpu,
  Heart,
  MessageSquare,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldAlert,
  Square,
  Terminal,
  Utensils,
} from 'lucide-react';

const PRESET_MODELS = [
  'openai/gpt-4o-mini',
  'openai/gpt-4o',
  'anthropic/claude-3.5-sonnet',
  'google/gemini-2.0-flash-001',
  'meta-llama/llama-3.3-70b-instruct',
  'deepseek/deepseek-chat',
];

function StatusBadge({ status }) {
  const styles = {
    connected: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
    connecting: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
    reconnecting: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
    disconnected: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
    stopped: 'bg-slate-700/40 text-slate-300 border-slate-600/40',
  };
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium capitalize ${
        styles[status] || styles.disconnected
      }`}
    >
      <span
        className={`h-2 w-2 rounded-full ${
          status === 'connected'
            ? 'bg-emerald-400 animate-pulse'
            : status === 'reconnecting' || status === 'connecting'
            ? 'bg-amber-400 animate-ping'
            : 'bg-rose-400'
        }`}
      />
      {status || 'disconnected'}
    </span>
  );
}

export default function App() {
  const [state, setState] = useState(null);
  const [chatInput, setChatInput] = useState('');
  const [modelInput, setModelInput] = useState('');
  const [availableModels, setAvailableModels] = useState(PRESET_MODELS);
  const [logFilter, setLogFilter] = useState('all');
  const [busyAction, setBusyAction] = useState('');
  const [banner, setBanner] = useState(null);
  const logsEndRef = useRef(null);

  useEffect(() => {
    fetch('/api/state')
      .then((r) => r.json())
      .then((res) => {
        if (res.ok && res.data) {
          setState(res.data);
          setModelInput(res.data.config?.openrouter?.model || 'openai/gpt-4o-mini');
        }
      })
      .catch(() => {});

    const socket = io();
    socket.on('state:update', (payload) => {
      setState(payload);
      if (payload?.config?.openrouter?.model) {
        setModelInput((prev) => prev || payload.config.openrouter.model);
      }
    });
    socket.on('connection:update', (conn) => {
      setState((prev) => (prev ? { ...prev, connection: conn } : prev));
    });
    socket.on('telemetry:update', (telemetry) => {
      setState((prev) => (prev ? { ...prev, telemetry } : prev));
    });
    socket.on('tasks:update', (tasks) => {
      setState((prev) => (prev ? { ...prev, tasks } : prev));
    });
    socket.on('usage:update', (usage) => {
      setState((prev) => (prev ? { ...prev, usage } : prev));
    });
    socket.on('chat:message', (msg) => {
      setState((prev) =>
        prev
          ? { ...prev, recentChat: [...(prev.recentChat || []).slice(-60), msg] }
          : prev
      );
    });
    socket.on('log:entry', (entry) => {
      setState((prev) =>
        prev
          ? { ...prev, recentLogs: [...(prev.recentLogs || []).slice(-140), entry] }
          : prev
      );
    });

    return () => socket.disconnect();
  }, []);

  const filteredLogs = useMemo(() => {
    const logs = state?.recentLogs || [];
    if (logFilter === 'all') return logs;
    return logs.filter((l) => String(l.level || '').includes(logFilter));
  }, [state?.recentLogs, logFilter]);

  async function postAction(endpoint, body = null, label = '') {
    setBusyAction(label);
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      const json = await res.json();
      if (!json.ok) {
        setBanner({ type: 'error', text: json.error || 'Action failed' });
      }
      return json;
    } catch (err) {
      setBanner({ type: 'error', text: err.message });
      return null;
    } finally {
      setBusyAction('');
    }
  }

  async function handleSendChat(e) {
    e.preventDefault();
    const text = chatInput.trim();
    if (!text) return;
    setChatInput('');
    await postAction('/api/chat', { message: text }, 'chat');
  }

  async function handleModelSave(e) {
    e.preventDefault();
    const clean = modelInput.trim();
    if (!clean) return;
    const res = await postAction('/api/config/model', { model: clean }, 'model');
    if (res?.ok) {
      setBanner({ type: 'ok', text: `Switched OpenRouter model to ${clean}` });
    }
  }

  async function handleLoadModels() {
    setBusyAction('loadModels');
    try {
      const res = await fetch('/api/models');
      const json = await res.json();
      if (json.ok && Array.isArray(json.models)) {
        const merged = Array.from(
          new Set([...PRESET_MODELS, ...json.models.map((m) => m.id)])
        );
        setAvailableModels(merged);
        setBanner({ type: 'ok', text: `Loaded ${json.models.length} tool-capable models from OpenRouter.` });
      }
    } catch (err) {
      setBanner({ type: 'error', text: err.message });
    } finally {
      setBusyAction('');
    }
  }

  const conn = state?.connection || {};
  const tel = state?.telemetry || {};
  const tasks = state?.tasks || {};
  const activeTask = tasks.activeTask;
  const usage = state?.usage || {};
  const pos = tel.position;

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 p-4 md:p-6">
      <div className="max-w-7xl mx-auto space-y-5">
        {/* Top Bar */}
        <header className="flex flex-col md:flex-row md:items-center md:justify-between gap-4 rounded-2xl border border-slate-800 bg-slate-900/70 p-4">
          <div className="flex items-center gap-3">
            <div className="h-11 w-11 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
              <Bot className="h-6 w-6" />
            </div>
            <div>
              <div className="flex items-center gap-2.5">
                <h1 className="text-lg font-semibold tracking-tight">
                  {conn.username || 'AI_Bot'} — Autonomous Minecraft Agent
                </h1>
                <StatusBadge status={conn.status} />
              </div>
              <p className="text-xs text-slate-400 mt-0.5">
                Server: <span className="text-slate-200 font-mono">{conn.host || 'not set'}:{conn.port || 25565}</span>
                {' · '}Auth: <span className="text-emerald-300">offline (Aternos)</span>
                {' · '}Version: <span className="text-slate-200">{conn.version || 'auto'}</span>
                {conn.status === 'reconnecting' && (
                  <span className="text-amber-300 ml-2">
                    (Retry {conn.reconnectAttempt}/{conn.maxReconnectAttempts})
                  </span>
                )}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => postAction('/api/control/resume', null, 'resume')}
              disabled={busyAction === 'resume'}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 px-3 py-1.5 text-xs font-medium transition disabled:opacity-50"
            >
              <Play className="h-3.5 w-3.5" /> Resume
            </button>
            <button
              onClick={() => postAction('/api/control/pause', null, 'pause')}
              disabled={busyAction === 'pause'}
              className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 px-3 py-1.5 text-xs font-medium transition disabled:opacity-50"
            >
              <Pause className="h-3.5 w-3.5" /> Pause
            </button>
            <button
              onClick={() => postAction('/api/control/stop', null, 'stop')}
              disabled={busyAction === 'stop'}
              className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 px-3 py-1.5 text-xs font-medium transition disabled:opacity-50"
            >
              <Square className="h-3.5 w-3.5" /> Stop All
            </button>
            <button
              onClick={() => postAction('/api/control/undo', null, 'undo')}
              disabled={busyAction === 'undo'}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 px-3 py-1.5 text-xs font-medium transition disabled:opacity-50"
            >
              <RotateCcw className="h-3.5 w-3.5" /> Undo Edit
            </button>
            <button
              onClick={() => postAction('/api/control/reconnect', null, 'reconnect')}
              disabled={busyAction === 'reconnect'}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 px-3 py-1.5 text-xs font-medium transition disabled:opacity-50"
            >
              <RefreshCw className="h-3.5 w-3.5" /> Reconnect
            </button>
          </div>
        </header>

        {banner && (
          <div
            className={`flex items-center justify-between rounded-xl border px-4 py-2.5 text-xs ${
              banner.type === 'error'
                ? 'border-rose-500/30 bg-rose-500/10 text-rose-200'
                : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
            }`}
          >
            <span>{banner.text}</span>
            <button onClick={() => setBanner(null)} className="underline opacity-80 hover:opacity-100">
              Dismiss
            </button>
          </div>
        )}

        {/* Vitals + Position + Model + Usage */}
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4 space-y-3">
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span className="flex items-center gap-1.5 font-medium text-slate-300">
                <Heart className="h-4 w-4 text-rose-400" /> Survival Vitals
              </span>
              <span>{tel.gameMode || 'survival'}</span>
            </div>
            <div className="space-y-2">
              <div>
                <div className="flex justify-between text-xs mb-1">
                  <span>Health</span>
                  <span className="font-mono">{tel.health ?? 0} / 20</span>
                </div>
                <div className="h-2 rounded-full bg-slate-800 overflow-hidden">
                  <div
                    className="h-full bg-rose-500 transition-all"
                    style={{ width: `${Math.min(100, ((tel.health ?? 0) / 20) * 100)}%` }}
                  />
                </div>
              </div>
              <div>
                <div className="flex justify-between text-xs mb-1">
                  <span className="flex items-center gap-1">
                    <Utensils className="h-3 w-3 text-amber-400" /> Hunger
                  </span>
                  <span className="font-mono">{tel.food ?? 0} / 20</span>
                </div>
                <div className="h-2 rounded-full bg-slate-800 overflow-hidden">
                  <div
                    className="h-full bg-amber-500 transition-all"
                    style={{ width: `${Math.min(100, ((tel.food ?? 0) / 20) * 100)}%` }}
                  />
                </div>
              </div>
            </div>
          </div>

          <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4 space-y-2">
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span className="flex items-center gap-1.5 font-medium text-slate-300">
                <Compass className="h-4 w-4 text-sky-400" /> World Position
              </span>
              <span className="capitalize">{tel.dimension || 'overworld'}</span>
            </div>
            <div className="font-mono text-sm text-slate-100">
              {pos ? `X: ${pos.x}  Y: ${pos.y}  Z: ${pos.z}` : 'Not spawned'}
            </div>
            <div className="text-xs text-slate-400">
              Held: <span className="text-slate-200">{tel.heldItem ? `${tel.heldItem.name} x${tel.heldItem.count}` : 'empty hand'}</span>
            </div>
            <div className="text-xs text-slate-400">
              Base:{' '}
              <span className="font-mono text-slate-200">
                {state?.memory?.baseLocation
                  ? `(${Math.round(state.memory.baseLocation.x)}, ${Math.round(
                      state.memory.baseLocation.y
                    )}, ${Math.round(state.memory.baseLocation.z)})`
                  : 'not saved'}
              </span>
            </div>
          </div>

          <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4 space-y-2">
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span className="flex items-center gap-1.5 font-medium text-slate-300">
                <Cpu className="h-4 w-4 text-violet-400" /> OpenRouter Model
              </span>
              <button
                onClick={handleLoadModels}
                className="text-sky-400 hover:text-sky-300 underline"
                type="button"
              >
                Fetch Models
              </button>
            </div>
            <form onSubmit={handleModelSave} className="space-y-2">
              <input
                list="openrouter-models"
                value={modelInput}
                onChange={(e) => setModelInput(e.target.value)}
                placeholder="openai/gpt-4o-mini"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs font-mono focus:outline-none focus:border-violet-500"
              />
              <datalist id="openrouter-models">
                {availableModels.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
              <div className="flex items-center justify-between">
                <span className="text-[11px] text-slate-400">
                  API Key: {state?.config?.openrouter?.hasApiKey ? 'Configured' : 'Missing'}
                </span>
                <button
                  type="submit"
                  className="rounded-md bg-violet-600 hover:bg-violet-500 px-2.5 py-1 text-xs font-medium"
                >
                  Apply Model
                </button>
              </div>
            </form>
          </div>

          <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4 space-y-2">
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span className="flex items-center gap-1.5 font-medium text-slate-300">
                <Activity className="h-4 w-4 text-emerald-400" /> OpenRouter Usage
              </span>
              <span>Session / Total</span>
            </div>
            <div className="grid grid-cols-2 gap-2 text-xs">
              <div className="rounded-lg bg-slate-950/70 p-2">
                <div className="text-slate-400">Requests</div>
                <div className="font-mono text-sm font-semibold">
                  {usage.session?.requests ?? 0} / {usage.persistent?.totalRequests ?? 0}
                </div>
              </div>
              <div className="rounded-lg bg-slate-950/70 p-2">
                <div className="text-slate-400">Total Tokens</div>
                <div className="font-mono text-sm font-semibold">
                  {usage.session?.totalTokens ?? 0} / {usage.persistent?.totalTokens ?? 0}
                </div>
              </div>
            </div>
            <div className="text-[11px] text-slate-400">
              Errors this session: {usage.session?.errors ?? 0}
            </div>
          </div>
        </div>

        {/* Main Workspace Grid: Objective + Inventory + Chat */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          {/* Task Planner & Progress */}
          <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4 flex flex-col space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold flex items-center gap-2">
                <CheckCircle2 className="h-4 w-4 text-emerald-400" /> Active Objective & Plan
              </h2>
              <span className="text-xs text-slate-400">Queued: {tasks.queuedCount ?? 0}</span>
            </div>

            {activeTask ? (
              <div className="space-y-3">
                <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-emerald-300 uppercase">
                      {activeTask.status}
                    </span>
                    <span className="text-[11px] text-slate-400">
                      Cycle {activeTask.progress?.cycleCount || 0}
                      {activeTask.progress?.lastTool ? ` · ${activeTask.progress.lastTool}` : ''}
                    </span>
                  </div>
                  <p className="text-sm font-medium mt-1">{activeTask.instruction}</p>
                  <div className="mt-2 h-1.5 rounded-full bg-slate-800 overflow-hidden">
                    <div
                      className="h-full bg-emerald-500 transition-all"
                      style={{ width: `${Math.min(100, state?.worldModel?.checklistPercent ?? 0)}%` }}
                    />
                  </div>
                  <div className="mt-2 grid grid-cols-3 gap-2 text-[11px] text-slate-300" aria-label="Task progress and API usage">
                    <span>Steps {state?.worldModel?.checklist?.done ?? 0}/{state?.worldModel?.checklist?.total ?? 0} ({state?.worldModel?.checklistPercent ?? 0}%)</span>
                    <span>AI requests {activeTask.progress?.efficiency?.requests ?? 0}{activeTask.progress?.localBrainUsed ? ' · Local Brain' : ''}</span>
                    <span>Actions {activeTask.progress?.efficiency?.actionCalls ?? 0}</span>
                  </div>
                  {usage?.cooldowns && (usage.cooldowns.openrouter?.active || usage.cooldowns.nous?.active) && (
                    <p className="mt-1 text-xs text-rose-300">
                      API Cooldown: {usage.cooldowns.nous?.active ? `Nous ${Math.ceil(usage.cooldowns.nous.remainingMs / 1000)}s` : ''} {usage.cooldowns.openrouter?.active ? `OpenRouter ${Math.ceil(usage.cooldowns.openrouter.remainingMs / 1000)}s` : ''}
                    </p>
                  )}
                  {state?.worldModel?.checklist?.next && <p className="mt-1 text-xs text-sky-300">Next: {state.worldModel.checklist.next}</p>}
                  {state?.worldModel?.decision && <p className="mt-1 text-xs text-slate-400">Brain: {state.worldModel.decision.action.replaceAll('_', ' ')} · {state.worldModel.decision.reason}</p>}
                  {state?.worldModel?.activeBuild && <p className="mt-1 text-xs text-amber-300">Saved build site: {state.worldModel.activeBuild.origin?.x}, {state.worldModel.activeBuild.origin?.y}, {state.worldModel.activeBuild.origin?.z}</p>}
                </div>

                {!!activeTask.progress?.evidence?.length && (
                  <section className="rounded-xl bg-slate-950/60 p-3 space-y-2" aria-label="Recent tool results">
                    <h3 className="text-xs font-semibold text-slate-300">Recent tool results</h3>
                    {activeTask.progress.evidence.slice(-4).reverse().map((event, i) => (
                      <div key={i} className="text-xs break-words">
                        <div className="flex justify-between gap-2">
                          <span className="font-mono">{event.tool}</span>
                          <span className={event.outcome === 'ok' ? 'text-emerald-300' : event.outcome === 'partial' ? 'text-amber-300' : 'text-rose-300'}>{event.outcome}</span>
                        </div>
                        {event.detail && <div className="text-slate-400">{event.detail}</div>}
                      </div>
                    ))}
                  </section>
                )}
                <div className="space-y-1.5 max-h-52 overflow-y-auto pr-1">
                  {(activeTask.plan || []).map((step, i) => (
                    <div
                      key={step.id || i}
                      className={`flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs border ${
                        step.parentId ? 'ml-4 ' : ''
                      }${
                        step.status === 'done'
                          ? 'border-emerald-500/20 bg-emerald-500/5 text-emerald-200'
                          : step.status === 'failed' ? 'border-rose-500/30 text-rose-300'
                          : step.status === 'partial' ? 'border-amber-500/30 text-amber-300'
                          : step.status === 'in_progress'
                          ? 'border-sky-500/30 bg-sky-500/10 text-sky-200'
                          : 'border-slate-800 bg-slate-950/40 text-slate-400'
                      }`}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="font-mono text-[10px] uppercase w-20 shrink-0">
                          {step.status}
                        </span>
                        <span className="truncate">{step.title}</span>
                      </div>
                      {Number.isFinite(step.targetCount) && (
                        <span className="font-mono text-[10px] shrink-0 text-slate-400">
                          {step.currentCount ?? 0}/{step.targetCount}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="rounded-xl border border-dashed border-slate-800 p-6 text-center text-xs text-slate-400">
                Bot is idle. Send a command via Minecraft chat or the dashboard below.
              </div>
            )}

            <div className="pt-2 border-t border-slate-800">
              <div className="text-xs font-medium text-slate-400 mb-2">Recent Tasks</div>
              <div className="space-y-1.5 max-h-36 overflow-y-auto">
                {(tasks.recentTasks || []).slice(0, 5).map((t) => (
                  <div
                    key={t.id}
                    className="flex items-center justify-between gap-2 text-xs rounded-lg bg-slate-950/60 px-2.5 py-1.5"
                  >
                    <div className="min-w-0"><p className="truncate">{t.instruction}</p>
                      {t.errorMessage && t.status !== 'completed' && <p className="mt-1 break-words text-amber-300">{t.errorMessage}</p>}
                    </div>
                    <span
                      className={`shrink-0 font-mono text-[10px] uppercase ${
                        t.status === 'completed'
                          ? 'text-emerald-400'
                          : t.status === 'failed'
                          ? 'text-rose-400'
                          : 'text-slate-400'
                      }`}
                    >
                      {t.status}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* Inventory Viewer */}
          <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4 flex flex-col space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold flex items-center gap-2">
                <Box className="h-4 w-4 text-amber-400" /> Inventory
              </h2>
              <span className="text-xs text-slate-400">
                {tel.inventoryCount ?? 0} / 36 slots used
              </span>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 max-h-80 overflow-y-auto pr-1">
              {(tel.inventory || []).length > 0 ? (
                tel.inventory.map((item, idx) => (
                  <div
                    key={`${item.name}-${item.slot}-${idx}`}
                    className="rounded-xl border border-slate-800 bg-slate-950/80 p-2.5 flex flex-col justify-between"
                  >
                    <span className="text-xs font-medium text-slate-200 truncate" title={item.name}>
                      {item.name}
                    </span>
                    <div className="flex items-center justify-between mt-1">
                      <span className="text-[10px] text-slate-500">slot {item.slot}</span>
                      <span className="font-mono text-xs font-semibold text-amber-300">
                        x{item.count}
                      </span>
                    </div>
                  </div>
                ))
              ) : (
                <div className="col-span-full rounded-xl border border-dashed border-slate-800 p-8 text-center text-xs text-slate-400">
                  Inventory is empty or bot not spawned.
                </div>
              )}
            </div>
          </div>

          {/* Command & Chat Interface */}
          <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4 flex flex-col space-y-3">
            <h2 className="text-sm font-semibold flex items-center gap-2">
              <MessageSquare className="h-4 w-4 text-sky-400" /> Command & Chat Console
            </h2>

            <div className="flex-1 min-h-[220px] max-h-72 overflow-y-auto space-y-2 rounded-xl border border-slate-800 bg-slate-950/80 p-3">
              {(state?.recentChat || []).length === 0 ? (
                <div className="text-xs text-slate-500 text-center py-8">
                  No chat messages yet. Try: "Collect 16 oak logs and return to base"
                </div>
              ) : (
                state.recentChat.map((m) => (
                  <div key={m.id} className="text-xs">
                    <span className="text-slate-500 font-mono mr-1.5">
                      {new Date(m.timestamp).toLocaleTimeString()}
                    </span>
                    <span
                      className={`font-semibold mr-1.5 ${
                        m.direction === 'outgoing' ? 'text-emerald-400' : 'text-sky-400'
                      }`}
                    >
                      {m.sender}:
                    </span>
                    <span className="text-slate-200">{m.message}</span>
                  </div>
                ))
              )}
            </div>

            <form onSubmit={handleSendChat} className="flex gap-2">
              <input
                type="text"
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                placeholder="Instruct AI_Bot (e.g. Collect 64 oak logs)"
                className="flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs focus:outline-none focus:border-sky-500"
              />
              <button
                type="submit"
                className="inline-flex items-center gap-1.5 rounded-xl bg-sky-600 hover:bg-sky-500 px-3.5 py-2 text-xs font-medium transition"
              >
                <Send className="h-3.5 w-3.5" /> Send
              </button>
            </form>
          </div>
        </div>

        {/* Spatial Memory, Saved Structures & Procedural Skills Explorer */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold flex items-center gap-2">
                <Compass className="h-4 w-4 text-emerald-400" /> Spatial Memory & Structures
              </h2>
              <span className="text-xs text-slate-400">
                {(state?.memory?.typed?.spatial?.structures || []).length} built · {(state?.memory?.chests || []).length} chests
              </span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-48 overflow-y-auto text-xs">
              {(state?.memory?.locations || []).slice(0, 6).map((loc) => (
                <div key={loc.name} className="rounded-xl border border-slate-800 bg-slate-950/70 p-2.5">
                  <div className="flex justify-between font-medium text-slate-200">
                    <span className="truncate">{loc.name}</span>
                    <span className="text-[10px] text-slate-400 uppercase">{loc.category}</span>
                  </div>
                  <div className="font-mono text-[11px] text-sky-300 mt-1">
                    ({Math.round(loc.x)}, {Math.round(loc.y)}, {Math.round(loc.z)})
                  </div>
                </div>
              ))}
              {(state?.memory?.typed?.spatial?.structures || []).slice(0, 4).map((st) => (
                <div key={st.name} className="rounded-xl border border-amber-500/20 bg-amber-500/5 p-2.5">
                  <div className="font-medium text-amber-200 truncate">{st.blueprint_name}</div>
                  <div className="font-mono text-[11px] text-slate-300 mt-1">
                    ({st.origin_x}, {st.origin_y}, {st.origin_z}) · {st.width}x{st.height}x{st.length}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold flex items-center gap-2">
                <Cpu className="h-4 w-4 text-sky-400" /> Learned Procedural Skills
              </h2>
              <span className="text-xs text-slate-400">
                {(state?.memory?.typed?.procedural || []).length} skills · {(state?.memory?.typed?.thoughtProcesses || []).length} cached thoughts
              </span>
            </div>
            {(state?.memory?.typed?.thoughtProcesses || []).length > 0 && (
              <div className="space-y-1 text-xs">
                <div className="text-[11px] font-medium text-emerald-300">Local Brain Thought Cache</div>
                {state.memory.typed.thoughtProcesses.slice(0, 4).map((tp) => (
                  <div key={tp.thoughtKey} className="flex items-center justify-between rounded-lg border border-emerald-500/20 bg-emerald-500/5 px-3 py-1.5">
                    <span className="text-slate-200 truncate">{tp.instruction}</span>
                    <span className="font-mono text-[11px] text-emerald-300 shrink-0">
                      {tp.stepCount} steps · {tp.successCount}✓
                    </span>
                  </div>
                ))}
              </div>
            )}
            <div className="space-y-1.5 max-h-48 overflow-y-auto text-xs">
              {(state?.memory?.typed?.procedural || []).length > 0 ? (
                state.memory.typed.procedural.slice(0, 8).map((skill) => {
                  const total = (skill.successCount || 0) + (skill.failCount || 0);
                  const rate = total > 0 ? Math.round(((skill.successCount || 0) / total) * 100) : 100;
                  return (
                    <div key={skill.name} className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-1.5">
                      <span className="font-mono text-slate-200 truncate">{skill.name} (v{skill.version})</span>
                      <span className={`font-mono text-[11px] shrink-0 ${rate >= 70 ? 'text-emerald-300' : 'text-amber-300'}`}>
                        {skill.successCount}✓/{skill.failCount}✗ ({rate}%)
                      </span>
                    </div>
                  );
                })
              ) : (
                <div className="rounded-xl border border-dashed border-slate-800 p-6 text-center text-slate-400">
                  No verified procedural skills recorded yet.
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Activity Logs */}
        <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold flex items-center gap-2">
              <Terminal className="h-4 w-4 text-slate-300" /> Activity Logs
            </h2>
            <div className="flex items-center gap-1.5 text-xs">
              {['all', 'info', 'warn', 'error'].map((lvl) => (
                <button
                  key={lvl}
                  onClick={() => setLogFilter(lvl)}
                  className={`rounded-md px-2.5 py-1 capitalize ${
                    logFilter === lvl
                      ? 'bg-slate-700 text-white'
                      : 'bg-slate-950 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {lvl}
                </button>
              ))}
            </div>
          </div>

          <div className="max-h-56 overflow-y-auto rounded-xl border border-slate-800 bg-slate-950 p-3 font-mono text-xs space-y-1">
            {filteredLogs.length === 0 ? (
              <div className="text-slate-500">No log entries recorded yet.</div>
            ) : (
              filteredLogs.map((log) => (
                <div key={log.id} className="flex items-start gap-2">
                  <span className="text-slate-500 shrink-0">
                    {String(log.timestamp || '').slice(11, 19)}
                  </span>
                  <span
                    className={`uppercase w-12 shrink-0 ${
                      String(log.level).includes('error')
                        ? 'text-rose-400'
                        : String(log.level).includes('warn')
                        ? 'text-amber-400'
                        : 'text-emerald-400'
                    }`}
                  >
                    {String(log.level).replace(/\u001b\[[0-9;]*m/g, '')}
                  </span>
                  <span className="text-sky-400 shrink-0">[{log.module || 'app'}]</span>
                  <span className="text-slate-200 break-all">{log.message}</span>
                </div>
              ))
            )}
            <div ref={logsEndRef} />
          </div>
        </div>
      </div>
    </div>
  );
}
