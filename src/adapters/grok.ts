import { join } from 'node:path';
import type { Session, Tool } from '../types.ts';
import { entries, readJson, readJsonl, SessionCache } from '../utils/jsonl.ts';
import { addTurn, content, describe, number, sample, string, time } from '../utils/text.ts';

const cache = new SessionCache<Session>();

export function grok(root: string): Session[] {
  const base = join(root, 'sessions');
  return entries(base).filter(entry => entry.isDirectory()).flatMap(project => {
    const dir = join(base, project.name);
    return entries(dir).filter(entry => entry.isDirectory()).flatMap(entry => {
      const sessionDir = join(dir, entry.name);
      const files = ['summary.json', 'chat_history.jsonl', 'events.jsonl', 'usage.json'].map(file => join(sessionDir, file));
      const session = cache.get(files, mtime => {
        const meta = readJson(files[0], root) ?? {};
        const history = readJsonl(files[1], root) ?? [];
        const events = readJsonl(files[2], root) ?? [];
        if (!history.length && !events.length && !Object.keys(meta).length) return;
        const startedAt = time(meta.created_at ?? meta.started_at ?? events[0]?.ts, mtime);
        const session: Session = { agent: 'grok', id: string(meta.info?.id ?? meta.id ?? meta.session_id) || entry.name,
          cwd: string(meta.info?.cwd ?? meta.cwd ?? meta.working_directory ?? meta.git_root_dir),
          title: string(meta.generated_title ?? meta.title), startedAt, updatedAt: Math.max(mtime, time(meta.updated_at)),
          model: string(meta.current_model_id ?? meta.model) || undefined, active: false, turns: [] };
        const starts = events.filter(event => event.type === 'turn_started');
        const tools = new Map<string, Tool>();
        for (const row of history) {
          const msg = row.message ?? row;
          const role = msg.role ?? msg.type;
          if (row.synthetic_reason || !['user', 'assistant', 'reasoning', 'tool_result', 'tool'].includes(role)) continue;
          const start = starts[Math.max(0, session.turns.length - (role === 'user' ? 0 : 1))];
          const at = time(row.timestamp ?? row.ts ?? start?.ts, startedAt);
          if (role === 'user') {
            const turn = addTurn(session, at, content(msg.content ?? msg.text), string(row.id) || undefined);
            turn.model = string(start?.model_id) || session.model;
            continue;
          }
          const turn = session.turns.at(-1) ?? addTurn(session, at);
          if (role === 'assistant') {
            session.model = turn.model = string(msg.model_id ?? msg.model) || turn.model;
            turn.response = [turn.response, content(msg.content ?? msg.text)].filter(Boolean).join('\n\n');
            if (msg.usage) turn.samples.push(sample(msg.usage, at, true));
            for (const call of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
              if (!call) continue;
              const id = string(call.id) || String(turn.tools.length);
              const tool = { id, at, name: string(call.name ?? call.function?.name) || 'Tool',
                input: describe(call.arguments ?? call.function?.arguments ?? call.input) };
              tools.set(id, tool);
              turn.tools.push(tool);
            }
          } else if (role === 'reasoning') {
            turn.thinking = [turn.thinking, content(msg.summary ?? msg.content)].filter(Boolean).join('\n\n');
          } else {
            const tool = tools.get(string(msg.tool_call_id ?? msg.call_id));
            if (tool) tool.output = content(msg.content) || describe(msg.content);
          }
        }
        let index = -1;
        for (const row of events) {
          const event = row.payload ?? row;
          const at = time(row.ts ?? row.timestamp, startedAt);
          if (event.type === 'turn_started') {
            index++;
            session.active = true;
          }
          const turn = session.turns[Math.max(0, index)] ?? session.turns.at(-1);
          if (event.type === 'turn_ended') {
            session.active = false;
            if (turn) turn.endedAt = at;
          }
          const usage = event.usage ?? event.token_usage ?? event.tokens;
          if (turn && usage && typeof usage === 'object') turn.samples.push(sample(usage, at, true));
          const tool = tools.get(string(event.tool_call_id));
          if (tool && event.type === 'tool_completed') {
            tool.durationSec = typeof event.duration_ms === 'number' ? event.duration_ms / 1000 : undefined;
            tool.error = /error|fail/i.test(string(event.outcome));
          }
        }
        const usage = readJson(files[3], root);
        if (usage?.session) session.reportedTotal = number(usage.session.totalTokens);
        const persisted = new Map<typeof session.turns[number], ReturnType<typeof sample>[]>();
        for (const row of Array.isArray(usage?.turns) ? usage.turns : []) {
          if (!row || !Number.isInteger(row.turnNumber)) continue;
          const at = time(row.endedAt ?? usage?.updatedAt, mtime);
          const turn = session.turns[row.turnNumber - 1] ?? session.turns.findLast(turn => turn.at <= at)
            ?? session.turns[0] ?? addTurn(session, at);
          const cacheWrite = number(row.cacheCreationTokens);
          const point = sample({
            input_tokens: Math.max(0, number(row.inputTokens) - cacheWrite),
            cached_input_tokens: row.cachedReadTokens, cache_write_input_tokens: cacheWrite,
            output_tokens: row.outputTokens, reasoning_output_tokens: row.reasoningTokens,
          }, at, true);
          const points = persisted.get(turn) ?? [];
          points.push(point);
          persisted.set(turn, points);
        }
        for (const [turn, points] of persisted) turn.samples = points;
        return session;
      });
      return session ? [session] : [];
    });
  });
}
