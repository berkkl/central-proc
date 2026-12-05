import { join } from 'node:path';
import { antigravity, parseUsage } from '../adapters/antigravity.ts';
import { claude } from '../adapters/claude.ts';
import { codex } from '../adapters/codex.ts';
import { grok } from '../adapters/grok.ts';
import { commands, findBinary, roots } from '../config.ts';
import type { Roots } from '../config.ts';
import { friends } from '../friends.ts';
import { ModelCatalog } from '../models.ts';
import { agents, sessionKey } from '../types.ts';
import type { Agent, Quota, Run, Session } from '../types.ts';
import { stamp, SessionCache } from '../utils/jsonl.ts';
import { isPidAlive } from '../utils/process.ts';
import { titleOf } from '../utils/text.ts';
import { correlate } from './correlator.ts';
import { quickCommand, readRuns } from './dispatcher.ts';
import { cacheHit, efficiency, headroom, rolling, turnSamples } from './usage.ts';

const adapters = { antigravity, codex, claude, grok };
const liveFor = 120_000;
const runCache = new SessionCache<Run[]>();

export class Store {
  readonly cwd: string;
  readonly dirs: Roots;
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
  private catalog = new ModelCatalog();

  constructor(cwd = process.cwd(), dirs = roots()) {
    this.cwd = cwd;
    this.dirs = dirs;
    for (const agent of agents) this.binaries.set(agent, findBinary(commands[agent]));
  }

