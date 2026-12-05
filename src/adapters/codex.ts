import { join } from 'node:path';
import type { Quota, Sample, Session, Tool, Turn } from '../types.ts';
import { entries, readJsonl, SessionCache } from '../utils/jsonl.ts';
import type { Row } from '../utils/jsonl.ts';
import { addTurn, content, describe, sample, string, time, tokenFields } from '../utils/text.ts';

const cache = new SessionCache<Session>();

export function rateLimits(row: Row): Quota[] {
  return ['primary', 'secondary'].flatMap(key => {
    const limit = row[key];
    if (!limit || typeof limit.used_percent !== 'number' || !Number.isFinite(limit.used_percent)) return [];
    const windowMinutes = typeof limit.window_minutes === 'number' ? limit.window_minutes : undefined;
    const label = windowMinutes === 300 ? '5h' : windowMinutes === 10080 ? '7d' : windowMinutes ? windowMinutes + 'm' : key;
    return [{ label, remaining: Math.min(100, Math.max(0, 100 - limit.used_percent)),
      windowMinutes, resetsAt: time(limit.resets_at) || undefined, plan: string(row.plan_type) || undefined }];
  });
}

function parse(rows: Row[], mtime: number, fallbackId: string): Session {
  const header = rows.find(row => row.type === 'session_meta');
  const meta = header?.payload ?? {};
  const startedAt = time(meta.timestamp ?? header?.timestamp ?? rows[0].timestamp, mtime);
  const session: Session = { agent: 'codex', id: string(meta.id ?? meta.session_id) || fallbackId, cwd: string(meta.cwd),
    startedAt, updatedAt: mtime, model: string(meta.model) || undefined, active: false, turns: [] };
  const turns = new Map<string, Turn>();
  const tools = new Map<string, Tool>();
  const recorded = new Map<Turn, Sample[]>();
  const responses = new Set<string>();
  let cumulative: Sample | undefined;
  let current: Turn | undefined;

  for (const row of rows) {
    const p = row.payload ?? row;
    const at = time(row.timestamp ?? p.timestamp, startedAt);
    const id = string(p.turn_id ?? p.turn_attribution?.turn_id ?? p.internal_chat_message_metadata_passthrough?.turn_id);
    const turnFor = () => {
      const known = id && turns.get(id);
      if (known) return known;
      let turn = current;
      if (!turn || (id && turns.get(turn.id) === turn && turn.id !== id)) turn = current = addTurn(session, at, '', id || undefined);
      if (id) {
        turn.id = id;
        turns.set(id, turn);
      }
      return turn;
    };
    if (row.type === 'turn_context') {
      session.cwd ||= string(p.cwd);
      session.model = string(p.model ?? p.collaboration_mode?.settings?.model) || session.model;
      turnFor().model = session.model;
    } else if (row.type === 'token_usage_record' && (p.usage ?? p.token_usage ?? p.last_token_usage)) {
      const response = string(p.response_id);
      if (response && responses.has(response)) continue;
      if (response) responses.add(response);
      const turn = turnFor();
      const samples = recorded.get(turn) ?? [];
      samples.push(sample(p.usage ?? p.token_usage ?? p.last_token_usage, at, true));
      recorded.set(turn, samples);
    } else if (row.type === 'event_msg' && p.type === 'token_count') {
      const quotas = p.rate_limits && rateLimits(p.rate_limits);
      if (quotas?.length && at >= (session.quotaAt ?? 0)) {
        session.quotas = quotas;
        session.quotaAt = at;
      }
      if (p.info?.total_token_usage) {
        const total = sample(p.info.total_token_usage, at, true);
        const delta = { ...total };
        if (cumulative) for (const key of tokenFields) delta[key] = Math.max(0, total[key] - cumulative[key]);
        cumulative = total;
        if (tokenFields.some(key => delta[key])) turnFor().samples.push(delta);
      } else if (p.info?.last_token_usage) turnFor().samples.push(sample(p.info.last_token_usage, at, true));
    } else if (row.type === 'event_msg' && p.type === 'task_started') {
      current = id ? turns.get(id) ?? addTurn(session, at, '', id) : addTurn(session, at);
      if (id) turns.set(id, current);
      session.active = true;
    } else if (row.type === 'event_msg' && ['task_complete', 'turn_aborted'].includes(p.type)) {
      const turn = turnFor();
      turn.endedAt = at;
      turn.response ||= string(p.last_agent_message);
      if (turn === current) session.active = false;
    } else if (row.type === 'response_item' || row.type === 'event_msg') {
      const item = p.type === 'item_completed' ? p.item ?? {} : p;
      const type = item.type;
      const role = type === 'message' ? item.role : type === 'user_message' ? 'user'
        : ['agent_message', 'assistant_message'].includes(type) ? 'assistant' : '';
      if (role === 'user' || role === 'assistant') {
        const body = content(item.content ?? item.message ?? item.text);
        if (!body || /^\s*(?:<environment_context>|<user_instructions>|# AGENTS\.md instructions)/i.test(body)) continue;
        let turn = turnFor();
        if (role === 'user') {
          if (!id && turn.prompt && turn.prompt.trim() !== body.trim()) turn = current = addTurn(session, at);
          turn.prompt ||= body;
        } else if (!turn.response.split('\n\n').includes(body) && turn.response !== body) {
          turn.response = [turn.response, body].filter(Boolean).join('\n\n');
        }
      } else if (['reasoning', 'agent_reasoning'].includes(type)) {
        const turn = turnFor();
        const thought = content(item.summary ?? item.content ?? item.text);
        if (thought && !turn.thinking.includes(thought)) turn.thinking = [turn.thinking, thought].filter(Boolean).join('\n\n');
      } else if (['function_call', 'custom_tool_call', 'command_execution', 'mcp_tool_call', 'file_change', 'web_search'].includes(type)) {
        const turn = turnFor();
        const callId = string(item.call_id ?? item.id) || String(turn.tools.length);
        const input = describe(item.arguments ?? item.input ?? item.command ?? item.query ?? item.changes);
        const existing = tools.get(callId);
        const tool = existing ?? { id: callId, at, name: string(item.name ?? item.tool) || type, input };
        const output = item.aggregated_output ?? item.output ?? item.result ?? item.stdout;
        if (output != null) tool.output = content(output) || describe(output);
        if (item.status === 'failed' || item.exit_code > 0) tool.error = true;
        if (!existing) {
          turn.tools.push(tool);
          tools.set(callId, tool);
        }
      } else if (['function_call_output', 'custom_tool_call_output'].includes(type)) {
        const tool = tools.get(string(item.call_id ?? item.id));
        if (tool) {
          tool.output = content(item.output) || describe(item.output);
          tool.error = item.status === 'failed' || item.output?.is_error === true;
        }
      }
    }
  }
  for (const [turn, samples] of recorded) turn.samples = samples;
  return session;
}

export function codex(root: string): Session[] {
  const paths = (dir: string, pattern: RegExp, directory: boolean) => entries(dir)
    .filter(entry => pattern.test(entry.name) && (directory ? entry.isDirectory() : entry.isFile()))
    .map(entry => join(dir, entry.name));
  const days = paths(join(root, 'sessions'), /^\d{4}$/, true)
    .flatMap(year => paths(year, /^\d{2}$/, true)).flatMap(month => paths(month, /^\d{2}$/, true));
  return days.flatMap(day => paths(day, /^rollout-.+\.jsonl$/, false)).flatMap(file => {
    const session = cache.get([file], mtime => {
      const rows = readJsonl(file, root, 1024 * 1024);
      if (rows?.length) return parse(rows, mtime, file.match(/[\\/]rollout-(.+)\.jsonl$/)![1]);
    });
    return session ? [session] : [];
  });
}
