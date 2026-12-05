import { join } from 'node:path';
import { sessionKey } from '../types.ts';
import type { Run, Session, Turn } from '../types.ts';
import { readTail, readText, SessionCache } from '../utils/jsonl.ts';

const turns = new SessionCache<Pick<Turn, 'prompt' | 'response'>>();

export function recordedSessions(dir: string, native: Session[], runs: Run[]) {
  const sessions = new Map(native.map(session => [sessionKey(session), session]));
  const recorded = new Map<string, Session>();
  const runIds = new Set(runs.map(run => run.id));
  for (const run of [...runs].reverse()) {
    if (!run.recorded || !run.childSessionId) continue;
    const key = sessionKey({ agent: run.agent, id: run.childSessionId });
    const promptFile = join(dir, 'run-logs', run.id + '.prompt');
    const responseFile = join(dir, 'run-logs', run.id + '.response');
    const turn = turns.get([promptFile, responseFile], () => {
      const prompt = readText(promptFile, 256 * 1024, dir);
      return prompt === undefined ? undefined : { prompt, response: readTail(responseFile, 1024 * 1024, dir, true) ?? '' };
    });
    if (!turn) continue;
    const nativeKey = run.nativeSessionId && sessionKey({ agent: run.agent, id: run.nativeSessionId });
    const candidate = sessions.get(key) ?? (nativeKey ? sessions.get(nativeKey) : undefined);
    const existing = candidate && (!candidate.cwd || candidate.cwd === run.cwd) ? candidate : undefined;
    if (existing?.agent === 'grok' && existing.turns.some(item => item.prompt)) {
      if (run.continuedFrom) {
        const first = existing.turns.find(item => item.prompt);
        sessions.set(key, { ...existing, continuedFrom: run.continuedFrom,
          turns: existing.turns.map(item => item === first ? { ...item, prompt: turn.prompt } : item) });
      }
      continue;
    }
    const session = recorded.get(key) ?? {
      agent: run.agent, id: run.childSessionId, cwd: run.cwd, startedAt: run.startedAt, updatedAt: run.updatedAt,
      active: false, turns: existing?.turns.slice() ?? [],
    };
    if (nativeKey && nativeKey !== key && existing?.cwd === run.cwd) sessions.delete(nativeKey);
    session.active ||= run.phase === 'running';
    session.updatedAt = Math.max(existing?.updatedAt ?? 0, session.updatedAt, run.updatedAt);
    session.startedAt = Math.min(existing?.startedAt ?? Infinity, session.startedAt);
    session.nativeSessionId = run.nativeSessionId ?? session.nativeSessionId;
    session.continuedFrom = run.continuedFrom ?? session.continuedFrom;
    session.model = run.model ?? session.model ?? existing?.model;
    const duplicate = session.turns.findIndex(item => !runIds.has(item.id) && item.prompt === turn.prompt
      && item.response === turn.response && Math.abs(item.at - run.startedAt) < 60_000);
    const entry: Turn = { ...turn, id: run.id, at: run.startedAt, model: run.model, thinking: '', tools: [],
      samples: run.usage && !existing?.turns.some(item => item.samples.length && item.prompt === turn.prompt
        && Math.abs(item.at - run.startedAt) < 60_000) ? [run.usage] : [],
      endedAt: run.phase === 'running' ? undefined : run.updatedAt };
    if (duplicate === -1) session.turns.push(entry);
    else if (!session.turns[duplicate].samples.length && !session.turns[duplicate].tools.length) session.turns[duplicate] = entry;
    recorded.set(key, session);
  }
  for (const [key, session] of recorded) {
    session.turns.sort((a, b) => a.at - b.at);
    sessions.set(key, session);
  }
  return [...sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}
