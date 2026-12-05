import { isAbsolute, resolve } from 'node:path';
import { taskCandidates, taskLog } from '../adapters/antigravity.ts';
import { commands } from '../config.ts';
import { isAgentId, sessionKey } from '../types.ts';
import type { Agent, Delegation, Run, Session, Tool } from '../types.ts';
import { credentialPath, parseJson, readText, SessionCache, stamp, within } from '../utils/jsonl.ts';
import { commandText, fingerprint } from '../utils/text.ts';

const ids = /\b(?:session|thread)[_\s]+id\s*["']?\s*[:=]\s*["']?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\b/gi;
const taskCache = new SessionCache<string>();
const workspace = (dir: string) => process.platform === 'win32' ? resolve(dir).toLowerCase() : resolve(dir);
const quoted = '("[^"\\r\\n]*"|\'[^\'\\r\\n]*\'|[^\\s|;&<>]+)';
const shellTokens = /"[^"]*"|'[^']*'|&&|\|\||[;&|\r\n]|[^\s"';&|]+/g;
const divider = /^(?:[;&|\r\n]|&&|\|\|)$/;
const commandName = (token: string) => unquote(token).split(/[\\/]/).at(-1)!.replace(/\.(?:cmd|bat|exe|ps1)$/i, '').toLowerCase();
const nativeWorkers = new Map(Object.entries(commands).map(([agent, command]) => [command, agent]));

