import { isAbsolute, resolve } from 'node:path';
import { taskCandidates, taskLog } from '../adapters/antigravity.ts';
import { sessionKey } from '../types.ts';
import type { Agent, Delegation, Run, Session, Tool } from '../types.ts';
import { parseJson, readText, SessionCache } from '../utils/jsonl.ts';
import { commandText, fingerprint } from '../utils/text.ts';

const ids = /\b(?:session|thread)[_\s]+id\s*["']?\s*[:=]\s*["']?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\b/gi;
const taskCache = new SessionCache<string>();
const workspace = (dir: string) => process.platform === 'win32' ? resolve(dir).toLowerCase() : resolve(dir);
const quoted = '("[^"\\r\\n]*"|\'[^\'\\r\\n]*\'|[^\\s|;&<>]+)';

function commandOf(tool: Tool): { command: string; cwd?: string; prompt?: string } {
  const args = parseJson(tool.input);
  const text = commandText(args?.CommandLine ?? args?.command ?? args?.cmd ?? tool.input);
  const directory = text.match(new RegExp('(?:--cwd|--cd|-(?:Cwd|WorkDir|Workspace|WorkingDirectory)|(?:^|[;&]\\s*)(?:cd|Set-Location)(?:\\s+-LiteralPath)?)\\s*=?\\s*' + quoted, 'i'))?.[1];
  return {
    command: text,
    cwd: args?.Cwd ?? args?.cwd ?? args?.WorkingDirectory ?? args?.workdir ?? (directory && unquote(directory)),
    prompt: typeof args?.prompt === 'string' ? args.prompt : undefined,
  };
}

function unquote(value: string) {
  return value.replace(/^(['"])([\s\S]*)\1$/, '$2');
}

function promptFile(command: string) {
  const value = command.match(new RegExp('(?:--brief|--prompt-file|-PromptFile)\\s*=?\\s*' + quoted, 'i'))?.[1]
    ?? command.match(new RegExp('(?:Get-Content(?:\\s+-Raw)?(?:\\s+-(?:Literal)?Path)?|(?:^|[^<])<)\\s*' + quoted, 'i'))?.[1];
  return value && unquote(value);
}

function promptFrom(command: string) {
  const direct = command.match(/(?:^|\s)(?:--?prompt|-p|--single)\s*(?:=\s*)?(?:"([^"]+)"|'([^']+)')/i);
  if (direct) return direct[1] ?? direct[2];
  const positional = command.match(/\b(?:codex(?:\.cmd|\.exe)?\s+exec|grok(?:\.exe)?)\b[^\r\n]*?\s(?:"([^"]{12,})"|'([^']{12,})')\s*$/i);
  return positional?.[1] ?? positional?.[2] ?? '';
}

function workerOf(command: string): Agent | undefined {
  return (command.match(/\b(?:cproc|central-proc)\s+run\s+(antigravity|codex|claude|grok)\b/i)?.[1]
    ?? command.match(/\brun_agent\.ps1\b[^\r\n]*?\s-Mode\s+["']?(codex|claude|grok)\b/i)?.[1]
    ?? command.match(/\b(codex)(?:\.cmd|\.exe)?\s+exec\b|\b(claude)(?:\.cmd|\.exe)?\s+-p\b/i)?.slice(1).find(Boolean))?.toLowerCase() as Agent | undefined;
}

export function correlate(sessions: Session[], runs: Run[], agyRoot?: string): Delegation[] {
  const byKey = new Map(sessions.map(session => [sessionKey(session), session]));
  const byId = new Map<string, Session[]>();
  const byPrompt = new Map<string, Session[]>();
  for (const session of sessions) {
    const id = session.id.toLowerCase();
    byId.set(id, [...byId.get(id) ?? [], session]);
    const prompt = fingerprint(session.turns.find(turn => turn.prompt)?.prompt ?? '');
    if (prompt) byPrompt.set(prompt, [...byPrompt.get(prompt) ?? [], session]);
  }
  const parents = new Map<string, string>();
  const edges: Delegation[] = [];
  const add = (parent: Session, child: Session, turnId: string, at: number, method: Delegation['method']) => {
    const parentKey = sessionKey(parent), childKey = sessionKey(child);
    if (parents.has(childKey)) return;
    for (let ancestor: string | undefined = parentKey; ancestor; ancestor = parents.get(ancestor)) {
      if (ancestor === childKey) return;
    }
    parents.set(childKey, parentKey);
    edges.push({ parent: parentKey, child: childKey, turnId, at, method, group: '' });
  };
  const runIndex = new Map(runs.map(run => [run.id, run]));
  for (const run of runs) {
    if (!run.childSessionId) continue;
    const owner = run.parentRunId && runIndex.get(run.parentRunId);
    const parentId = run.parentSessionId ?? (owner && owner.childSessionId ? owner.agent + ':' + owner.childSessionId : undefined);
    if (!parentId) continue;
    const candidates = byId.get(parentId.toLowerCase());
    const parent = byKey.get(parentId) ?? (candidates?.length === 1 ? candidates[0] : undefined);
    const child = byKey.get(run.agent + ':' + run.childSessionId);
    const turn = parent?.turns.findLast(t => t.at <= run.startedAt) ?? parent?.turns[0];
    if (parent && child && turn) add(parent, child, turn.id, run.startedAt, 'dispatched');
  }

  const possible: { parent: Session; tool: Tool; turnId: string }[] = [];
  for (const parent of sessions) for (const turn of parent.turns) for (const tool of turn.tools) {
    let output = tool.output ?? '';
    if (agyRoot && parent.agent === 'antigravity' && (tool.taskId || tool.taskLogPath)) {
      for (const file of taskCandidates(agyRoot, parent.id, tool)) {
        const data = taskCache.get([file], () => taskLog(agyRoot, file, parent.id) ?? '');
        if (data) {
          output += '\n' + data;
          break;
        }
      }
    }
    for (const [, id] of output.matchAll(ids)) {
      const candidates = byId.get(id.toLowerCase())?.filter(child => child !== parent);
      if (candidates?.length === 1) add(parent, candidates[0], turn.id, tool.at, 'exact-id');
    }
    if (tool.input) possible.push({ parent, tool, turnId: turn.id });
  }
  for (const { parent, tool, turnId } of possible) {
    const { command, cwd, prompt } = commandOf(tool);
    const explicitDir = typeof cwd === 'string' && isAbsolute(cwd) ? cwd : undefined;
    const dir = explicitDir ?? parent.cwd;
    const file = promptFile(command);
    const inline = prompt ?? promptFrom(command);
    if (!file && !inline) continue;
    const agent = workerOf(command);
    const finishedAt = tool.finishedAt ?? (tool.durationSec == null ? undefined : tool.at + tool.durationSec * 1000);
    const end = finishedAt == null ? tool.at + 600_000 : finishedAt + 60_000;
    const near = (child: Session) => child !== parent && (!agent || agent === child.agent) && child.cwd
      && child.startedAt >= tool.at - 15_000 && child.startedAt <= end;
    let candidates: Session[] | undefined;
    if (dir && isAbsolute(dir)) {
      const brief = file && readText(resolve(dir, file), 256 * 1024, dir);
      const key = fingerprint(prompt ?? (brief || inline));
      candidates = byPrompt.get(key)?.filter(child => near(child) && workspace(child.cwd) === workspace(dir));
    }
    if (!candidates?.length && !explicitDir && file && isAbsolute(file)) {
      // Some Antigravity versions omit cwd. An absolute brief must resolve inside
      // the candidate's logged workspace before its fingerprint can anchor a match.
      candidates = sessions.filter(child => {
        if (!near(child)) return false;
        const brief = readText(file, 256 * 1024, child.cwd);
        const key = brief && fingerprint(brief);
        return !!key && byPrompt.get(key)?.includes(child);
      });
    }
    if (candidates?.length === 1) add(parent, candidates[0], turnId, tool.at, 'prompt-match');
  }
  const groups = new Map<string, { at: number; group: string; end: number }>();
  for (const edge of edges.sort((a, b) => a.at - b.at)) {
    const key = edge.parent + '/' + edge.turnId;
    const child = byKey.get(edge.child)!;
    let group = groups.get(key);
    const end = child.turns.at(-1)?.endedAt ?? (child.active ? Infinity : child.updatedAt);
    if (!group || edge.at > group.end) {
      group = { at: edge.at, group: key + '/' + edge.at, end };
      groups.set(key, group);
    } else group.end = Math.max(group.end, end);
    edge.group = group.group;
  }
  return edges;
}
