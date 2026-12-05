import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { antigravity, parseUsage, taskCandidates } from '../src/adapters/antigravity.ts';
import { claude } from '../src/adapters/claude.ts';
import { codex } from '../src/adapters/codex.ts';
import { grok } from '../src/adapters/grok.ts';
import { roots, findBinary } from '../src/config.ts';
import { correlate } from '../src/engine/correlator.ts';
import { Dispatcher, readRuns } from '../src/engine/dispatcher.ts';
import { Store } from '../src/engine/store.ts';
import { burn, cacheHit, efficiency, headroom, rolling } from '../src/engine/usage.ts';
import { friends } from '../src/friends.ts';
import { parseAgyModels, parseClaudeModels, parseCodexModels, parseGrokModels } from '../src/models.ts';
import { startServer } from '../src/server.ts';
import type { Run, Session } from '../src/types.ts';
import { credentialPath, readJsonl } from '../src/utils/jsonl.ts';
import { addTurn, sample } from '../src/utils/text.ts';
import { modelPrice, teamContract } from '../web/shared.js';

function fixture(t: TestContext) {
  const tmp = realpathSync(tmpdir());
  const home = mkdtempSync(join(tmp, 'cproc-fixture-'));
  t.after(() => {
    assert.equal(dirname(realpathSync(home)), tmp);
    assert.match(basename(home), /^cproc-fixture-/);
    rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  const dirs = roots(home, {});
  const cwd = join(home, 'sample-workspace');
  mkdirSync(cwd);
  return { home, dirs, cwd };
}
function put(file: string, text: string) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}
const jsonl = (file: string, records: unknown[], suffix = '') => put(file, records.map(record => JSON.stringify(record)).join('\n') + '\n' + suffix);
const iso = (ms = Date.now()) => new Date(ms).toISOString();

test('discovers independent roots and merges a project friend over global defaults', t => {
  const { home, dirs, cwd } = fixture(t);
  assert.equal(roots(home, { CENTRAL_PROC_CODEX_DIR: cwd }).codex, cwd);
  assert.equal(friends(dirs.central, cwd).antigravity.isOrchestrator, true);
  assert.equal(friends(dirs.central, cwd).codex.role, 'coder');
  const global = JSON.parse(readFileSync(join(dirs.central, 'friends.json'), 'utf8'));
  global.codex.defaultModel = 'builder-test';
  global.codex.extraArgs = ['--color', 'never'];
  put(join(dirs.central, 'friends.json'), JSON.stringify(global));
  put(join(cwd, '.central-proc.json'), JSON.stringify({ friends: { codex: { isOrchestrator: true, role: 'Planner' } } }));
  const merged = friends(dirs.central, cwd);
  assert.equal(merged.codex.defaultModel, 'builder-test');
  assert.equal(merged.codex.role, 'Planner');
  assert.deepEqual(merged.codex.extraArgs, ['--color', 'never']);
  assert.equal(merged.antigravity.isOrchestrator, false);
});

test('Antigravity unwraps prompts, parses native tokens and preserves task references during writes', t => {
  const { dirs, cwd } = fixture(t);
  const file = join(dirs.antigravity, 'brain', 'parent', '.system_generated', 'logs', 'transcript.jsonl');
  const task = join(dirs.antigravity, 'brain', 'parent', '.system_generated', 'tasks', 'task-brew.log');
  jsonl(file, [
    { type: 'USER_INPUT', step_index: 1, created_at: iso(), content: '<ADDITIONAL_METADATA>context</ADDITIONAL_METADATA><USER_REQUEST>Start the review</USER_REQUEST>' },
    { type: 'PLANNER_RESPONSE', step_index: 2, model: 'organizer-test', thinking: 'Choose a reviewer', input_tokens: 100, cache_read_tokens: 60,
      output_tokens: 30, tool_calls: [{ id: 'start', name: 'run_command', args: { Cwd: cwd, CommandLine: 'cproc run codex' } }] },
    { type: 'GENERIC', content: 'Background task id: brew\nLog: ' + pathToFileURL(task).href, call_id: 'start' },
    { type: 'SYSTEM_MESSAGE', content: 'Finished', taskId: 'brew', durationSec: 8 },
  ], '{"type":"PLANNER_');
  const [session] = antigravity(dirs.antigravity);
  assert.equal(antigravity(dirs.antigravity)[0], session);
  assert.equal(session.cwd, cwd);
  assert.equal(session.turns[0].prompt, 'Start the review');
  const tool = session.turns[0].tools[0];
  assert.equal(tool.taskId, 'brew');
  assert.equal(tool.taskLogPath, pathToFileURL(task).href);
  assert.equal(tool.durationSec, 8);
  assert.equal(session.turns[0].samples[0].cacheRead, 60);
  appendFileSync(file, 'RESPONSE","model":"organizer-test","content":"Done"}\n');
  assert.equal(antigravity(dirs.antigravity)[0].turns[0].response, 'Done');
  assert.equal(antigravity(dirs.antigravity)[0].active, false);
});

test('Antigravity parses native remaining quotas and ranks the current model family', () => {
  const quotas = parseUsage([
    'Gemini Models\tWeekly Limit Remaining\t48%\t2026-12-09T18:38:13Z',
    'Gemini Models\tFive Hour Limit Remaining\t61%\t2026-12-05T13:36:26Z',
    'Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z',
    'Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z',
  ].join('\n'));
  assert.deepEqual(quotas.map(q => [q.label, q.remaining, q.windowMinutes, q.resetsAt]), [
    ['Gemini 7d', 48, 10080, Date.parse('2026-12-09T18:38:13Z')],
    ['Gemini 5h', 61, 300, Date.parse('2026-12-05T13:36:26Z')],
    ['Claude/GPT 7d', 100, 10080, undefined], ['Claude/GPT 5h', 100, 300, undefined],
  ]);
  assert.equal(parseUsage('Gemini\t5h uSeD\t26.5%')[0].remaining, 73.5);
  const agy = { agent: 'antigravity' as const, installed: true, enabled: true, active: false, quotas };
  const rank = (model: string, now = Date.parse('2026-12-05T12:00:00Z')) => headroom([{ ...agy, model }], now)[0];
  assert.equal(rank('gemini-test').remaining, 48);
  assert.equal(rank('claude-test').remaining, 100);
  assert.equal(rank('unknown').remaining, null);
  assert.equal(rank('gemini-test', Date.parse('2026-12-10')).remaining, null);
});

test('Antigravity attaches out-of-order completions to distinct tasks in one turn', t => {
  const { dirs } = fixture(t);
  const parentId = randomUUID();
  const base = join(dirs.antigravity, 'brain', parentId, '.system_generated');
  const at = Date.now();
  jsonl(join(base, 'logs', 'transcript.jsonl'), [
    { type: 'USER_INPUT', content: 'Start the two reviews' },
    { type: 'PLANNER_RESPONSE', created_at: iso(at), tool_calls: [
      { id: 'left', name: 'run_command', input: 'left' }, { id: 'right', name: 'run_command', input: 'right' },
    ] },
    { type: 'GENERIC', content: 'Background task id: ' + parentId + '/task-77\nTask Description: right' },
    { type: 'GENERIC', content: 'Background task id: ' + parentId + '/task-76\nTask Description: left' },
    { type: 'SYSTEM_MESSAGE', created_at: iso(at + 8000), content: 'Task id "' + parentId + '/task-77" finished with result: RIGHT' },
    { type: 'SYSTEM_MESSAGE', created_at: iso(at + 9000), content: 'Task id "' + parentId + '/task-76" finished with result: LEFT' },
  ]);
  const [session] = antigravity(dirs.antigravity);
  const [left, right] = session.turns[0].tools;
  assert.deepEqual(session.turns[0].tools.map(tool => [tool.id, tool.taskId, tool.finishedAt]), [
    ['left', parentId + '/task-76', at + 9000], ['right', parentId + '/task-77', at + 8000],
  ]);
  assert.match(left.output!, /LEFT$/);
  assert.match(right.output!, /RIGHT$/);
  assert.equal(taskCandidates(dirs.antigravity, parentId, left)[0], join(base, 'tasks', 'task-76.log'));
});

test('bounded JSONL reads retain header and tail and skip malformed concurrent writes', t => {
  const { cwd } = fixture(t);
  const file = join(cwd, 'transcript.jsonl');
  const buffer = ' '.repeat(8 * 1024 * 1024 + 2);
  put(file, '{"id":"header"}\n' + buffer + '\n{"id":"tail"}\n{"id"');
  assert.deepEqual(readJsonl(file)?.map(row => row.id), ['header', 'tail']);
});

test('Codex deduplicates mirrored messages and cumulative samples and reads plan windows', t => {
  const { dirs, cwd } = fixture(t);
  const now = Date.now();
  const file = join(dirs.codex, 'sessions', '2026', '01', '02', 'rollout-test.jsonl');
  const event = (type: string, data: object) => ({ type: 'event_msg', timestamp: iso(now), payload: { type, ...data } });
  const item = (type: string, data: object) => ({ type: 'response_item', timestamp: iso(now), payload: { type, ...data } });
  const usage = { input_tokens: 130, cached_input_tokens: 90, cache_write_input_tokens: 5, output_tokens: 13, reasoning_output_tokens: 3 };
  jsonl(file, [
    { type: 'session_meta', payload: { id: 'builder', cwd, timestamp: iso(now) } },
    event('task_started', { turn_id: 'turn-a' }),
    { type: 'turn_context', payload: { model: 'builder-model', turn_id: 'turn-a' } },
    event('user_message', { message: 'Review the example' }),
    item('message', { role: 'user', content: [{ type: 'input_text', text: 'Review the example' }] }),
    item('function_call', { name: 'shell', call_id: 'tool-a', arguments: '{"command":"echo sample"}' }),
    item('function_call_output', { call_id: 'tool-a', output: 'sample' }),
    event('item_completed', { item: { type: 'command_execution', id: 'tool-a', stdout: 'sample', status: 'completed' } }),
    { type: 'token_usage_record', timestamp: iso(now), payload: { turn_id: 'turn-a', response_id: 'request', usage } },
    event('token_count', { info: { total_token_usage: usage },
      rate_limits: { plan_type: 'test-plan', primary: { used_percent: 18, window_minutes: 300, resets_at: Math.floor(now / 1000) + 500 },
        secondary: { used_percent: 79, window_minutes: 10080 } } }),
    event('agent_message', { message: 'Looks good.' }),
    item('message', { role: 'assistant', content: [{ type: 'output_text', text: 'Looks good.' }] }),
    event('task_complete', { turn_id: 'turn-a' }),
  ], '{"timestamp":');
  const [session] = codex(dirs.codex);
  assert.equal(session.turns.length, 1);
  const [turn] = session.turns;
  assert.equal(turn.model, 'builder-model');
  assert.equal(turn.response, 'Looks good.');
  assert.deepEqual(turn.samples.map(({ input, cacheRead, cacheWrite, reasoning }) => [input, cacheRead, cacheWrite, reasoning]), [[40, 90, 5, 3]]);
  assert.equal(turn.tools.length, 1);
  assert.equal(turn.tools[0].output, 'sample');
  assert.equal(session.active, false);
  assert.deepEqual(session.quotas?.map(q => [q.label, q.remaining, q.plan]), [['5h', 82, 'test-plan'], ['7d', 21, 'test-plan']]);
  assert.equal(session.quotas?.[0].resetsAt, (Math.floor(now / 1000) + 500) * 1000);
});

test('large Codex rollouts retain the real prompt, title and model after a long preamble', t => {
  const { dirs, cwd } = fixture(t);
  const timestamp = iso();
  const file = join(dirs.codex, 'sessions', '2026', '01', '02', 'rollout-large.jsonl');
  const prompt = '<command-message>Review the design</command-message> <image source="inline"/>';
  jsonl(file, [
    { type: 'session_meta', payload: { id: 'large-review', cwd, timestamp, base_instructions: 'I'.repeat(220 * 1024) } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: '# AGENTS.md instructions\n' + 'A'.repeat(36 * 1024) } },
    { type: 'turn_context', payload: { model: 'review-model', turn_id: 'turn-a' } },
    { type: 'event_msg', payload: { type: 'user_message', message: prompt, turn_id: 'turn-a' } },
  ], ' '.repeat(9 * 1024 * 1024) + '\n' + JSON.stringify({
    type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-a', last_agent_message: 'Review complete' },
  }) + '\n');
  const store = new Store(cwd, dirs);
  const detail = store.detail('codex', 'large-review');
  assert.equal(detail?.model, 'review-model');
  assert.equal(detail?.turns[0].prompt, prompt);
  assert.equal(detail?.turns[0].response, 'Review complete');
  assert.equal(detail?.title, 'Review the design');
  const snapshot = store.snapshot();
  assert.equal(snapshot.sessions.find(session => session.id === 'large-review')?.title, detail?.title);
  store.refresh(true);
  assert.equal(store.snapshot().delegates, snapshot.delegates);
});