  refreshQuotas() {
    if (this.refreshing) return this.refreshing;
    if (Date.now() - this.quotaCheck < 60_000) return Promise.resolve();
    this.quotaCheck = Date.now();
    const config = friends(this.dirs.central, this.cwd);
    this.refreshing = Promise.all(agents.filter(agent => agent !== 'codex' && config[agent].enabled).map(async agent => {
      const hook = config[agent].quotaCommand;
      const binary = hook?.length ? findBinary(hook[0]) : agent === 'antigravity' ? this.binaries.get(agent) : undefined;
      const output = binary ? await quickCommand(binary, hook?.length ? hook.slice(1) : ['usage'], this.cwd) : '';
      const quotas = parseUsage(output);
      if (quotas.length) this.quotas.set(agent, quotas);
      else this.quotas.delete(agent);
    })).then(() => {}).finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  refreshModels(enabled = friends(this.dirs.central, this.cwd).antigravity.enabled) {
    return this.catalog.refreshAgy(enabled ? this.binaries.get('antigravity') : undefined, this.cwd);
  }

  models() {
    this.refresh();
    const config = friends(this.dirs.central, this.cwd);
    void this.refreshModels(config.antigravity.enabled);
    const pools = agents.map(agent => [agent, this.catalog.pool(agent, this.dirs,
      this.sessions.filter(session => session.agent === agent), config[agent].defaultModel)] as const);
    return Object.fromEntries(pools) as Record<Agent, ReturnType<ModelCatalog['pool']>>;
  }

  refresh(force = false) {
    const now = Date.now();
    if (!force && now - this.readAt < 1000) return;
    const sessions = agents.flatMap(agent => adapters[agent](this.dirs[agent])).sort((a, b) => b.updatedAt - a.updatedAt);
    const runsFile = join(this.dirs.central, 'runs.jsonl');
    const runsStamp = stamp(runsFile);
    this.runs = (runCache.get([runsFile], () => readRuns(this.dirs.central)) ?? []).map(run => {
      if (run.phase !== 'running') return run;
      if (!isPidAlive(run.pid)) return { ...run, phase: 'stopped' };
      return { ...run, updatedAt: Math.max(run.updatedAt, stamp(join(this.dirs.central, 'run-logs', run.id + '.log'))?.mtimeMs ?? 0) };
    });
    const signature = JSON.stringify([runsStamp?.mtimeMs, runsStamp?.size, sessions.map(session => [sessionKey(session), session.updatedAt])]);
    this.readAt = Date.now();
    if (signature === this.correlationStamp && sessions.every((session, i) => session === this.sources[i])) return;
    this.edges = correlate(sessions, this.runs, this.dirs.antigravity);
    this.correlationStamp = signature;
    this.sources = sessions;
    this.indexed = new Map(sessions.map(session => [sessionKey(session), session]));
    const workspaces = new Map<string, Set<string>>();
    for (const edge of this.edges) {
      const child = this.indexed.get(edge.child);
      if (!child?.cwd) continue;
      const dirs = workspaces.get(edge.parent) ?? new Set<string>();
      dirs.add(child.cwd);
      workspaces.set(edge.parent, dirs);
    }
    this.sessions = sessions.map(session => {
      const dirs = workspaces.get(sessionKey(session));
      const cwd = session.cwd || (dirs?.size === 1 ? dirs.values().next().value! : '');
      const normalized = { ...session, cwd, title: titleOf(session) };
      this.indexed.set(sessionKey(session), normalized);
      return normalized;
    });
  }

  projects() {
    this.refresh();
    return [...new Set([this.cwd, ...this.sessions.map(session => session.cwd).filter(Boolean)])];
  }

  private live(session: Session, now: number) {
    return (session.active && now - session.updatedAt < liveFor)
      || this.runs.some(run => run.agent === session.agent && run.childSessionId === session.id && run.phase === 'running');
  }

  status(now = Date.now()) {
    this.refresh();
    const config = friends(this.dirs.central, this.cwd);
    void this.refreshModels(config.antigravity.enabled);
    const byFriend = agents.map(agent => {
      const sessions = this.sessions.filter(session => session.agent === agent);
      const run = this.runs.find(run => run.agent === agent && run.phase === 'running');
      const activeSession = sessions.find(session => this.live(session, now));
      const current = activeSession ?? sessions[0];
      const latest = sessions.filter(session => session.quotas?.length)
        .reduce<Session | undefined>((best, session) => !best || (session.quotaAt ?? 0) > (best.quotaAt ?? 0) ? session : best, undefined);
      const quotas = (latest?.quotas ?? this.quotas.get(agent) ?? []).filter(quota => !quota.resetsAt || quota.resetsAt > now);
      const windows = rolling(sessions.flatMap(session => turnSamples(session.turns)), now);
      const friend = config[agent];
      const active = !!(run || activeSession);
      return {
        agent, installed: !!this.binaries.get(agent), enabled: friend.enabled, isOrchestrator: friend.isOrchestrator,
        displayName: friend.displayName, role: friend.role, color: friend.color, defaultModel: friend.defaultModel,
        model: run?.model || current?.model || friend.defaultModel, active,
        models: this.catalog.pool(agent, this.dirs, sessions, friend.defaultModel),
        startedAt: active ? run?.startedAt ?? current?.turns.at(-1)?.at ?? current?.startedAt : undefined,
        quotas, windows, cacheHit: Object.fromEntries(Object.entries(windows).map(([label, tokens]) => [label, cacheHit(tokens)])),
      };
    });
    return { friends: byFriend, activeRuns: this.runs.filter(run => run.phase === 'running'), recommendedNext: headroom(byFriend, now) };
  }

  snapshot() {
    const now = Date.now();
    const status = this.status(now);
    return {
      ...status, projects: this.projects(), delegates: this.edges,
      runs: this.runs.slice(0, 30),
      sessions: this.sessions.map(session => ({
        key: sessionKey(session), agent: session.agent, id: session.id, cwd: session.cwd, model: session.model,
        title: session.title,
        updatedAt: session.updatedAt, active: this.live(session, now), turnCount: session.turns.length,
      })),
    };
  }

  detail(agent: string, id: string) {
    this.refresh();
    const key = agent + ':' + id;
    const session = this.indexed.get(key);
    if (session) return {
      ...session, active: this.live(session, Date.now()),
      delegates: this.edges.filter(edge => edge.parent === key || edge.child === key),
      efficiency: efficiency(session, this.edges.some(edge => edge.child === key)),
      windows: rolling(turnSamples(session.turns), Date.now()),
    };
  }
}
