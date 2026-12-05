import { join } from 'node:path';
import type { Session, Tool } from '../types.ts';
import { entries, readJsonl, SessionCache } from '../utils/jsonl.ts';
import type { Row } from '../utils/jsonl.ts';
import { addTurn, content, describe, number, sample, string, time } from '../utils/text.ts';

const cache = new SessionCache<Session>();

export function claudeModel(row: Row) {
  if (row.type === 'assistant') return string((row.message ?? row).model);
  const attachment = row.attachment;
  return attachment?.type === 'model'
    ? string(attachment.identity?.modelId ?? attachment.identity?.model_id ?? attachment.identity) : '';
}

export function claude(root: string): Session[] {
  const projects = join(root, 'projects');
  return entries(projects).filter(dir => dir.isDirectory()).flatMap(dir => {
    const base = join(projects, dir.name);
    return entries(base).filter(file => file.isFile() && file.name.endsWith('.jsonl')).flatMap(item => {
      const file = join(base, item.name);
      const session = cache.get([file], mtime => {
        const rows = readJsonl(file, root);
        if (!rows?.length) return;
        const first = rows.find(row => row.cwd || row.sessionId) ?? rows[0];
        const startedAt = time(rows[0].timestamp ?? first.timestamp, mtime);
        const session: Session = { agent: 'claude', id: string(first.sessionId) || item.name.slice(0, -6),
          cwd: string(first.cwd), startedAt, updatedAt: mtime, active: false, turns: [] };
        const samples = new Map<string, ReturnType<typeof sample>>();
        const tools = new Map<string, Tool>();
        const models = new Set<string>();
        for (const row of rows) {
          const model = claudeModel(row);
          if (model) models.add(model);
          if (row.isSidechain) continue;
          session.cwd ||= string(row.cwd);
          const at = time(row.timestamp, startedAt);
          const message = row.message ?? row;
          const blocks = Array.isArray(message.content) ? message.content.filter(block => block && typeof block === 'object') : [];
          if (row.type === 'user') {
            const prompt = typeof message.content === 'string' ? message.content
              : content(blocks.filter(block => block.type === 'text'));
            if (prompt && !row.isMeta) {
              const previous = session.turns.at(-1);
              if (previous) previous.endedAt ??= at;
              addTurn(session, at, prompt, string(row.uuid) || undefined);
              session.active = true;
            }
            for (const block of blocks.filter(block => block.type === 'tool_result')) {
              const tool = tools.get(string(block.tool_use_id));
              if (tool) {
                tool.output = content(block.content) || describe(block.content);
                tool.error = block.is_error === true;
              }
            }
          } else if (row.type === 'assistant') {
            const turn = session.turns.at(-1) ?? addTurn(session, at);
            session.model = turn.model = model || session.model;
            const text = content(message.content);
            if (text) turn.response = [turn.response, text].filter(Boolean).join('\n\n');
            for (const block of blocks) {
              if (block.type === 'thinking' && block.thinking) turn.thinking = [turn.thinking, block.thinking].filter(Boolean).join('\n\n');
              if (block.type === 'tool_use') {
                const id = string(block.id) || String(turn.tools.length);
                if (tools.has(id)) continue;
                const tool = { id, at, name: string(block.name) || 'Tool', input: describe(block.input) };
                tools.set(id, tool);
                turn.tools.push(tool);
              }
            }
            if (message.usage) {
              const id = string(row.requestId ?? message.id ?? row.uuid);
              const next = sample(message.usage, at);
              const previous = samples.get(id);
              if (previous) Object.assign(previous, next);
              else {
                if (id) samples.set(id, next);
                turn.samples.push(next);
              }
            }
            const last = message.stop_reason;
            session.active = last === 'tool_use' || (!last && blocks.some(block => block.type === 'tool_use' || block.type === 'thinking'));
            if (!session.active) turn.endedAt = at;
          } else if (row.type === 'attachment') {
            const a = row.attachment ?? {};
            if (a.type === 'model') session.model = model || session.model;
            if (a.type === 'total_tokens_reminder') {
              const digits = string(a.text).match(/(?:total tokens(?: used)?|tokens used)\s*[:=]?\s*([\d,]+)/i)?.[1]
                ?? string(a.text).match(/\b([\d,]+)\s+(?:total )?tokens\b/i)?.[1];
              session.reportedTotal = number(a.total_tokens ?? a.totalTokens ?? Number(digits?.replace(/,/g, ''))) || session.reportedTotal;
            }
          }
        }
        session.observedModels = [...models];
        return session;
      });
      return session ? [session] : [];
    });
  });
}