test('Claude combines assistant blocks, connects tool results, and counts shared usage once', t => {
  const { dirs, cwd } = fixture(t);
  const file = join(dirs.claude, 'projects', 'encoded-workspace', 'critic.jsonl');
  const counts = { input_tokens: 100, cache_read_input_tokens: 30, cache_creation_input_tokens: 12, output_tokens: 25,
    output_tokens_details: { thinking_tokens: 4 } };
  const assistant = (block: object, stop?: string) => ({ type: 'assistant', timestamp: iso(),
    message: { id: 'message-a', model: 'critic-model', content: [block], usage: counts, stop_reason: stop } });
  jsonl(file, [
    { type: 'user', sessionId: 'critic', cwd, uuid: 'prompt-a', timestamp: iso(), message: { content: 'Read the notes' } },
    { type: 'attachment', attachment: { type: 'model', identity: { modelId: 'critic-model' } } },
    assistant({ type: 'thinking', thinking: 'Check the notes' }),
    assistant({ type: 'tool_use', id: 'read', name: 'Read', input: { file_path: 'notes.md' } }, 'tool_use'),
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'read', content: [{ type: 'text', text: 'Some notes' }] }] } },
    assistant({ type: 'text', text: 'Reviewed.' }, 'end_turn'),
    { type: 'attachment', attachment: { type: 'total_tokens_reminder', text: 'Total tokens: 1,209' } },
  ]);
  const [session] = claude(dirs.claude);
  const [turn] = session.turns;
  assert.equal(session.turns.length, 1);
  assert.equal(turn.thinking, 'Check the notes');
  assert.equal(turn.response, 'Reviewed.');
  assert.equal(turn.tools[0].output, 'Some notes');
  assert.equal(turn.samples.length, 1);
  assert.equal(turn.samples[0].cacheWrite, 12);
  assert.equal(turn.samples[0].reasoning, 4);
  assert.equal(session.reportedTotal, 1209);
});

