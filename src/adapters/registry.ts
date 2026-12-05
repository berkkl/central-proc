import { join, relative } from 'node:path';
import { commands } from '../config.ts';
import { builtinAgents, isBuiltinAgent } from '../types.ts';
import type { Agent, CustomCliConfig, Friend, RunOptions, Session } from '../types.ts';
import { entries, readJsonl, SessionCache } from '../utils/jsonl.ts';
import { addTurn, content, sample, string, time } from '../utils/text.ts';
import { antigravity } from './antigravity.ts';
import { claude } from './claude.ts';
import { codex } from './codex.ts';
import { grok } from './grok.ts';

const native = { antigravity, codex, claude, grok };
export const nativeAdapters = builtinAgents.map(agent => ({ agent, scan: native[agent] }));

export function adapterFor(agent: Agent, friend: Friend) {
  if (isBuiltinAgent(agent)) return { command: commands[agent], supportsResume: agent !== 'grok' };
  if (friend.cli) return { command: friend.cli.command, supportsResume: !!friend.cli.resumeFlag };
  throw new Error('No CLI is configured for ' + agent + '.');
}

export function customInvocation(cli: CustomCliConfig, options: RunOptions, extras: string[]) {
  const { cwd, model, permission = 'safe', resume, prompt } = options;
  const mode = cli.promptMode ?? 'stdin';
  const permissionArgs = { safe: cli.safeArgs, auto: cli.autoArgs, yolo: cli.yoloArgs }[permission];
  const args = [
    ...(cli.args ?? []), ...(permissionArgs ?? []), ...extras,
    ...(cwd && cli.cwdFlag ? [cli.cwdFlag, cwd] : []),
    ...(model && cli.modelFlag ? [cli.modelFlag, model] : []),
    ...(resume && cli.resumeFlag ? [cli.resumeFlag, resume] : []),
  ];
  if (mode === 'flag') args.push(cli.promptFlag!, prompt.startsWith('-') ? ' ' + prompt : prompt);
  if (mode === 'arg') {
    if (prompt.startsWith('-')) args.push('--');
    args.push(prompt);
  }
  return { args, stdin: mode === 'stdin' ? prompt : undefined };
}

const scans = new SessionCache<Session>();
function scanFile(agent: Agent, file: string, root: string, mtime: number) {
  const rows = readJsonl(file, root);
  if (!rows?.length) return;
  const header = rows.find(row => row.type === 'session' || row.type === 'session_meta') ?? rows[0];
  const meta = header.payload ?? header;
  const id = string(meta.sessionId ?? meta.session_id ?? (header.type === 'session' || header.type === 'session_meta' ? meta.id : ''))
    || relative(root, file).slice(0, -'.jsonl'.length).replace(/\\/g, '/');
  const startedAt = time(meta.timestamp ?? meta.startedAt, mtime);
  const session: Session = { agent, id, cwd: string(meta.cwd) || string(rows.find(row => typeof row.cwd === 'string')?.cwd),
    title: string(meta.title) || undefined, startedAt, updatedAt: Math.max(mtime, startedAt), active: false, turns: [] };
  session.nativeSessionId = string(meta.sessionId ?? meta.session_id
    ?? (header.type === 'session' || header.type === 'session_meta' ? meta.id : '')) || undefined;
  for (const row of rows) {
    const message = row.message ?? row;
    const at = time(row.timestamp ?? row.at ?? message.timestamp, startedAt);
    const model = string(message.model ?? row.model);
    if (model) session.model = model;
    const prompt = content(row.prompt ?? (message.role === 'user' ? message.content : undefined));
    const response = content(row.response ?? (message.role === 'assistant' ? message.content : undefined));
    const usage = message.usage ?? row.usage;
    if (!prompt && !response && !usage) continue;
    const turn = prompt || !session.turns.length ? addTurn(session, at, prompt) : session.turns.at(-1)!;
    if (response) turn.response += (turn.response ? '\n' : '') + response;
    if (model) turn.model = model;
    if (usage && typeof usage === 'object') turn.samples.push(sample(usage, at));
    turn.endedAt = at;
    session.updatedAt = Math.max(session.updatedAt, at);
  }
  return session.turns.length ? session : undefined;
}

export function scanCustomSessions(agent: Agent, root: string): Session[] {
  const pending = [root];
  const sessions: Session[] = [];
  for (let dir = pending.pop(); dir; dir = pending.pop()) {
    for (const entry of entries(dir)) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) pending.push(file);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        const session = scans.get([file], mtime => scanFile(agent, file, root, mtime), agent + ':' + root);
        if (session) sessions.push(session);
      }
    }
  }
  return sessions;
}
