import { join } from 'node:path';
import { parseUsage } from '../adapters/antigravity.ts';
import { adapterFor, nativeAdapters, scanCustomSessions } from '../adapters/registry.ts';
import { findBinary, roots } from '../config.ts';
import type { Roots } from '../config.ts';
import { configuredFriends, friends } from '../friends.ts';
import { recordedHandoffWorkspace } from '../handoffs.ts';
import { ModelCatalog } from '../models.ts';
import { pricedWindows, ratesFor, sessionPricing } from '../pricing.ts';
import { heuristicTitle, TitleBook } from '../titles.ts';
import { isBuiltinAgent, sessionKey } from '../types.ts';
import type { Agent, Friend, Quota, Run, Session } from '../types.ts';
import { stamp, SessionCache } from '../utils/jsonl.ts';
import { isPidAlive } from '../utils/process.ts';
import { correlate, taskLogStamp } from './correlator.ts';
import { isUtilityWorkspace, quickCommand, readRuns } from './dispatcher.ts';
import { recordedSessions } from './recorded.ts';
import { cacheHit, efficiency, headroom } from './usage.ts';

const liveFor = 120_000;
const runCache = new SessionCache<Run[]>();

export class Store {
  readonly cwd: string;
  readonly dirs: Roots;
  readonly titles: TitleBook;
  private quotas = new Map<Agent, Quota[]>();
  private quotaCheck = 0;
  private refreshing?: Promise<void>;
  private sessions: Session[] = [];
  private runs: Run[] = [];
  private edges: ReturnType<typeof correlate> = [];
  private correlationStamp?: string;
  private sources: Session[] = [];
  private indexed = new Map<string, Session>();
  private readAt = 0;
  private binaries = new Map<Agent, string | undefined>();
  private binaryCheck = 0;
  private configuration = '';
  private configured: Record<Agent, Friend> = {};
  private config: Record<Agent, Friend> = {};
  private catalog = new ModelCatalog();

  constructor(cwd = process.cwd(), dirs = roots()) {
    this.cwd = cwd;
    this.dirs = dirs;
    this.titles = new TitleBook(dirs.central);
  }