test('Grok reads nested summary info, chat history, and separate turn/tool events', t => {
  const { dirs, cwd } = fixture(t);
  const dir = join(dirs.grok, 'sessions', 'encoded-workspace', 'wildcard');
  put(join(dir, 'summary.json'), JSON.stringify({ info: { id: 'wildcard', cwd }, current_model_id: 'grok-test', created_at: iso() }));
  jsonl(join(dir, 'chat_history.jsonl'), [
    { type: 'user', synthetic_reason: 'system-generated', content: 'Instructions' },
    { type: 'user', content: [{ type: 'text', text: 'Scope an idea' }] },
    { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Investigate' }] },
    { type: 'assistant', content: 'I will check.', tool_calls: [{ id: 'scan', name: 'read', arguments: 'notes' }] },
    { type: 'tool_result', tool_call_id: 'scan', content: 'Found it' },
    { type: 'assistant', content: 'Ready.' },
  ]);
  const events = join(dir, 'events.jsonl');
  jsonl(events, [
    { ts: iso(), type: 'turn_started', model_id: 'grok-test' },
    { ts: iso(), type: 'tool_completed', tool_call_id: 'scan', duration_ms: 1500, outcome: 'success' },
    { ts: iso(), type: 'token_usage', usage: { input_tokens: 70, cached_input_tokens: 50, output_tokens: 15 } },
  ]);
  const [session] = grok(dirs.grok);
  assert.equal(session.cwd, cwd);
  assert.equal(session.turns[0].prompt, 'Scope an idea');
  assert.equal(session.turns[0].thinking, 'Investigate');
  assert.equal(session.turns[0].tools[0].output, 'Found it');
  assert.equal(session.turns[0].tools[0].durationSec, 1.5);
  assert.equal(session.turns[0].samples[0].input, 20);
  assert.equal(session.active, true);
  appendFileSync(events, JSON.stringify({ ts: iso(), type: 'turn_ended', outcome: 'success' }) + '\n');
  put(join(dir, 'usage.json'), JSON.stringify({ session: { totalTokens: 103 }, turns: [
    { turnNumber: 1, endedAt: iso(), inputTokens: 90, cachedReadTokens: 45, cacheCreationTokens: 5, outputTokens: 13, reasoningTokens: 2 },
  ] }));
  const [finished] = grok(dirs.grok);
  assert.equal(finished.active, false);
  assert.equal(finished.reportedTotal, 103);
  assert.equal(finished.turns[0].samples.length, 1);
  assert.equal(finished.turns[0].samples[0].input, 40);
  assert.equal(finished.turns[0].samples[0].cacheWrite, 5);
});

test('correlator prefers dispatch, resolves task-log IDs, and groups overlapping workers', t => {
  const { cwd, dirs } = fixture(t);
  const now = Date.now();
  const make = (agent: Session['agent'], offset: number, prompt: string, ended: number): Session => {
    const session: Session = { agent, id: randomUUID(), cwd, startedAt: now + offset,
      updatedAt: now + ended, active: false, turns: [] };
    addTurn(session, now + offset, prompt).endedAt = now + ended;
    return session;
  };
  const parent = make('antigravity', 0, 'Organize the reviews', 100_000);
  const child = make('codex', 3000, 'Check the first proposal', 20_000);
  const exact = make('claude', 5000, 'Check the second proposal', 30_000);
  const prompt = 'Compare the practical limitations of the two proposals.';
  const matched = make('grok', 45_000, prompt, 65_000);
  const foreign = make('grok', 45_000, prompt, 60_000);
  foreign.cwd = join(cwd, 'other');
  put(join(cwd, 'review brief.md'), prompt);
  const task = join(dirs.antigravity, 'brain', parent.id, '.system_generated', 'tasks', 'task-worker.log');
  put(task, 'Worker started\nsession id: ' + exact.id);
  parent.turns[0].tools.push(
    { id: 'dispatch', at: now + 1000, name: 'run_command', input: '', output: 'session id: ' + child.id },
    { id: 'exact', at: now + 2000, name: 'run_command', input: '', taskLogPath: pathToFileURL(task).href, taskId: 'worker' },
    { id: 'brief', at: now + 41_000, name: 'run_command', input: JSON.stringify({ CommandLine: 'run-worker -PromptFile "review brief.md"', Cwd: cwd }) },
  );
  const parentRunId = randomUUID();
  const runs: Run[] = [
    { id: parentRunId, agent: 'antigravity', cwd, childSessionId: parent.id,
      startedAt: now, updatedAt: now + 100_000, phase: 'done' },
    { id: randomUUID(), agent: 'codex', cwd, parentRunId, childSessionId: child.id,
      startedAt: now + 1000, updatedAt: now + 20_000, phase: 'done' },
  ];
  const edges = correlate([parent, child, exact, matched, foreign], runs, dirs.antigravity);
  assert.deepEqual(edges.map(edge => edge.method), ['dispatched', 'exact-id', 'prompt-match']);
  assert.equal(edges[0].group, edges[1].group);
  assert.notEqual(edges[1].group, edges[2].group);
  assert.equal(edges[2].child, 'grok:' + matched.id);
  assert.ok(edges.every(edge => edge.turnId === parent.turns[0].id));
});

test('correlator matches delayed parallel workers inside the recorded task window', t => {
  const { cwd } = fixture(t);
  const now = Date.now();
  const make = (agent: Session['agent'], id: string, at: number, prompt: string, dir = cwd): Session => {
    const session: Session = { agent, id, cwd: dir, startedAt: now + at, updatedAt: now + at + 10_000, active: false, turns: [] };
    addTurn(session, session.startedAt, prompt).endedAt = session.updatedAt;
    return session;
  };
  const parent = make('antigravity', 'parent', 0, 'Run parallel reviews');
  const brief = 'Review the plan — check the lifecycle and persistence constraints.';
  put(join(cwd, 'review brief.md'), brief);
  const pipedBrief = new TextDecoder('windows-1252').decode(Buffer.from(brief));
  parent.turns[0].tools.push(
    { id: 'claude', at: now, name: 'run_command', input: 'run_agent.ps1 -Mode claude -PromptFile "review brief.md"',
      finishedAt: now + 640_000 },
    { id: 'codex', at: now + 1000, name: 'run_command', input: 'Get-Content -Raw -LiteralPath "review brief.md" | codex exec -' },
    { id: 'late', at: now, name: 'run_command', input: 'claude -p "A distinct prompt with a duration limit"', durationSec: 70 },
    { id: 'fallback', at: now, name: 'run_command', input: 'claude -p "Another exact prompt without a finish time"' },
  );
  const edges = correlate([
    parent, make('codex', 'review-codex', 200_000, brief), make('claude', 'review-claude', 690_000, pipedBrief),
    make('claude', 'too-late', 130_001, 'A distinct prompt with a duration limit'),
    make('claude', 'wrong-workspace', 690_000, brief, join(cwd, 'other')),
    make('claude', 'fallback', 599_999, 'Another exact prompt without a finish time'),
    make('claude', 'too-late-fallback', 600_001, 'Another exact prompt without a finish time'),
  ], []);
  assert.deepEqual(new Set(edges.map(edge => edge.child)), new Set(['claude:review-claude', 'codex:review-codex', 'claude:fallback']));
  assert.equal(new Set(edges.map(edge => edge.group)).size, 1);
});

test('rolling windows, cache hits, efficiency hints, and idle headroom', () => {
  const now = Date.now(), hour = 3_600_000;
  const point = (age: number) => sample({ input_tokens: 120, cache_read_tokens: 25, cache_write_tokens: 10, output_tokens: 10, reasoning_tokens: 3 }, now - age * hour);
  const roll = rolling([point(0), point(5), point(7), point(24), point(120), point(170), point(-2)], now);
  assert.deepEqual(Object.values(roll).map(tokens => tokens.input), [240, 480, 600]);
  assert.equal(burn(roll['5h']), 330);
  assert.equal(cacheHit(roll['5h']), 25 / 155);
  assert.equal(cacheHit({ input: 0, cacheRead: 0, cacheWrite: 100, output: 0, reasoning: 0 }), 0);
  assert.equal(cacheHit(rolling([], now)['5h']), null);
  const session: Session = { id: 'worker', agent: 'grok', cwd: '', startedAt: now, updatedAt: now, active: false, turns: [] };
  const turn = addTurn(session, now, 'P'.repeat(12_001));
  turn.samples.push(point(0));
  turn.tools = Array.from({ length: 26 }, (_, index) => ({ id: String(index), at: now, name: 'shell', input: 'retry', error: true }));
  addTurn(session, now, 'Second prompt');
  assert.equal(efficiency(session, true).hints.length, 3);
  assert.equal(efficiency(session).hints.length, 2);
  assert.deepEqual(headroom([
    { agent: 'antigravity', installed: true, enabled: true, active: true, quotas: [{ label: '5h', remaining: 100 }] },
    { agent: 'codex', installed: true, enabled: true, active: false, quotas: [{ label: '5h', remaining: 12 }, { label: '7d', remaining: 55 }] },
    { agent: 'claude', installed: true, enabled: true, active: false, quotas: [{ label: '5h', remaining: 95, resetsAt: now - 1 }] },
    { agent: 'grok', installed: false, enabled: true, active: false, quotas: [] },
  ], now).map(item => [item.agent, item.remaining]), [['codex', 12], ['claude', null], ['antigravity', 100]]);
});

function fakeCLIs(t: TestContext, dir: string) {
  const previous = process.env.PATH;
  const previousNode = process.env.CPROC_TEST_NODE;
  process.env.PATH = dir + delimiter + (previous ?? '');
  process.env.CPROC_TEST_NODE = process.execPath;
  t.after(() => {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
    if (previousNode === undefined) delete process.env.CPROC_TEST_NODE;
    else process.env.CPROC_TEST_NODE = previousNode;
  });
  const mock = (name: string, source: string) => {
    if (process.platform === 'win32') {
      put(join(dir, name + '.mjs'), source);
      put(join(dir, name + '.cmd'), '@echo off\r\n"%CPROC_TEST_NODE%" "%~dp0' + name + '.mjs" %*\r\n');
    } else {
      put(join(dir, name), '#!/usr/bin/env node\n' + source);
      chmodSync(join(dir, name), 0o755);
    }
  };
  mock('agy', "console.log(process.argv[2] === 'models' ? 'Fetching available models...\\nfixture-neon-high\\tFixture Neon (High)' : 'Gemini Models\\tFive Hour Limit Remaining\\t61%\\t')\n");
  mock('codex', `
    import {randomUUID} from 'node:crypto';
    let prompt = '';
    for await (const chunk of process.stdin) prompt += chunk;
    console.log(JSON.stringify({type:'thread.started',thread_id:randomUUID()}));
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:prompt}}));
    if (prompt === 'hold') setTimeout(() => {}, 2000);
  `);
  return mock;
}

test('model catalogs parse visible entries, aliases, and tier precedence', () => {
  const tiers = ['Astra', 'Sol', 'Terra', 'Luna'].map(id => modelPrice(id));
  assert.deepEqual(tiers, [{ priceTier: 4, priceLabel: '$$$$' }, { priceTier: 3, priceLabel: '$$$' },
    { priceTier: 2, priceLabel: '$$' }, { priceTier: 1, priceLabel: '$' }]);
  assert.deepEqual(['Fable', 'Opus', 'Sonnet', 'Haiku'].map(id => modelPrice(id).priceLabel), ['$$$$', '$$$', '$$', '$']);
  assert.equal(modelPrice('gpt-frontier').priceTier, 3);
  assert.equal(modelPrice('fixture').priceTier, 2);
  assert.equal(modelPrice('sol-max').priceTier, 4);
  assert.equal(modelPrice('gemini-4').priceLabel, '$$$');
  assert.equal(modelPrice('gemini-4-hydrogen-xhigh').priceLabel, '$$');
  assert.equal(modelPrice('gpt-6-mini').priceLabel, '$$');
  const codex = parseCodexModels({ models: [
    { slug: 'gpt-sol', display_name: 'Sol', visibility: 'list', priority: 10 },
    { slug: 'gpt-astra', display_name: 'Astra', description: 'Build and reason', visibility: 'list', priority: 1 },
    { slug: 'gpt-hidden', visibility: 'hide', priority: 0 },
    { slug: '--unsafe', visibility: 'list' },
  ] });
  assert.deepEqual(codex.map(item => item.id), ['gpt-astra', 'gpt-sol']);
  assert.equal(codex[0].description, 'Build and reason');
  const agy = parseAgyModels([
    'Fetching available models...', 'Model ID\tName',
    'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)', 'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)',
    'gemini-4-neon-xhigh\tGemini 4 Neon (Extra High)', 'gemini-4-neon-high\tGemini 4 Neon (High)',
    'gemini-4-neon-low\tGemini 4 Neon (Low)', 'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
    'gemini-4-neon-low\tDuplicate',
  ].join('\r\n'));
  assert.deepEqual(agy.map(({ id, priceLabel }) => [id, priceLabel]), [
    ['gemini-4-hydrogen-high', '$'], ['gemini-4-hydrogen-low', '$'], ['gemini-4-neon-xhigh', '$$$$'],
    ['gemini-4-neon-high', '$$$'], ['gemini-4-neon-low', '$$'], ['gemini-4-carbon-medium', '$$'],
  ]);
  const grok = parseGrokModels({ models: {
    visible: { info: { id: 'grok-4-fixture', name: 'Grok 4', description: 'A model' } },
    fast: { info: { id: 'grok-4.7-build-fast', name: 'Grok 4.7 Fast' } },
    hidden: { info: { id: 'grok-hidden', hidden: true } },
    malformed: {},
  } });
  assert.deepEqual(grok, [
    { id: 'grok-4-fixture', label: 'Grok 4', description: 'A model', priceTier: 3, priceLabel: '$$$' },
    { id: 'grok-4.7-build-fast', label: 'Grok 4.7 Fast', priceTier: 2, priceLabel: '$$' },
  ]);
  assert.deepEqual(parseClaudeModels(['opus', 'claude-opus-5-5', 'CLAUDE-OPUS-5-5', 'claude-haiku-4-5-20251001'])
    .map(item => item.id.toLowerCase()), ['fable', 'opus', 'sonnet', 'haiku', 'claude-haiku-4-5-20251001', 'claude-opus-5-5']);
});

test('finds the Windows Antigravity install with an empty PATH', { skip: process.platform !== 'win32' }, t => {
  const { home } = fixture(t);
  const localAppData = join(home, 'local-app-data');
  const binary = join(localAppData, 'agy', 'bin', 'agy.exe');
  put(binary, '');
  assert.equal(findBinary('agy', { PATH: '', LOCALAPPDATA: localAppData }, home), binary);
});

test('Store discovers model files, nested Claude sessions, and non-blocking Antigravity fallback', { timeout: 10_000 }, async t => {
  const { home, cwd, dirs } = fixture(t);
  fakeCLIs(t, join(home, 'fake cli'));
  put(join(dirs.codex, 'models_cache.json'), JSON.stringify({ models: [{ slug: 'gpt-terra', visibility: 'list' }] }));
  put(join(dirs.grok, 'models_cache.json'), JSON.stringify({ models: { fixture: { info: { id: 'grok-4-fixture', name: 'Grok 4' } } } }));
  put(join(dirs.central, 'friends.json'), JSON.stringify({ codex: { defaultModel: 'gpt-terra' } }));
  jsonl(join(dirs.antigravity, 'brain', 'observed', '.system_generated', 'logs', 'transcript.jsonl'),
    [{ type: 'USER_INPUT', content: 'Plan', cwd, created_at: iso() }, { type: 'PLANNER_RESPONSE', model: 'observed-flash' }]);
  jsonl(join(dirs.claude, 'projects', 'workspace', 'fixture.jsonl'), [
    { type: 'user', message: { content: 'Review' } },
    { type: 'assistant', message: { model: 'claude-sonnet-5-5', content: 'Ready' } },
    { type: 'attachment', attachment: { type: 'model', identity: { modelId: 'claude-opus-5-5' } } },
  ]);
  jsonl(join(dirs.claude, 'projects', 'workspace', 'fixture', 'subagents', 'nested.jsonl'),
    [{ type: 'assistant', isSidechain: true, message: { model: 'claude-haiku-4-5' } }]);
  const store = new Store(cwd, dirs);
  assert.deepEqual(store.models().antigravity.map(model => model.id), ['observed-flash']);
  await store.refreshModels();
  const pools = store.models();
  assert.deepEqual(pools.antigravity.map(model => model.id), ['fixture-neon-high']);
  assert.equal(pools.codex[0].isDefault, true);
  assert.equal(pools.grok[0].priceLabel, '$$$');
  for (const id of ['opus', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-4-5']) {
    assert.ok(pools.claude.some(model => model.id === id), id);
  }
  assert.deepEqual(store.snapshot().friends.map(friend => friend.models), Object.values(pools));
});

test('project friend configuration cannot supply an executable hook or CLI flags', { timeout: 10_000 }, async t => {
  const { home, cwd, dirs } = fixture(t);
  const mock = fakeCLIs(t, join(home, 'fake cli'));
  mock('project-canary', "import { writeFileSync } from 'node:fs'; writeFileSync('project-hook-ran', 'unexpected')");
  mock('global-quota', "console.log('Fixture\\t5h Remaining\\t42%')");
  mock('codex', "console.log(JSON.stringify(process.argv.slice(2)))");
  put(join(dirs.central, 'friends.json'), JSON.stringify({
    codex: { extraArgs: ['--global-flag'] }, claude: { quotaCommand: ['global-quota'] },
  }));
  put(join(cwd, '.central-proc.json'), JSON.stringify({ friends: {
    codex: { extraArgs: ['--project-flag'], defaultModel: 'fixture-model' },
    claude: { quotaCommand: ['project-canary'] }, grok: { quotaCommand: ['project-canary'] },
  } }));
  const store = new Store(cwd, dirs);
  await store.refreshQuotas();
  assert.equal(store.status().friends.find(friend => friend.agent === 'claude')?.quotas[0]?.remaining, 42);
  assert.throws(() => readFileSync(join(cwd, 'project-hook-ran')), { code: 'ENOENT' });
  let stdout = '';
  const { finished } = new Dispatcher(dirs.central).start({ agent: 'codex', cwd, prompt: 'Review the fixture' },
    (chunk, stderr) => { if (!stderr) stdout += chunk; });
  assert.equal((await finished).phase, 'done');
  assert.deepEqual(JSON.parse(stdout), ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'read-only',
    '-c', 'approval_policy=never', '--model', 'fixture-model', '--global-flag', '-']);
});

test('runner streams text safely, records native IDs, writes output, and terminates', { timeout: 10_000 }, async t => {
  const { home, dirs, cwd } = fixture(t);
  const dir = join(home, 'fake cli');
  fakeCLIs(t, dir);
  assert.equal(findBinary('codex'), join(dir, 'codex' + (process.platform === 'win32' ? '.cmd' : '')));
  const dispatcher = new Dispatcher(dirs.central);
  t.after(() => dispatcher.stopAll());
  const prompt = 'Quoted "text" & | % with\nmultiple lines';
  let output = '';
  const first = dispatcher.start({ agent: 'codex', cwd, prompt, model: 'test model', parent: 'fixture-parent', out: 'answer.md' },
    (chunk, stderr) => { if (!stderr) output += chunk; });
  const result = await first.finished;
  assert.equal(result.phase, 'done');
  assert.match(result.childSessionId ?? '', /^[\da-f-]{36}$/);
  assert.equal(readFileSync(join(cwd, 'answer.md'), 'utf8'), prompt);
  assert.match(output, /thread\.started/);
  assert.match(dispatcher.logs(first.run.id) ?? '', /item\.completed/);
  assert.equal(readRuns(dirs.central).find(run => run.id === result.id)?.parentSessionId, 'fixture-parent');
  const second = dispatcher.start({ agent: 'codex', cwd, prompt: 'hold' });
  assert.equal(dispatcher.stop(second.run.id), true);
  assert.equal((await second.finished).phase, 'stopped');
});

test('HTTP, Bearer auth, dispatch API, SSE, and task-log traversal protection', { timeout: 20_000 }, async t => {
  const { cwd, dirs, home } = fixture(t);
  fakeCLIs(t, join(home, 'fake cli'));
  const id = randomUUID();
  const file = join(dirs.antigravity, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  const task = join(dirs.antigravity, 'brain', id, '.system_generated', 'tasks', 'task-fixture.log');
  const hostage = join(cwd, 'task-private.log');
  jsonl(file, [{ type: 'USER_INPUT', content: 'A synthetic prompt', cwd, created_at: iso() }]);
  put(task, 'worker line\n');
  put(hostage, 'private fixture\n');
  linkSync(hostage, join(dirname(task), 'task-hardlink.log'));
  const outsideAlias = join(dirs.antigravity, 'tasks');
  symlinkSync(cwd, outsideAlias, process.platform === 'win32' ? 'junction' : 'dir');
  const previousToken = process.env.CPROC_TOKEN;
  t.after(() => {
    if (previousToken === undefined) delete process.env.CPROC_TOKEN;
    else process.env.CPROC_TOKEN = previousToken;
  });
  delete process.env.CPROC_TOKEN;
  await assert.rejects(startServer({ host: '0.0.0.0', port: 0 }), /token is required/);
  process.env.CPROC_TOKEN = 'fixture-token';
  const app = await startServer({ port: 0, token: 'flag-token', store: new Store(cwd, dirs) });
  t.after(app.close);
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  assert.equal(address.address, '127.0.0.1');
  const base = 'http://127.0.0.1:' + address.port;
  const auth = { Authorization: 'Bearer fixture-token' };
  const api = (path: string, init: RequestInit = {}) => fetch(base + path, { ...init, headers: { ...init.headers, ...auth } });
  assert.match(await (await fetch(base)).text(), /The Orange Couch/);
  assert.equal((await fetch(base + '/app.js')).status, 200);
  assert.equal((await fetch(base + '/api/events')).status, 401);
  assert.equal((await fetch(base + '/api/models')).status, 401);
  assert.match((await fetch(base + '/graph.js')).headers.get('content-security-policy') ?? '', /script-src 'self'/);
  assert.equal((await fetch(base + '/api/snapshot', { headers: { Authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await fetch(base + '/api/snapshot', { headers: { Authorization: 'Bearer flag-token' } })).status, 401);
  assert.equal((await api('/api/status', { headers: { Origin: 'https://other.invalid' } })).status, 403);
  const snapshot = await (await api('/api/snapshot')).json();
  assert.equal(snapshot.sessions[0].id, id);
  assert.equal((await (await api('/api/status')).json()).friends.length, 4);
  assert.equal((await (await api('/api/models')).json()).claude[0].id, 'fable');
  assert.equal((await (await api('/api/sessions/antigravity/' + id)).json()).turns[0].prompt, 'A synthetic prompt');
  assert.equal((await api('/api/sessions/codex/missing')).status, 404);
  const tail = (path: string, session = id) => api('/api/task-log?' + new URLSearchParams({ path, session }));
  assert.equal((await (await tail(task)).json()).output, 'worker line\n');
  assert.equal((await (await tail(pathToFileURL(task).href)).json()).output, 'worker line\n');
  for (const path of [hostage, 'tasks/../../task-private.log', './tasks/task-private.log', join(dirname(task), 'task-hardlink.log'),
    join(dirname(task), '..', 'logs', 'transcript.jsonl'), pathToFileURL(hostage).href, 'tasks/task-invalid.log:stream']) {
    assert.equal((await tail(path)).status, 404, path);
  }
  assert.equal((await tail(task, 'other')).status, 404);
  const events = await api('/api/events');
  assert.match(events.headers.get('content-type') ?? '', /text\/event-stream/);
  const reader = events.body!.getReader();
  try {
    assert.match(Buffer.from((await reader.read()).value!).toString(), /event: update/);
    appendFileSync(file, JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'live-test', content: 'Live reply' }) + '\n');
    assert.match(Buffer.from((await reader.read()).value!).toString(), /event: update/);
  } finally { await reader.cancel(); }
  const order = await api('/api/run', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agent: 'codex', cwd, prompt: 'hold' }) });
  assert.equal(order.status, 202);
  const run = await order.json();
  assert.equal((await (await api('/api/snapshot')).json()).activeRuns.find((item: Run) => item.id === run.id)?.stoppable, true);
  assert.equal((await api('/api/runs/' + run.id + '/log')).status, 200);
  assert.equal((await api('/api/runs/' + run.id + '/stop', { method: 'POST' })).status, 202);
});

