import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Quota, Session, Tool } from '../types.ts';
import { credentialPath, entries, parseJson, readHead, readJsonl, readTail, SessionCache, within } from '../utils/jsonl.ts';
import { addTurn, commandText, describe, sample, string, time, unwrap } from '../utils/text.ts';

const cache = new SessionCache<Session>();
const taskName = /^task-[\w-]+\.log$/i;
const taskReference = /\btask[_\s]*id(?:["']?\s*[:=]\s*["']?|\s+["'])([\w-]+(?:\/task-\d+)?)/i;
const taskPart = (id?: string) => id?.split('/').at(-1)?.replace(/^task-/i, '');

export function taskLog(root: string, proposed: string, sessionId?: string, head = false) {
  let file: string;
  try { file = /^file:/i.test(proposed) ? fileURLToPath(proposed) : proposed; } catch { return; }
  if (!file || credentialPath(file) || /(?:^|[\\/])\.\.(?=[\\/]|$)/.test(file)) return;
  if (!isAbsolute(file)) file = resolve(root, file);
  if (!within(root, file)) return;
  const parts = relative(root, file).split(sep);
  if (!taskName.test(parts.at(-1) ?? '')) return;
  const shared = parts.length === 2 && parts[0] === 'tasks';
  const nested = parts[0] === 'brain' && (!sessionId || parts[1] === sessionId)
    && parts[2] === '.system_generated' && (parts.length === 5 && parts[3] === 'tasks'
      || parts.length === 6 && parts[3] === 'logs' && parts[4] === 'tasks');
  if (!shared && !nested) return;
  // Validate against the exact lexical location, including junctions inside the agent root.
  return (head ? readHead : readTail)(file, 64 * 1024, root, true);
}