  refreshQuotas() {
    if (this.refreshing) return this.refreshing;
    if (Date.now() - this.quotaCheck < 60_000) return Promise.resolve();
    this.quotaCheck = Date.now();
    this.refresh();
    const configuration = this.configuration;
    this.refreshing = Promise.all(Object.entries(this.config).filter(([agent, friend]) => agent !== 'codex' && friend.enabled).map(async ([agent, friend]) => {
      const hook = friend.quotaCommand;
      const binary = hook?.length ? findBinary(hook[0]) : agent === 'antigravity' ? this.binaries.get(agent) : undefined;
      const output = binary ? await quickCommand(binary, hook?.length ? hook.slice(1) : ['usage'], this.cwd) : '';
      const quotas = parseUsage(output);
      if (configuration !== this.configuration) return;
      if (quotas.length) this.quotas.set(agent, quotas);
      else this.quotas.delete(agent);
    })).then(() => {}).finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  refreshModels() {
    this.refresh();
    return this.catalog.refreshAgy(this.config.antigravity.enabled ? this.binaries.get('antigravity') : undefined, this.cwd);
  }

  models() {
    this.refresh();
    void this.refreshModels();
    const pools = Object.entries(this.config).map(([agent, friend]) => [agent, this.catalog.pool(agent, this.dirs,
      this.sessions.filter(session => session.agent === agent), friend)] as const);
    return Object.fromEntries(pools) as Record<Agent, ReturnType<ModelCatalog['pool']>>;
  }

  refresh(force = false) {
    const now = Date.now();
    if (!force && now - this.readAt < 1000) return;
    this.configured = configuredFriends(this.dirs.central);
    this.config = friends(this.dirs.central, this.cwd, this.configured);
    const configuration = JSON.stringify(this.config);
    if (configuration !== this.configuration) {
      this.configuration = configuration;
      this.binaryCheck = this.quotaCheck = 0;
      this.quotas.clear();
    }
    if (force || now - this.binaryCheck >= 60_000) {
      this.binaries = new Map(Object.entries(this.config).map(([agent, friend]) => [agent, findBinary(adapterFor(agent, friend).command)]));
      this.binaryCheck = now;
    }
    const native = nativeAdapters.flatMap(({ agent, scan }) => scan(this.dirs[agent]));
    for (const [agent, friend] of Object.entries(this.config)) {
      if (friend.cli?.sessionsDir) native.push(...scanCustomSessions(agent, friend.cli.sessionsDir));
    }
    const runsFile = join(this.dirs.central, 'runs.jsonl');
    const runsStamp = stamp(runsFile);
    this.runs = (runCache.get([runsFile], () => readRuns(this.dirs.central)) ?? []).map(run => {
      if (run.phase !== 'running') return run;
      if (!isPidAlive(run.pid)) return { ...run, phase: 'stopped' };
      return { ...run, updatedAt: Math.max(run.updatedAt, stamp(join(this.dirs.central, 'run-logs', run.id + '.log'))?.mtimeMs ?? 0) };
    });
    const runState = this.runs.map(run => [run.id, run.phase, run.updatedAt]);
    const custom = Object.entries(this.config).flatMap(([agent, friend]) => friend.cli ? [[agent, friend.cli.command] as [Agent, string]] : []);
    const signature = JSON.stringify([runsStamp?.mtimeMs, runsStamp?.size, runState, custom, taskLogStamp(native, this.dirs.antigravity)]);
    this.readAt = Date.now();
    if (signature === this.correlationStamp && native.length === this.sources.length
      && native.every((session, i) => session === this.sources[i])) return;
    const sessions = recordedSessions(this.dirs.central, native, this.runs).filter(session => !isUtilityWorkspace(session.cwd));
    this.edges = correlate(sessions, this.runs, this.dirs.antigravity, custom);
    this.correlationStamp = signature;
    this.sources = native;
    this.indexed = new Map(sessions.map(session => [sessionKey(session), session]));
    const workspaces = new Map<string, Set<string>>();
    // Correlation orders edges by launch time, so the latest workspace is inserted first.
    for (const edge of this.edges.toReversed()) {
      const child = this.indexed.get(edge.child);
      if (!child?.cwd) continue;
      const dirs = workspaces.get(edge.parent) ?? new Set<string>();
      dirs.add(child.cwd);
      workspaces.set(edge.parent, dirs);
    }
    this.sessions = sessions.map(session => {
      const dirs = workspaces.get(sessionKey(session));
      const cwd = session.cwd || (dirs && (dirs.size === 1 || session.agent === 'antigravity') ? dirs.values().next().value! : '');
      const normalized = { ...session, cwd, title: heuristicTitle(session) };
      this.indexed.set(sessionKey(session), normalized);
      return normalized;
    });
    const projects = new Set([this.cwd, ...this.sessions.map(session => session.cwd).filter(Boolean)]);
    for (const session of this.sessions) session.handoffCwd = recordedHandoffWorkspace(session, projects);
  }

  projects() {
    this.refresh();
    return [...new Set([this.cwd, ...this.sessions.map(session => session.cwd).filter(Boolean)])];
  }

  private live(session: Session, now: number) {
    return (session.active && now - session.updatedAt < liveFor)
      || this.runs.some(run => run.agent === session.agent && run.childSessionId === session.id && run.phase === 'running');
  }

  status(now = Date.now(), discoverModels = true) {
    this.refresh();
    if (discoverModels) void this.refreshModels();
    const byFriend = Object.entries(this.config).map(([agent, friend]) => {
      const sessions = this.sessions.filter(session => session.agent === agent);
      const run = this.runs.find(run => run.agent === agent && run.phase === 'running');
      const activeSession = sessions.find(session => this.live(session, now));
      const current = activeSession ?? sessions[0];
      const latest = sessions.filter(session => session.quotas?.length)
        .reduce<Session | undefined>((best, session) => !best || (session.quotaAt ?? 0) > (best.quotaAt ?? 0) ? session : best, undefined);
      const quotas = (latest?.quotas ?? this.quotas.get(agent) ?? []).filter(quota => !quota.resetsAt || quota.resetsAt > now);
      const windows = pricedWindows(sessions, now, friend.pricing, this.configured[agent].defaultModel);
      const { displayName, role, color, defaultModel, enabled, isOrchestrator } = this.configured[agent];
      const binaryPath = this.binaries.get(agent);
      const active = !!(run || activeSession);
      return {
        agent, installed: !!binaryPath, binaryPath, enabled: friend.enabled, isOrchestrator: friend.isOrchestrator,
        builtin: isBuiltinAgent(agent), ...adapterFor(agent, friend), sessionCount: sessions.length,
        supportsSafe: !friend.cli || !!friend.cli.safeArgs?.length,
        setup: { displayName, role, color, defaultModel, enabled, isOrchestrator },
        displayName: friend.displayName, role: friend.role, color: friend.color, defaultModel: friend.defaultModel,
        model: run?.model || current?.model || friend.defaultModel, active,
        models: discoverModels ? this.catalog.pool(agent, this.dirs, sessions, friend) : [],
        startedAt: active ? run?.startedAt ?? current?.turns.at(-1)?.at ?? current?.startedAt : undefined,
        quotas, windows, cacheHit: Object.fromEntries(Object.entries(windows).map(([label, tokens]) => [label, cacheHit(tokens)])),
      };
    });
    return { friends: byFriend, activeRuns: this.runs.filter(run => run.phase === 'running'), recommendedNext: headroom(byFriend, now) };
  }

  snapshot() {
    const now = Date.now();
    const status = this.status(now);
    const titles = this.titles.all();
    return {
      ...status, projects: this.projects(), delegates: this.edges,
      runs: this.runs.slice(0, 30),
      sessions: this.sessions.map(session => {
        const key = sessionKey(session), title = titles[key];
        const { costUsd, cacheSavedUsd, freshTokens } = this.pricing(session);
        const run = this.runs.find(run => run.agent === session.agent && run.childSessionId === session.id);
        return { key, agent: session.agent, id: session.id, cwd: session.cwd, handoffCwd: session.handoffCwd, model: session.model,
          title: title?.title ?? session.title, titleSource: title?.source,
          continuedFrom: session.continuedFrom, nativeSessionId: session.nativeSessionId,
          updatedAt: session.updatedAt, active: this.live(session, now), turnCount: session.turns.length,
          role: run?.role ?? this.config[session.agent]?.role, costUsd, cacheSavedUsd, freshTokens };
      }),
    };
  }

  detail(agent: string, id: string) {
    this.refresh();
    const key = agent + ':' + id;
    const session = this.indexed.get(key);
    const title = this.titles.all()[key];
    if (session) return {
      ...session, ...this.pricing(session), title: title?.title ?? session.title, titleSource: title?.source,
      active: this.live(session, Date.now()),
      delegates: this.edges.filter(edge => edge.parent === key || edge.child === key),
      efficiency: efficiency(session, this.edges.some(edge => edge.child === key)),
      windows: pricedWindows([session], Date.now(), this.configured[agent]?.pricing, this.configured[agent]?.defaultModel),
    };
  }

  private priced = new WeakMap<Session, { signature: string; data: ReturnType<typeof sessionPricing> }>();

  private pricing(session: Session) {
    const friend = this.configured[session.agent];
    const cached = this.priced.get(session);
    if (cached?.signature === this.configuration) return cached.data;
    const data = sessionPricing(session, friend?.pricing, friend?.defaultModel);
    this.priced.set(session, { signature: this.configuration, data });
    return data;
  }

  session(key: string) {
    this.refresh();
    return this.indexed.get(key);
  }

  utilityModels() {
    this.refresh();
    return Object.entries(this.configured).flatMap(([agent, friend]) => {
      if (!friend.enabled || !this.binaries.get(agent) || (friend.cli && (!friend.cli.safeArgs?.length || !friend.cli.modelFlag))) return [];
      const sessions = this.sessions.filter(session => session.agent === agent);
      return this.catalog.pool(agent, this.dirs, sessions, friend).filter(model => model.priceTier === 1)
        .map(item => ({ agent, model: item.id, label: friend.displayName + ' / ' + item.label, rates: ratesFor(item.id, friend.pricing) }));
    }).sort((a, b) => a.rates.outputPerM - b.rates.outputPerM || a.rates.inputPerM - b.rates.inputPerM)
      .map(({ rates, ...choice }) => choice);
  }

  utilityFriend(agent: Agent) {
    this.refresh();
    return this.configured[agent];
  }

  projectOrchestrator(cwd: string) {
    this.refresh();
    const selected = Object.entries(friends(this.dirs.central, cwd, this.configured))
      .find(([agent, friend]) => friend.enabled && friend.isOrchestrator && this.binaries.get(agent));
    return selected ? { agent: selected[0], model: selected[1].defaultModel } : undefined;
  }

  projectSessions(cwd: string, limit = 8) {
    this.refresh();
    const roots = this.sessions.filter(session => session.cwd === cwd).slice(0, limit);
    const selected = new Set(roots.map(sessionKey));
    for (const edge of this.edges) if (!edge.live && selected.has(edge.parent)) selected.add(edge.child);
    const titles = this.titles.all();
    return this.sessions.filter(session => selected.has(sessionKey(session))).slice(0, limit).map(session => {
      const key = sessionKey(session);
      return { ...session, title: titles[key]?.title ?? session.title, parent: this.edges.find(edge => edge.child === key)?.parent };
    });
  }
}