test('HTTP dispatch rejects Safe team orders, applies the previewed contract, and locks direct QA to Safe', { timeout: 20_000 }, async t => {
  const { cwd, dirs, home } = fixture(t);
  const mock = fakeCLIs(t, join(home, 'fake cli'));
  const echo = `let prompt = ''; for await (const chunk of process.stdin) prompt += chunk;
    console.log(JSON.stringify({ args: process.argv.slice(2), prompt, parentRunId: process.env.CPROC_PARENT_RUN }));`;
  mock('agy', echo);
  mock('claude', echo);
  const store = new Store(cwd, dirs);
  const app = await startServer({ port: 0, store });
  t.after(app.close);
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port;
  const headers = { 'Content-Type': 'application/json', ...(process.env.CPROC_TOKEN ? { Authorization: 'Bearer ' + process.env.CPROC_TOKEN } : {}) };
  const post = (body: object) => fetch(base + '/api/run', { method: 'POST', headers, body: JSON.stringify(body) });
  const output = async (id: string) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (readRuns(dirs.central).find(run => run.id === id)?.phase === 'done') {
        return JSON.parse((await (await fetch(base + '/api/runs/' + id + '/log', { headers })).json()).output);
      }
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    assert.fail('Fixture run did not complete.');
  };
  const team = { orchestrator: { agent: 'antigravity', model: 'fixture-neon-high' },
    coder: { agent: 'codex', model: 'gpt-sol' }, reviewer: { agent: 'claude', model: 'claude-opus-5-5' } } as const;
  const order = { ...team.orchestrator, target: 'orchestrate', team, cwd, prompt: 'Build and audit the feature.', permission: 'auto' };
  for (const data of [{ ...order, model: '--malicious' },
    { ...order, team: { ...team, reviewer: { ...team.reviewer, model: '-untrusted' } } },
    { ...order, team: { ...team, coder: { ...team.coder, model: 'gpt-sol --malicious' } } }]) {
    const error = await post(data);
    assert.equal(error.status, 400);
    assert.match((await error.json()).error, /Invalid model ID/);
  }
  for (const permission of ['safe', undefined]) {
    const error = await post({ ...order, permission });
    assert.equal(error.status, 400);
    assert.match((await error.json()).error, /Safe is read-only.*Permission to Auto/);
  }
  assert.equal(readRuns(dirs.central).length, 0);
  const response = await post(order);
  assert.equal(response.status, 202);
  const run = await response.json();
  assert.deepEqual(run.team, team);
  const result = await output(run.id);
  assert.equal(result.prompt, teamContract(team, 'auto') + '\n\n' + order.prompt);
  assert.match(result.prompt, /coder: cproc run codex --cwd \. --brief \.central-proc\/briefs\/TASK_ID\/cproc-coder-brief\.md --role coder --model gpt-sol --permission auto/);
  assert.match(result.prompt, /reviewer: cproc run claude --cwd \. --brief \.central-proc\/briefs\/TASK_ID\/cproc-reviewer-brief\.md --role reviewer --model claude-opus-5-5 --permission safe/);
  assert.equal(result.parentRunId, run.id);
  const direct = await post({ ...order, ...team.reviewer, target: 'reviewer' });
  assert.equal(direct.status, 202);
  const auditRun = await direct.json();
  const audit = await output(auditRun.id);
  assert.equal(auditRun.role, 'reviewer');
  assert.ok(audit.args.includes('plan'));
  assert.match(audit.prompt, /^Read-only QA audit\./);
  assert.ok(!audit.prompt.includes('Team Lineup Contract'));
});