function commandOf(tool: Tool, parentDir: string, workers: ReadonlyMap<string, Agent>) {
  const args = parseJson(tool.input);
  const command = commandText(args?.CommandLine ?? args?.command ?? args?.cmd ?? tool.input);
  const supplied = args?.Cwd ?? args?.cwd ?? args?.WorkingDirectory ?? args?.workdir;
  let cwd = typeof supplied === 'string' && isAbsolute(supplied) ? supplied : parentDir;
  let explicit = typeof supplied === 'string' && isAbsolute(supplied);
  let argv: string[] = [];
  const tokens = command.match(shellTokens) ?? [];
  for (const token of [...tokens, ';']) {
    if (!divider.test(token)) { argv.push(token); continue; }
    if (!argv.length) continue;
    const name = commandName(argv[0]);
    if (name === 'cd' || name === 'set-location') {
      const path = argv.slice(1).find(value => !/^[-/](?:literalpath|path|d)$/i.test(value));
      if (path) {
        const dir = unquote(path);
        if (isAbsolute(dir) || cwd) { cwd = isAbsolute(dir) ? dir : resolve(cwd, dir); explicit = true; }
      }
    } else {
      const mode = name === 'run_agent' ? option(argv, flag => /^-mode$/i.test(flag))?.toLowerCase() : undefined;
      const custom = /^(?:cproc|central-proc)$/.test(name) && argv[1] === 'run' ? unquote(argv[2] ?? '') : undefined;
      const agent = isAgentId(custom) ? custom.toLowerCase() : isAgentId(mode) ? mode : workers.get(name);
      const dir = option(argv, flag => flag === '-C' || /^(?:--cwd|--cd|-cwd|-workdir|-workspace|-workingdirectory)$/i.test(flag));
      const target = dir && (isAbsolute(dir) ? dir : cwd ? resolve(cwd, dir) : undefined);
      if (agent) {
        const last = argv.at(-1) ?? '';
        const positional = (agent !== 'codex' || argv.includes('exec')) && /^['"]/.test(last) && unquote(last).length >= 12
          ? unquote(last) : '';
        return { command, cwd: target || cwd, explicit: explicit || !!target, launchDir: cwd, agent,
          prompt: typeof args?.prompt === 'string' ? args.prompt : undefined, positional };
      }
      if (target) { cwd = target; explicit = true; }
    }
    argv = [];
  }
  return { command, cwd, explicit, launchDir: cwd, agent: undefined,
    prompt: typeof args?.prompt === 'string' ? args.prompt : undefined, positional: '' };
}

function option(argv: string[], matches: (flag: string) => boolean) {
  for (let i = 1; i < argv.length && argv[i] !== '--'; i++) {
    const [name, value] = argv[i].split(/=(.*)/s, 2);
    if (matches(name)) return unquote(value || argv[i + 1] || '');
  }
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
  const direct = command.match(/(?:^|\s)(?:--?prompt|-p|--single|--message)\s*(?:=\s*)?(?:"([^"]+)"|'([^']+)')/i);
  return direct?.[1] ?? direct?.[2] ?? '';
}

export function taskLogStamp(sessions: Session[], root: string) {
  return sessions.filter(session => session.agent === 'antigravity').flatMap(session =>
    session.turns.flatMap(turn => turn.tools.flatMap(tool => taskCandidates(root, session.id, tool).map(file => {
      const info = within(root, file) && !credentialPath(file) ? stamp(file) : undefined;
      return info ? info.mtimeMs + ':' + info.size : '';
    })))).join('|');
}

export function correlate(sessions: Session[], runs: Run[], agyRoot?: string, custom: [Agent, string][] = []): Delegation[] {
  const workers = new Map([...nativeWorkers, ...custom.map(([agent, command]) => [commandName(command), agent] as const)]);
  const byKey = new Map(sessions.map(session => [sessionKey(session), session]));
  const byId = new Map<string, Session[]>();
  const byPrompt = new Map<string, Session[]>();
  for (const session of sessions) {
    if (session.continuedFrom) continue;
    for (const id of new Set([session.id, session.nativeSessionId])) {
      if (!id) continue;
      const key = id.toLowerCase();
      byId.set(key, [...byId.get(key) ?? [], session]);
    }
    const prompt = fingerprint(session.turns.find(turn => turn.prompt)?.prompt ?? '');
    if (prompt) byPrompt.set(prompt, [...byPrompt.get(prompt) ?? [], session]);
  }
  const parents = new Map<string, string>();
  const edges: Delegation[] = [];
  const add = (parent: Session, child: Session, turnId: string, at: number, method: Delegation['method']) => {
    const parentKey = sessionKey(parent), childKey = sessionKey(child);
    if (child.continuedFrom || parents.has(childKey)) return;
    for (let ancestor: string | undefined = parentKey; ancestor; ancestor = parents.get(ancestor)) {
      if (ancestor === childKey) return;
    }
    parents.set(childKey, parentKey);
    edges.push({ parent: parentKey, child: childKey, turnId, at, method, group: '' });
  };
  const runIndex = new Map(runs.map(run => [run.id, run]));
  for (const run of runs) {
    if (!run.childSessionId || run.continuation === 'context') continue;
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
        const data = taskCache.get([file], () => {
          const head = taskLog(agyRoot, file, parent.id, true);
          return head ? head + '\n' + (taskLog(agyRoot, file, parent.id) ?? '') : '';
        }, parent.id);
        if (data) {
          output += '\n' + data;
          break;
        }
      }
    }
    let matched = false;
    for (const [, id] of output.matchAll(ids)) {
      const candidates = byId.get(id.toLowerCase())?.filter(child => child !== parent);
      if (candidates?.length === 1) {
        add(parent, candidates[0], turn.id, tool.at, 'exact-id');
        matched = true;
      }
    }
    if (tool.input && !matched) possible.push({ parent, tool, turnId: turn.id });
  }
  for (const { parent, tool, turnId } of possible) {
    const { command, cwd: dir, explicit, launchDir, agent, prompt, positional } = commandOf(tool, parent.cwd, workers);
    const file = promptFile(command);
    const inline = prompt ?? (promptFrom(command) || positional);
    const finishedAt = tool.finishedAt ?? (tool.durationSec == null ? undefined : tool.at + tool.durationSec * 1000);
    const end = finishedAt == null ? tool.at + 600_000 : finishedAt + 60_000;
    const near = (child: Session) => child !== parent && (!agent || agent === child.agent) && child.cwd
      && child.startedAt >= tool.at - 15_000 && child.startedAt <= end;
    let candidates: Session[] | undefined;
    if ((file || inline) && dir && isAbsolute(dir)) {
      const brief = file && (readText(resolve(dir, file), 256 * 1024, dir)
        || (launchDir && launchDir !== dir && readText(resolve(launchDir, file), 256 * 1024, launchDir)));
      const key = fingerprint(typeof prompt === 'string' ? prompt : brief || inline);
      candidates = byPrompt.get(key)?.filter(child => near(child) && workspace(child.cwd) === workspace(dir));
    }
    if (!candidates?.length && !explicit && file && isAbsolute(file)) {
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
    else if (agent && finishedAt == null && !tool.error
      && (parent.agent === 'antigravity' || !tool.output || tool.taskId || tool.taskLogPath)) {
      const parentKey = sessionKey(parent);
      const dispatched = edges.filter(edge => edge.method === 'dispatched' && edge.parent === parentKey && edge.turnId === turnId
        && Math.abs(edge.at - tool.at) <= 15_000 && byKey.get(edge.child)?.agent === agent
        && (!dir || workspace(byKey.get(edge.child)!.cwd) === workspace(dir)));
      if (dispatched.length === 1) continue;
      edges.push({ parent: parentKey, child: 'live/' + parentKey + '/' + turnId + '/' + tool.id, turnId, at: tool.at,
        method: 'in-flight', group: '', live: { agent, cwd: dir || undefined, toolId: tool.id } });
    }
  }
  const groups = new Map<string, { at: number; group: string; end: number }>();
  for (const edge of edges.sort((a, b) => a.at - b.at)) {
    const key = edge.parent + '/' + edge.turnId;
    const child = byKey.get(edge.child);
    let group = groups.get(key);
    const end = child?.turns.at(-1)?.endedAt ?? (child && !child.active ? child.updatedAt : Infinity);
    if (!group || edge.at > group.end) {
      group = { at: edge.at, group: key + '/' + edge.at, end };
      groups.set(key, group);
    } else group.end = Math.max(group.end, end);
    edge.group = group.group;
  }
  return edges;
}