function taskFields(tool: Tool, row: Record<string, any>, body: string, at: number) {
  const message = body.split(/^(?:Log|Command) output:/im, 1)[0];
  const taskPath = message.match(/file:\/\/[^\s<>"']+?\.log\b/i)?.[0]
    ?? message.match(/(?:taskLogPath|log path)\s*["']?\s*[:=]\s*["']?([^\r\n"']+?\.log)\b/i)?.[1];
  tool.taskLogPath = string(row.taskLogPath ?? row.task_log_path) || taskPath || tool.taskLogPath;
  tool.taskId = string(row.taskId ?? row.task_id)
    || message.match(taskReference)?.[1] || tool.taskId
    || tool.taskLogPath?.match(/(task-[\w-]+)\.log/i)?.[1];
  const duration = row.durationSec ?? row.duration_sec ?? message.match(/(?:duration\s*sec|duration)\s*["']?\s*[:=]\s*([\d.]+)/i)?.[1];
  if (duration != null && Number.isFinite(Number(duration)) && Number(duration) >= 0) tool.durationSec = Number(duration);
  const finished = time(row.completedAt ?? row.completed_at ?? row.finishedAt ?? row.finished_at
    ?? message.match(/^Completed At:\s*(\S+)/im)?.[1]);
  if (finished) tool.finishedAt = finished;
  else if (/\btask id\s+["']?[\w/-]+["']?\s+finished with result:/i.test(message)) tool.finishedAt = at;
  else if (!tool.taskId && !tool.taskLogPath && !/running|pending|in.progress/i.test(string(row.status))
    && (tool.output || /completed|failed|cancelled/i.test(string(row.status)))) tool.finishedAt ??= at;
}

export function antigravity(root: string): Session[] {
  const brain = join(root, 'brain');
  return entries(brain).flatMap(entry => {
    if (!entry.isDirectory()) return [];
    const file = join(brain, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
    const session = cache.get([file], mtime => {
      const rows = readJsonl(file, root);
      if (!rows?.length) return;
      const startedAt = time(rows[0].created_at ?? rows[0].timestamp, mtime);
      const session: Session = { agent: 'antigravity', id: entry.name, cwd: '', startedAt, updatedAt: mtime, active: false, turns: [] };
      const tools = new Map<string, Tool>();
      const tasks = new Map<string, Tool>();
      let pending: Tool[] = [];
      for (const row of rows) {
        const at = time(row.created_at ?? row.timestamp, startedAt);
        const body = string(row.content ?? row.message ?? row.error);
        const id = String(row.step_index ?? row.id ?? at);
        const cwd = string(row.cwd ?? row.workspace ?? row.working_directory);
        if (isAbsolute(cwd)) session.cwd = cwd;
        if (row.type === 'USER_INPUT') {
          const previous = session.turns.at(-1);
          if (previous) previous.endedAt ??= at;
          addTurn(session, at, unwrap(body), id);
          session.active = true;
          pending = [];
        } else if (row.type === 'PLANNER_RESPONSE') {
          const turn = session.turns.at(-1) ?? addTurn(session, at);
          session.model = turn.model = string(row.model) || session.model;
          if (body) turn.response = [turn.response, body].filter(Boolean).join('\n\n');
          if (row.thinking) turn.thinking = [turn.thinking, string(row.thinking)].filter(Boolean).join('\n\n');
          turn.samples.push(sample(row, at));
          pending = [];
          for (const [index, call] of (Array.isArray(row.tool_calls) ? row.tool_calls : []).entries()) {
            if (!call || typeof call !== 'object') continue;
            const input = call.args ?? call.arguments ?? call.input ?? call.function?.arguments;
            const args = typeof input === 'string' ? parseJson(input) ?? {} : input;
            const work = string(args?.Cwd ?? args?.cwd ?? args?.WorkingDirectory ?? args?.workdir);
            if (!session.cwd && isAbsolute(work)) session.cwd = work;
            const tool: Tool = { id: String(call.id ?? call.call_id ?? id + ':' + index), at,
              name: string(call.name ?? call.function?.name) || 'Tool', input: describe(input) };
            if (call.output ?? call.result) tool.output = describe(call.output ?? call.result);
            taskFields(tool, call, tool.output ?? '', at);
            tools.set(tool.id, tool);
            if (tool.taskId) tasks.set(taskPart(tool.taskId)!, tool);
            if (!tool.output) pending.push(tool);
            turn.tools.push(tool);
          }
          session.active = !!row.tool_calls?.length || /running|pending/i.test(string(row.status));
          if (!session.active) turn.endedAt = at;
        } else if (['GENERIC', 'SYSTEM_MESSAGE', 'ERROR_MESSAGE'].includes(row.type) && (body || row.taskLogPath)) {
          const turn = session.turns.at(-1);
          if (!turn) continue;
          const explicit = tools.get(String(row.call_id ?? row.tool_call_id));
          const ref: Tool = { id: 'log:' + id, at, name: row.type === 'ERROR_MESSAGE' ? 'Error' : 'System log', input: '' };
          taskFields(ref, row, body, at);
          const matching = ref.taskId ? tasks.get(taskPart(ref.taskId)!) : undefined;
          const description = row.type === 'GENERIC' && body.match(/^Task Description:\s*([^\r\n]+)/im)?.[1]?.trim();
          const named = description ? pending.find(item => commandText(parseJson(item.input)?.CommandLine ?? item.input) === description) : undefined;
          const tool = explicit ?? matching ?? named ?? (row.type === 'GENERIC' ? pending[0] : undefined) ?? ref;
          pending = pending.filter(item => item !== tool);
          if (tool === ref) turn.tools.push(tool);
          tool.output = [tool.output, body].filter(Boolean).join('\n');
          taskFields(tool, row, body, at);
          if (tool !== ref && tool.taskId) tasks.set(taskPart(tool.taskId)!, tool);
          if (row.type === 'ERROR_MESSAGE' || /failed|error/i.test(string(row.status))) tool.error = true;
        }
      }
      return session;
    });
    return session ? [session] : [];
  });
}

export function parseUsage(text: string): Quota[] {
  return text.split(/\r?\n/).flatMap(line => {
    const [category, window, percent, reset] = line.split('\t').map(field => field.trim());
    if (!category || !window || !/^\d+(?:\.\d+)?%$/.test(percent ?? '')) return [];
    const period = window.match(/\b(\d+)\s*(m(?:in(?:ute)?s?)?|h(?:our|r)?s?|d(?:ay)?s?|w(?:eek)?s?)\b/i);
    const factors: Record<string, number> = { m: 1, h: 60, d: 1440, w: 10080 };
    const windowMinutes = period ? Number(period[1]) * factors[period[2][0].toLowerCase()]
      : /\bfive[ -]hours?\b/i.test(window) ? 300 : /\bweekly\b/i.test(window) ? 10080 : undefined;
    const modelFamily = /^gemini\b/i.test(category) ? 'gemini' : /claude.*gpt|gpt.*claude/i.test(category) ? 'claude-gpt' : undefined;
    const family = modelFamily === 'gemini' ? 'Gemini' : modelFamily === 'claude-gpt' ? 'Claude/GPT' : category;
    const label = family + (windowMinutes === 300 ? ' 5h' : windowMinutes === 10080 ? ' 7d' : ' · ' + window);
    const pct = parseFloat(percent);
    const used = /\bused\b/i.test(window) && !/\bremaining\b/i.test(window);
    return [{ label, modelFamily, remaining: Math.min(100, Math.max(0, used ? 100 - pct : pct)),
      windowMinutes, resetsAt: time(reset) || undefined }];
  });
}

export function taskCandidates(root: string, id: string, tool: Tool): string[] {
  let path = tool.taskLogPath;
  if (path && /^file:/i.test(path)) {
    try { path = fileURLToPath(path); } catch { path = undefined; }
  }
  if (path && !isAbsolute(path)) path = resolve(root, path);
  const part = taskPart(tool.taskId);
  const name = path ? basename(path) : part ? 'task-' + part + '.log' : '';
  if (!taskName.test(name)) return [];
  const base = join(root, 'brain', id, '.system_generated');
  return [...new Set([path ?? '', join(base, 'tasks', name), join(base, 'logs', 'tasks', name), join(root, 'tasks', name)].filter(Boolean))];
}