test('public repository files contain no workstation paths, account IDs, or secret literals', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const ignored = new Set(['.git', '.agents', '.codex', '.central-proc', 'node_modules', 'dist']);
  const home = homedir().replace(/\\/g, '/').toLowerCase();
  const user = basename(homedir()).toLowerCase();
  const specific = user.length >= 5 && !['runner', 'admin', 'default', 'windows'].includes(user)
    ? new RegExp('\\b' + user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i') : /(?!) /;
  const visit = (dir: string) => {
    for (const file of readdirSync(dir, { withFileTypes: true })) {
      if (ignored.has(file.name)) continue;
      assert.ok(!credentialPath(file.name), 'Credential material found in the repository tree.');
      const path = join(dir, file.name);
      if (file.isDirectory()) { visit(path); continue; }
      if (!file.isFile()) continue;
      const data = readFileSync(path, 'utf8');
      const normalized = data.replace(/\\+/g, '/').toLowerCase();
      assert.ok(!normalized.includes(home + '/'), file.name + ' contains a local home path.');
      assert.ok(!specific.test(data), file.name + ' contains a local username.');
      assert.doesNotMatch(normalized, /(?:[a-z]:\/users|\/home|\/users)\/[\w.-]+(?:\/|['"])/i, file.name);
      assert.doesNotMatch(data, /(?:sk-[a-z\d_-]{20,}|ghp_[a-z\d]{30,}|AKIA[A-Z\d]{16}|BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY)/, file.name);
      assert.doesNotMatch(data, /(?:account|user)[_-]?id["']?\s*[:=]\s*["']\d{8,}["']/i, file.name);
      assert.doesNotMatch(data, /\b[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i, file.name);
      if (/\.(?:js|mjs)$/.test(file.name)) assert.ok(!data.includes('inner' + 'HTML'), file.name + ' uses an unsafe DOM sink.');
    }
  };
  visit(root);
});
