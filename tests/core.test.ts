import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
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
import { handoffDigest, ProjectHandoffs } from '../src/handoffs.ts';
import { parseAgyModels, parseClaudeModels, parseCodexModels, parseGrokModels } from '../src/models.ts';
import { estimateCost, pricedWindows, ratesFor, sessionPricing } from '../src/pricing.ts';
import { presets } from '../src/presets.ts';
import { startServer } from '../src/server.ts';
import { heuristicTitle, readSettings, TitleBook } from '../src/titles.ts';
import type { Run, Session } from '../src/types.ts';
import { credentialPath, readJsonl } from '../src/utils/jsonl.ts';
import { addTurn, sample } from '../src/utils/text.ts';
import { modelPrice, teamContract } from '../web/shared.js';
import { storyGraph } from '../web/graph.js';

function fixture(t: TestContext) {
  const tmp = realpathSync(tmpdir());
  const home = mkdtempSync(join(tmp, 'cproc-fixture-'));
  const beforeRemove: (() => Promise<void>)[] = [];
  t.after(async () => {
    for (const close of beforeRemove) await close();
    assert.equal(dirname(realpathSync(home)), tmp);
    assert.match(basename(home), /^cproc-fixture-/);
    rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  const dirs = roots(home, {});
  const cwd = join(home, 'sample-workspace');
  mkdirSync(cwd);
  return { home, dirs, cwd, beforeRemove };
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
  global.grok.enabled = false;
  put(join(dirs.central, 'friends.json'), JSON.stringify(global));
  put(join(cwd, '.central-proc.json'), JSON.stringify({ friends: { codex: { isOrchestrator: true, role: 'Planner' },
    grok: { enabled: true, isOrchestrator: true } } }));
  const merged = friends(dirs.central, cwd);
  assert.equal(merged.codex.defaultModel, 'builder-test');
  assert.equal(merged.codex.role, 'Planner');
  assert.deepEqual(merged.codex.extraArgs, ['--color', 'never']);
  assert.equal(merged.antigravity.isOrchestrator, false);
  assert.equal(merged.grok.enabled, false);
  assert.equal(merged.grok.isOrchestrator, false);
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

test('correlator distinguishes Codex -c from -C and scans past non-agent commands', t => {
  const { cwd, home } = fixture(t);
  const other = join(home, 'target workspace');
  const now = Date.now();
  const commands = [
    'codex exec -c model_reasoning_effort=high -C "' + other + '"',
    'git -C "' + other + '" status && codex exec -C "' + other + '"',
    'git -C "' + other + '" status && codex exec -c model_reasoning_effort=high',
    'git -C "' + cwd + '" status && codex exec --CWD "' + other + '"',
  ];
  const parent: Session = { agent: 'antigravity', id: 'parent', cwd, startedAt: now, updatedAt: now, active: true, turns: [] };
  const turn = addTurn(parent, now, 'Delegate across workspaces');
  const workers = commands.map((command, index) => {
    const prompt = 'Investigate the worker regression in case ' + index;
    const worker: Session = { agent: 'codex', id: 'worker-' + index, cwd: other,
      startedAt: now + 100, updatedAt: now + 200, active: false, turns: [] };
    addTurn(worker, worker.startedAt, prompt);
    turn.tools.push({ id: worker.id, at: now, name: 'run_command', input: command + ' "' + prompt + '"' });
    return worker;
  });
  assert.deepEqual(correlate([parent, ...workers], []).map(edge => [edge.child, edge.method]),
    workers.map(worker => ['codex:' + worker.id, 'prompt-match']));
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
  put(join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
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
  const { cwd, dirs, home, beforeRemove } = fixture(t);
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
  beforeRemove.push(app.close);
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
  // agy takes its prompt attached to -p (agy 1.5.26 rejects a bare -p and reads no stdin prompt).
  const agyEcho = `const args = process.argv.slice(2); const flag = args.find(arg => arg.startsWith('-p='));
    console.log(JSON.stringify({ args, prompt: flag ? flag.slice(3) : '', parentRunId: process.env.CPROC_PARENT_RUN }));`;
  mock('agy', agyEcho);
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

const cliEntry = fileURLToPath(new URL('../bin/central-proc.mjs', import.meta.url));
const exec = promisify(execFile);

test('Friends API shares dispatch protections, saves global profiles and broadcasts changes', { timeout: 20_000 }, async t => {
  const { cwd, dirs, home, beforeRemove } = fixture(t);
  fakeCLIs(t, join(home, 'fake cli'));
  const token = process.env.CPROC_TOKEN || randomUUID();
  const app = await startServer({ port: 0, token, store: new Store(cwd, dirs) });
  beforeRemove.push(app.close);
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port;
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const friend = { id: 'my-agent', displayName: 'Mocha Agent', role: 'coder', color: '#774433',
    cli: { command: 'codex', args: ['--print'], modelFlag: '--model', models: ['sonnet', 'gpt-sol'] } };
  const mutate = (body: string | object, overrides = {}, path = '/api/friends', method = 'POST') => fetch(base + path, {
    method, headers: { ...headers, ...overrides }, body: typeof body === 'string' ? body || undefined : JSON.stringify(body),
  });
  const get = async (path: string) => (await fetch(base + path, { headers })).json();
  const presets = await get('/api/presets');
  assert.deepEqual(presets.map((preset: { id: string }) => preset.id), ['omp', 'pi', 'junie', 'opencode', 'gemini-cli', 'aider', 'custom']);
  assert.equal(presets.find((preset: { id: string }) => preset.id === 'aider').cli.promptFlag, '--message');
  const notCreated = [
    [friend, { Authorization: 'Bearer wrong' }, 401],
    [friend, { Origin: 'https://unexpected.invalid' }, 403],
    [friend, { 'Content-Type': 'text/plain' }, 400],
  ] as const;
  for (const [data, overrides, status] of notCreated) assert.equal((await mutate(data, overrides)).status, status);
  const badHost = (method: string, path: string) => new Promise<number | undefined>((resolve, reject) => {
    const req = httpRequest(base + path, { method, headers: { ...headers, Host: 'unexpected.invalid' } }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    req.on('error', reject);
    req.end(method === 'POST' ? JSON.stringify(friend) : undefined);
  });
  assert.equal(await badHost('POST', '/api/friends'), 403);
  for (const id of ['_hidden', '../outside', 'bad.id', 'Upper', 'constructor', 'prototype', '__proto__', 'x'.repeat(33)]) {
    assert.equal((await mutate({ ...friend, id })).status, 400, id);
  }
  for (const bad of [
    { ...friend, color: 'hotpink' }, { ...friend, enabled: 'false' }, { ...friend, command: 'codex' },
    { ...friend, cli: { command: './tool' } }, { ...friend, cli: { command: 'tool && command' } },
    { ...friend, cli: { command: 'tool', args: ['a; b'] } }, { ...friend, cli: { command: 'tool', safeArgs: ['%PATH%'] } },
    { ...friend, cli: { command: 'tool', promptMode: 'flag' } }, { ...friend, cli: { command: 'tool', resumeFlag: '--resume -x' } },
    { ...friend, cli: { command: 'tool', sessionsDir: 'relative-dir' } }, { ...friend, extraArgs: ['hello|world'] },
    { ...friend, quotaCommand: ['tool', 'a && b'] }, { ...friend, cli: { command: 'tool', models: ['--malformed'] } },
    '{"id":"my-agent","cli":{"command":"tool","__proto__":{"polluted":true}}}',
    '{"id":"my-agent","cli":{"command":"tool"},"constructor":{"prototype":{"polluted":true}}}',
  ]) assert.equal((await mutate(bad)).status, 400, JSON.stringify(bad));
  assert.equal(Object.hasOwn(Object.prototype, 'polluted'), false);
  assert.equal((await mutate({ id: 'codex', cli: { command: 'replacement' } })).status, 400);
  assert.equal((await get('/api/snapshot')).friends.length, 4);

  const events = await fetch(base + '/api/events', { headers, signal: AbortSignal.timeout(6000) });
  const reader = events.body!.getReader();
  try {
    await reader.read();
    assert.equal((await mutate(friend)).status, 200);
    const change = Buffer.from((await reader.read()).value!).toString();
    assert.match(change, /event: update/);
  } finally { await reader.cancel(); }
  const snapshot = await get('/api/snapshot');
  const mo = snapshot.friends.find((row: { agent: string }) => row.agent === friend.id);
  assert.equal(mo.displayName, friend.displayName);
  assert.equal(mo.installed, true);
  assert.equal(mo.supportsResume, false);
  assert.deepEqual(mo.models.map((model: { id: string; priceLabel: string }) => [model.id, model.priceLabel]), [['sonnet', '$$'], ['gpt-sol', '$$$']]);
  assert.deepEqual(snapshot.friends.slice(0, 4).map((row: { supportsResume: boolean }) => row.supportsResume), [true, true, true, false]);
  assert.equal((await mutate({ id: friend.id, displayName: 'Mocha', defaultModel: 'sonnet', enabled: false })).status, 200);
  const saved = JSON.parse(readFileSync(join(dirs.central, 'friends.json'), 'utf8'));
  assert.equal(saved[friend.id].displayName, 'Mocha');
  assert.deepEqual(saved[friend.id].cli, friend.cli);
  assert.equal(saved[friend.id].enabled, false);
  const memberPath = '/api/friends/' + friend.id;
  for (const [, overrides, status] of notCreated) {
    assert.equal((await mutate('', overrides, memberPath, 'DELETE')).status, status);
  }
  assert.equal(await badHost('DELETE', memberPath), 403);
  assert.equal((await mutate('', {}, '/api/friends/%5f%5fproto%5f%5f', 'DELETE')).status, 400);
  assert.equal((await mutate('', {}, '/api/friends/codex', 'DELETE')).status, 400);
  assert.equal((await mutate({ id: 'codex', enabled: false })).status, 200);
  assert.equal((await get('/api/snapshot')).friends.find((row: { agent: string }) => row.agent === 'codex').enabled, false);
  assert.equal((await mutate('', {}, memberPath, 'DELETE')).status, 200);
  assert.equal((await mutate('', {}, memberPath, 'DELETE')).status, 404);
  assert.equal((await get('/api/snapshot')).friends.length, 4);
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(join(dirs.central, 'friends.json'), 'utf8')), friend.id), false);
});

test('custom CLI and dashboard orders share recorded sessions, context continuation and native resume', { timeout: 25_000 }, async t => {
  const { cwd, dirs, home, beforeRemove } = fixture(t);
  const mock = fakeCLIs(t, join(home, 'fake cli'));
  const script = [
    'const args = process.argv.slice(2);',
    'const after = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;',
    'let prompt = after("--message") || "";',
    'for await (const chunk of process.stdin) prompt += chunk;',
    'if (args.includes("--native") && !prompt.includes("without native ID")) console.log(JSON.stringify({ type: "session.started", session_id: "native-thread" }));',
    'const response = JSON.stringify({ prompt, args, cwd: process.cwd(), resume: after("--resume") });',
    'if (args.includes("--native")) console.log(JSON.stringify({ type: "result", result: response, usage: { input_tokens: 20, output_tokens: 5 } }));',
    'else console.log(response);',
    'if (args.includes("--hold")) setTimeout(() => {}, 2600);',
  ].join('\n');
  mock('mocha-cli', script);
  const scriptPath = join(home, 'mock-agent.mjs');
  put(scriptPath, script);
  const logs = join(home, 'vendor-jsonl');
  jsonl(join(logs, 'nested', 'session.jsonl'), [
    { type: 'session', id: 'passive-session', cwd, timestamp: iso(Date.now() - 10_000) },
    { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'Passive question' }] } },
    { type: 'message', message: { role: 'assistant', content: 'Passive response', model: 'gemini-flash' } },
  ]);
  const global = {
    'my-agent': { cli: { command: 'mocha-cli', args: ['--print'], cwdFlag: '--cwd', safeArgs: ['--safe'],
      autoArgs: ['--hold'], modelFlag: '--model', sessionsDir: logs, models: ['gpt-sol'] }, extraArgs: ['--trusted'], quotaCommand: ['agy', 'usage'] },
    native: { cli: { command: process.execPath, args: [scriptPath, '--native'], promptMode: 'flag', promptFlag: '--message',
      resumeFlag: '--resume', safeArgs: ['--safe'] } },
    unsafe: { cli: { command: 'mocha-cli' } },
  };
  put(join(dirs.central, 'friends.json'), JSON.stringify(global));
  put(join(cwd, '.central-proc.json'), JSON.stringify({ friends: {
    'my-agent': { cli: { command: 'hostile', args: ['--untrusted'] }, command: 'hostile',
      extraArgs: ['--untrusted'], quotaCommand: ['hostile'], displayName: 'Workspace Mocha', defaultModel: 'gpt-sol' },
    'project-only': { cli: { command: 'mocha-cli' }, displayName: 'Project entry' },
  } }));
  const configured = friends(dirs.central, cwd);
  assert.equal(configured['project-only'], undefined);
  assert.equal(configured['my-agent'].cli?.command, 'mocha-cli');
  assert.deepEqual(configured['my-agent'].quotaCommand, ['agy', 'usage']);
  assert.equal(configured['my-agent'].displayName, 'Workspace Mocha');

  const env = { ...process.env, CENTRAL_PROC_DIR: dirs.central, CENTRAL_PROC_ANTIGRAVITY_DIR: dirs.antigravity,
    CENTRAL_PROC_CODEX_DIR: dirs.codex, CENTRAL_PROC_CLAUDE_DIR: dirs.claude, CENTRAL_PROC_GROK_DIR: dirs.grok };
  const cli = (...args: string[]) => exec(process.execPath, [cliEntry, ...args], { cwd, env, timeout: 6000, windowsHide: true });
  const goal = 'Investigate the flaky fixture. ' + 'Opening detail '.repeat(130);
  const cliResult = JSON.parse((await cli('run', 'my-agent', '--prompt', goal)).stdout);
  assert.equal(cliResult.prompt, goal);
  assert.equal(cliResult.cwd, cwd);
  assert.deepEqual(cliResult.args, ['--print', '--safe', '--trusted', '--cwd', cwd, '--model', 'gpt-sol']);
  await assert.rejects(cli('run', 'project-only', '--prompt', 'Hello'), /Unknown friend/);

  const token = process.env.CPROC_TOKEN || randomUUID();
  const store = new Store(cwd, dirs);
  const app = await startServer({ port: 0, token, store });
  beforeRemove.push(app.close);
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port;
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const get = async (path: string) => {
    const response = await fetch(base + path, { headers });
    assert.equal(response.status, 200, path);
    return response.json();
  };
  const order = async (input: object, status = 202) => {
    const response = await fetch(base + '/api/run', { method: 'POST', headers, body: JSON.stringify({ cwd, ...input }) });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  };
  const detail = (agent: string, id: string) => get('/api/sessions/' + agent + '/' + encodeURIComponent(id));
  async function until<T>(check: () => Promise<T>, ready: (value: T) => boolean) {
    const end = Date.now() + 4500;
    do {
      const value = await check();
      if (ready(value)) return value;
      await new Promise(resolve => setTimeout(resolve, 70));
    } while (Date.now() < end);
    assert.fail('Session did not reach the expected state.');
  }
  const fromCli = readRuns(dirs.central).find(run => run.agent === 'my-agent')!;
  const initial = await get('/api/snapshot');
  assert.ok(initial.sessions.some((session: Session) => session.agent === 'my-agent' && session.id === fromCli.childSessionId));
  assert.equal((await detail('my-agent', 'passive-session')).turns[0].response, 'Passive response');
  const original = await detail('my-agent', fromCli.childSessionId!);
  assert.equal(original.turns[0].prompt, goal);
  assert.equal(JSON.parse(original.turns[0].response).prompt, goal);
  assert.ok(initial.friends.find((row: { agent: string }) => row.agent === 'native').supportsResume);

  const live = await order({ agent: 'my-agent', prompt: 'Dashboard order', permission: 'auto' });
  const active = await get('/api/snapshot');
  assert.ok(active.sessions.some((session: Session) => session.id === live.childSessionId && session.active));
  assert.equal((await detail('my-agent', live.childSessionId)).turns[0].prompt, 'Dashboard order');
  const progress = await until(() => detail('my-agent', live.childSessionId), row => row.active && row.turns[0].response !== '');
  assert.ok(JSON.parse(progress.turns[0].response).args.includes('--hold'));
  assert.match((await get('/api/runs/' + live.id + '/log')).output, /Dashboard order/);

  const context = await order({ agent: 'my-agent', resume: original.id, prompt: 'What should change?' });
  assert.equal(context.continuation, 'context');
  assert.equal(context.continuedFrom, 'my-agent:' + original.id);
  assert.equal(context.parentSessionId, undefined);
  assert.notEqual(context.childSessionId, original.id);
  const fresh = await until(() => detail('my-agent', context.childSessionId), row => !row.active && !!row.turns[0].response);
  assert.equal(fresh.turns[0].prompt, 'What should change?');
  const continued = JSON.parse(fresh.turns[0].response);
  assert.match(continued.prompt, /Previous session context.*Opening goal: Investigate the flaky fixture/);
  assert.match(continued.prompt, /Latest response: .*New request: What should change\?$/);
  assert.ok(continued.prompt.indexOf('New request:') < 1500);
  assert.ok(!continued.args.includes('--resume'));
  assert.equal(fresh.continuedFrom, 'my-agent:' + original.id);
  assert.ok(!(await get('/api/snapshot')).delegates.some((edge: { parent: string; child: string }) =>
    edge.parent === 'my-agent:' + original.id && edge.child === 'my-agent:' + fresh.id));
  await order({ agent: 'my-agent', resume: 'unknown-session', prompt: 'Fail' }, 400);

  const started = await order({ agent: 'native', prompt: 'Open a native thread' });
  const first = await until(() => detail('native', started.childSessionId), row => !row.active && row.nativeSessionId === 'native-thread');
  assert.equal(first.turns[0].freshTokens, 25);
  assert.ok(first.costUsd > 0);
  const resumed = await order({ agent: 'native', resume: first.id, prompt: 'Resume this exact thread' });
  assert.equal(resumed.childSessionId, first.id);
  assert.equal(resumed.continuation, 'native');
  const thread = await until(() => detail('native', first.id), row => !row.active && row.turns.length === 2);
  assert.equal(thread.turns[1].prompt, 'Resume this exact thread');
  assert.equal(JSON.parse(thread.turns[1].response).resume, 'native-thread');
  assert.equal(JSON.parse(thread.turns[1].response).prompt, 'Resume this exact thread');

  const noNative = await order({ agent: 'native', prompt: 'Open without native ID' });
  const missing = await until(() => detail('native', noNative.childSessionId), row => !row.active && !!row.turns[0].response);
  assert.equal(missing.nativeSessionId, undefined);
  const snapshot = await get('/api/snapshot');
  assert.equal(snapshot.sessions.find((row: Session) => row.id === missing.id).nativeSessionId, undefined);
  const fallback = await order({ agent: 'native', resume: missing.id, prompt: 'Use the transcript for the follow-up' });
  assert.equal(fallback.continuation, 'context');
  assert.equal(fallback.continuedFrom, 'native:' + missing.id);
  const fallbackSession = await until(() => detail('native', fallback.childSessionId), row => !row.active && !!row.turns[0].response);
  assert.equal(JSON.parse(fallbackSession.turns[0].response).resume, undefined);
  assert.match(JSON.parse(fallbackSession.turns[0].response).prompt, /^Previous session context/);
  const blocked = await order({ agent: 'unsafe', prompt: 'Read only' }, 400);
  assert.match(blocked.error, /no Safe Args/);
  const qa = await order({ agent: 'unsafe', prompt: 'QA', permission: 'auto', target: 'reviewer',
    team: { orchestrator: { agent: 'native' }, reviewer: { agent: 'unsafe' } } }, 400);
  assert.match(qa.error, /no Safe Args/);

  const doctor = (await cli('doctor')).stdout;
  for (const check of ['Central Proc doctor', 'Node.js', 'friends.json', 'my-agent', 'Ready', 'session', 'cproc serve', 'Friends & Setup']) {
    assert.ok(doctor.includes(check), check);
  }
});

test('Aider presets keep automatic confirmation out of Safe mode', () => {
  const { cli } = presets.find(preset => preset.id === 'aider')!;
  assert.deepEqual(cli.safeArgs, ['--chat-mode', 'ask']);
  assert.ok(!cli.args!.includes('--yes-always'));
  assert.ok(!cli.safeArgs!.includes('--yes-always'));
  assert.ok(cli.autoArgs!.includes('--yes-always') && cli.yoloArgs!.includes('--yes-always'));
});

test('context chains strip old wrappers from the opening goal and legacy runs keep provenance', async t => {
  const { cwd, dirs } = fixture(t);
  const mock = fakeCLIs(t, join(cwd, 'bin'));
  mock('reader', 'for await (const chunk of process.stdin) process.stdout.write(chunk);');
  put(join(dirs.central, 'friends.json'), JSON.stringify({ reader: { cli: { command: 'reader', safeArgs: ['--safe'] } } }));
  const source: Session = { agent: 'reader', id: 'source', cwd, active: false, startedAt: Date.now(), updatedAt: Date.now(), turns: [] };
  addTurn(source, source.startedAt,
    'Previous session context. Opening goal: Original task. Latest response: First answer. New request: Previous session context. Opening goal: B. Latest response: C. New request: Trace the regression').response = 'Recent answer';
  const dispatcher = new Dispatcher(dirs.central, () => source);
  let output = '';
  const started = dispatcher.start({ agent: 'reader', cwd, resume: source.id, prompt: 'Check the fix' }, chunk => { output += chunk; });
  await started.finished;
  assert.equal(output, 'Previous session context. Opening goal: Trace the regression. Latest response: Recent answer. New request: Check the fix');
  const legacy: Run = { ...started.run, id: randomUUID(), phase: 'done', continuedFrom: undefined, parentSessionId: 'reader:source' };
  appendFileSync(join(dirs.central, 'runs.jsonl'), JSON.stringify(legacy) + '\n');
  const restored = readRuns(dirs.central).find(run => run.id === legacy.id)!;
  assert.equal(restored.continuedFrom, 'reader:source');
  assert.equal(restored.parentSessionId, undefined);
});

test('pricing uses the turn model, cache discount, and sample time for each window', t => {
  const { cwd, dirs } = fixture(t);
  const now = Date.now();
  const tokens = { input: 1000, cacheRead: 100_000, cacheWrite: 200, output: 300, reasoning: 400 };
  const opus = estimateCost(tokens, ratesFor('claude-opus-4-8'));
  assert.equal(opus.freshTokens, 1500);
  assert.ok(Math.abs(opus.costUsd - .06375) < 1e-12);
  assert.equal(opus.cacheSavedUsd, .45);
  assert.equal(opus.costBreakdown.cacheWrite, .00125);
  assert.deepEqual(ratesFor('claude-haiku-4-5'), { inputPerM: 1, cacheReadPerM: .1, cacheWritePerM: 1.25, outputPerM: 5 });
  const override = { inputPerM: 10, cacheReadPerM: 1, cacheWritePerM: 10, outputPerM: 40 };
  put(join(dirs.central, 'friends.json'), JSON.stringify({ claude: { pricing: { 'custom-model': override } } }));
  put(join(cwd, '.central-proc.json'), JSON.stringify({ claude: { pricing: { 'custom-model': { ...override, inputPerM: 99 } } } }));
  const config = friends(dirs.central, cwd).claude;
  assert.deepEqual(ratesFor('custom-model', config.pricing), override);
  const session: Session = { id: 'priced', agent: 'claude', cwd, model: 'custom-model', startedAt: now, updatedAt: now, active: false, turns: [] };
  addTurn(session, now, 'Fresh').samples.push({ ...tokens, at: now });
  const older = addTurn(session, now - 6 * 3_600_000, 'Old');
  older.model = 'claude-opus-4-8';
  older.samples.push({ ...tokens, at: older.at });
  const costs = sessionPricing(session, config.pricing);
  assert.equal(costs.freshTokens, 3000);
  assert.ok(Math.abs(costs.costUsd - .18775) < 1e-12);
  const windows = pricedWindows([session], now, config.pricing);
  assert.equal(windows['5h'].freshTokens, 1500);
  assert.equal(windows['24h'].costUsd, costs.costUsd);
  assert.equal(windows['7d'].cacheSavedUsd, costs.cacheSavedUsd);
});

test('a workspace-less Antigravity parent uses the latest delegated workspace', t => {
  const { cwd, dirs, home } = fixture(t);
  const now = Date.now();
  const parentId = randomUUID();
  const repos = [cwd, join(home, 'later workspace')];
  const tools = repos.map((repo, index) => {
    const id = randomUUID();
    const prompt = 'Review fixture repository number ' + index;
    jsonl(join(dirs.codex, 'sessions', '2026', '01', '02', 'rollout-' + id + '.jsonl'), [
      { type: 'session_meta', payload: { id, cwd: repo, timestamp: iso(now + index * 1000 + 100) } },
      { type: 'event_msg', payload: { type: 'user_message', message: prompt } },
    ]);
    return { type: 'PLANNER_RESPONSE', created_at: iso(now + index * 1000),
      tool_calls: [{ id, name: 'run_command', args: { command: 'codex exec -C "' + repo + '" "' + prompt + '"' } }] };
  });
  jsonl(join(dirs.antigravity, 'brain', parentId, '.system_generated', 'logs', 'transcript.jsonl'), [
    { type: 'USER_INPUT', content: 'Review both repositories', created_at: iso(now) }, ...tools,
  ]);
  const store = new Store(cwd, dirs);
  const parent = store.detail('antigravity', parentId)!;
  assert.deepEqual(parent.delegates.map(edge => edge.method), ['prompt-match', 'prompt-match']);
  assert.equal(parent.cwd, repos[1]);
});

test('cross-workspace shell workers stitch by directory and live task logs replace Running cards', async t => {
  const { cwd, dirs, home, beforeRemove } = fixture(t);
  const other = join(home, 'target workspace');
  mkdirSync(other);
  const now = Date.now() - 1000;
  const parent = randomUUID(), byFlag = randomUUID(), byLocation = randomUUID(), liveId = randomUUID(), wrong = randomUUID();
  const prompt = 'Implement the pricing regression fix';
  const otherPrompt = 'Investigate the read-only QA result';
  const livePrompt = 'Watch the live worker start';
  const child = (id: string, cwd: string, text: string) => jsonl(join(dirs.codex, 'sessions', '2026', '01', '02', 'rollout-' + id + '.jsonl'), [
    { type: 'session_meta', payload: { id, cwd, timestamp: iso(now + 300), model: 'gpt-6-luna' } },
    { type: 'event_msg', payload: { type: 'user_message', message: text } },
  ]);
  child(byFlag, other, prompt);
  child(byLocation, other, otherPrompt);
  child(liveId, other, livePrompt);
  child(wrong, cwd, prompt);
  const baseDir = join(dirs.antigravity, 'brain', parent, '.system_generated');
  const transcript = join(baseDir, 'logs', 'transcript.jsonl');
  jsonl(transcript, [
    { type: 'USER_INPUT', content: '## **Delegate** the [audit](https://example.invalid)', cwd, created_at: iso(now) },
    { type: 'PLANNER_RESPONSE', content: '`Review` the changes', created_at: iso(now + 100), model: 'gemini-4-hydrogen-low', input_tokens: 2400,
      tool_calls: [
        { id: 'flag', name: 'run_command', args: { Cwd: cwd, CommandLine: 'codex -C "' + other + '" exec "' + prompt + '"' } },
        { id: 'location', name: 'run_command', args: { Cwd: cwd, CommandLine: 'Set-Location -LiteralPath "' + other + '"; codex exec "' + otherPrompt + '"' } },
        { id: 'live', name: 'run_command', taskId: 'live', args: { Cwd: cwd, CommandLine: 'cd "' + other + '" && codex exec -' } },
        { id: 'grok', name: 'run_command', args: { command: 'grok --cwd="' + other + '" --prompt-file sample.md' } },
        { id: 'custom', name: 'run_command', args: { command: 'cproc run sample --cwd "' + other + '" --brief sample.md' } },
      ] },
  ]);
  const store = new Store(cwd, dirs);
  const app = await startServer({ port: 0, store });
  beforeRemove.push(app.close);
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const headers: Record<string, string> = process.env.CPROC_TOKEN ? { Authorization: 'Bearer ' + process.env.CPROC_TOKEN } : {};
  const base = 'http://127.0.0.1:' + address.port;
  const snapshot = async () => {
    const response = await fetch(base + '/api/snapshot', { headers });
    assert.equal(response.status, 200);
    return response.json() as Promise<ReturnType<Store['snapshot']>>;
  };
  const initial = await snapshot();
  for (const id of [byFlag, byLocation]) assert.ok(initial.delegates.some(edge => edge.child === 'codex:' + id && edge.method === 'prompt-match'));
  assert.ok(!initial.delegates.some(edge => edge.child === 'codex:' + wrong));
  const inFlight = initial.delegates.find(edge => edge.live?.toolId === 'live')!;
  assert.deepEqual(inFlight.live, { agent: 'codex', cwd: other, toolId: 'live' });
  assert.ok(initial.delegates.some(edge => edge.live?.agent === 'grok' && edge.live.cwd === other));
  assert.ok(initial.delegates.some(edge => edge.live?.agent === 'sample' && edge.live.cwd === other));
  const detail = store.detail('antigravity', parent)!;
  assert.equal(detail.cwd, cwd);
  assert.equal(detail.freshTokens, 2400);
  assert.equal(detail.costUsd, .0006);

  class Element {
    textContent = '';
    children: Element[] = [];
    events = new Map<string, () => void>();
    setAttribute() {}
    addEventListener(name: string, action: () => void) { this.events.set(name, action); }
    append(...children: Element[]) { this.children.push(...children); }
    text(): string { return [this.textContent, ...this.children.map(child => child.text())].join(' '); }
  }
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElementNS: () => new Element() } });
  try {
    const info = Object.assign((agent: string) => ({ name: agent, color: '#abcdef' }), {
      cost: (_item: unknown, fresh: boolean) => fresh ? '2.4K new · ~$0.00' : '~$0.00',
    });
    let selected: { toolId?: string } | undefined;
    const graph = storyGraph(detail, [{ ...inFlight, key: inFlight.child, agent: 'codex', start: now, end: now + 100, active: true }],
      info, item => { selected = item; });
    const worker = graph.card(graph.anchors.delegations) as unknown as Element;
    assert.match(worker.text(), /codex · Running…/);
    worker.events.get('click')!();
    assert.equal(selected?.toolId, 'live');
    assert.match((graph.graph as unknown as Element).text(), /Delegate the audit/);
    assert.match((graph.graph as unknown as Element).text(), /2\.4K new · ~\$0\.00/);
    assert.doesNotMatch((graph.graph as unknown as Element).text(), /\*\*|example\.invalid/);
    const child = store.detail('codex', byFlag)!;
    child.turns = child.turns.map(turn => ({ ...turn, prompt: 'Read-only QA audit. Inspect the work and report findings with evidence. Do not modify files.\n\n> - ' + turn.prompt + '\n- Check token costs' }));
    const completed = storyGraph(detail, [{ ...inFlight, key: byFlag, agent: 'codex', start: now, end: now + 100, session: child }], info, () => {});
    const preview = (completed.card(completed.anchors.delegations) as unknown as Element).text();
    assert.match(preview, /Implement the pricing regression fix\nCheck token costs/);
    assert.doesNotMatch(preview, /Read-only QA audit|> -|- Check token costs/);
  } finally {
    if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
  const events = await fetch(base + '/api/events', { headers, signal: AbortSignal.timeout(7000) });
  const reader = events.body!.getReader();
  try {
    assert.match(Buffer.from((await reader.read()).value!).toString(), /event: update/);
    put(join(baseDir, 'tasks', 'task-live.log'), 'session id: ' + liveId + '\n' + 'Working\n'.repeat(10_000));
    assert.match(Buffer.from((await reader.read()).value!).toString(), /event: update/);
    const updated = await snapshot();
    assert.ok(updated.delegates.some(edge => edge.child === 'codex:' + liveId && edge.method === 'exact-id'));
    assert.ok(!updated.delegates.some(edge => edge.child === inFlight.child));
  } finally { await reader.cancel(); }
});

test('utility settings opt in, titles persist, and handoffs generate confined Markdown', async t => {
  const { cwd, dirs, home, beforeRemove } = fixture(t);
  const model = { agent: 'utility', model: 'fixture-haiku' };
  const generated = '## Current State\nReady\n\n## Recent Sessions\nChecked\n\n## Key Decisions\nKeep tests\n\n## Next Steps\nReview\n';
  const script = join(home, 'utility.mjs');
  const runs = join(home, 'utility-runs.jsonl');
  put(script, [
    'import { appendFileSync } from "node:fs";',
    'const [file, ...args] = process.argv.slice(2); let prompt = "";',
    'for await (const part of process.stdin) prompt += part;',
    'appendFileSync(file, JSON.stringify({ args, cwd: process.cwd(), prompt }) + "\\n");',
    'console.log(prompt.startsWith("Update a project handoff") ? ' + JSON.stringify(generated) + ' :',
    'prompt.startsWith("Read .central-proc/handoff.md") ? "Attached" : "Verify Session Naming Rules");',
  ].join('\n'));
  put(join(dirs.central, 'friends.json'), JSON.stringify({ utility: { cli: {
    command: process.execPath, args: [script, runs], safeArgs: ['--safe'], modelFlag: '--model', models: [model.model],
  } } }));
  for (const [id, prompt] of [['manual', 'You are reviewing a draft'], ['auto', '## [QA] Implement Milestone 3B — Fix the final audit']]) {
    jsonl(join(dirs.codex, 'sessions', '2026', '01', '02', 'rollout-' + id + '.jsonl'), [
      { type: 'session_meta', payload: { cwd, id, model: 'gpt-6-luna', timestamp: iso() } },
      { type: 'event_msg', payload: { type: 'user_message', message: prompt } },
      { type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: 'EXCLUDED TOOL LOG' } },
      { type: 'event_msg', payload: { type: 'agent_message', message: 'Decision: Keep the useful audit checks. ' + 'Completed. '.repeat(2000) } },
      { type: 'token_usage_record', payload: { usage: { input_tokens: 1200, cached_input_tokens: 1000, output_tokens: 25 } } },
    ]);
  }
  const store = new Store(cwd, dirs);
  const token = process.env.CPROC_TOKEN || randomUUID();
  const app = await startServer({ store, token, port: 0 });
  beforeRemove.push(app.close);
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const base = 'http://127.0.0.1:' + address.port;
  const get = async (path: string, expected = 200) => {
    const response = await fetch(base + path, { headers });
    assert.equal(response.status, expected);
    return response.json();
  };
  const post = async (path: string, input: unknown, expected = 200, supplied = headers) => {
    const response = await fetch(base + path, { method: 'POST', headers: supplied, body: JSON.stringify(input) });
    const data = await response.json();
    assert.equal(response.status, expected, data.error);
    return data;
  };
  assert.equal(heuristicTitle(store.session('codex:auto')!), 'Fix the final audit');
  assert.equal((await get('/api/settings')).titleModel, null);
  assert.equal((await fetch(base + '/api/settings')).status, 401);
  await post('/api/titles/generate', { keys: ['codex:auto'] }, 400);
  await post('/api/settings', { titleModel: { ...model, args: ['--unsafe'] } }, 400);
  await post('/api/settings', { titleModel: model }, 400, { ...headers, 'Content-Type': 'text/plain' });
  await post('/api/settings', { titleModel: model });
  assert.deepEqual(readSettings(dirs.central).titleModel, model);
  await post('/api/titles/rename', { key: 'codex:unknown', title: 'Unknown' }, 400);
  await post('/api/titles/rename', { key: 'codex:manual', title: 'Bad\nTitle' }, 400);
  await post('/api/titles/rename', { key: 'codex:manual', title: 'Manual audit title' });
  await post('/api/titles/generate', { keys: Array(11).fill('codex:auto') }, 400);
  const title = await post('/api/titles/generate', { keys: ['codex:manual', 'codex:auto'] });
  assert.equal(title.titles['codex:manual'].title, 'Manual audit title');
  assert.equal(title.titles['codex:auto'].source, 'ai');
  assert.equal(title.titles['codex:auto'].title, 'Verify Session Naming Rules');
  assert.deepEqual(new TitleBook(dirs.central).all()['codex:auto'], title.titles['codex:auto']);
  const summary = (await get('/api/snapshot')).sessions.find((row: Session) => row.id === 'auto');
  assert.equal(summary.title, title.titles['codex:auto'].title);
  assert.ok(summary.costUsd > 0 && summary.cacheSavedUsd > 0);
  assert.equal((await get('/api/status')).friends.find((friend: { agent: string }) => friend.agent === 'codex').windows['5h'].costUsd, summary.costUsd * 2);
  await post('/api/titles/generate', { keys: ['codex:manual', 'codex:auto', 'codex:auto'] });
  const calls = () => readJsonl(runs)!;
  assert.equal(calls().length, 1);
  assert.deepEqual(calls()[0].args, ['--safe', '--model', model.model]);
  assert.notEqual(calls()[0].cwd, cwd);
  assert.ok(calls()[0].prompt.length < 600);
  assert.doesNotMatch(calls()[0].prompt, /EXCLUDED TOOL LOG/);

  const handoff = '/api/projects/handoff';
  const handoffPath = handoff + '?' + new URLSearchParams({ cwd });
  for (const path of [home, cwd + '/docs/..']) {
    await get(handoff + '?' + new URLSearchParams({ cwd: path }), 400);
    await post(handoff, { cwd: path, content: 'Rejected' }, 400);
    await post(handoff + '/generate', { cwd: path }, 400);
  }
  assert.equal((await fetch(base + handoffPath, { headers: { ...headers, Origin: 'https://other.invalid' } })).status, 403);
  const fallback = join(cwd, 'docs', 'HANDOFF.md');
  put(fallback, 'Existing project handoff\n');
  assert.equal((await get(handoffPath)).detectedFallback.content, 'Existing project handoff\n');
  const team = { orchestrator: { ...model, model: 'fixture-project-model' }, reviewer: { agent: 'codex' } };
  await post(handoff, { cwd, team: { orchestrator: { ...model, extraArgs: ['--unsafe'] } } }, 400);
  await post(handoff, { cwd, importFallback: true });
  assert.equal(readFileSync(fallback, 'utf8'), 'Existing project handoff\n');
  await post(handoff, { cwd, content: 'Current handoff\n' });
  assert.deepEqual(readdirSync(join(cwd, '.central-proc')), ['handoff.md']);
  const saved = await post(handoff, { cwd, team });
  assert.equal(saved.content, 'Current handoff\n');
  assert.deepEqual(saved.savedTeam, team);
  assert.deepEqual((await get(handoffPath)).generationModel, model);
  const result = await post(handoff + '/generate', { cwd });
  assert.equal(result.content, generated);
  assert.equal(readFileSync(join(cwd, '.central-proc', 'handoff.md'), 'utf8'), generated);
  assert.equal(calls().length, 2);
  assert.deepEqual(calls()[1].args, ['--safe', '--model', model.model]);
  assert.match(calls()[1].prompt, /Current handoff/);
  assert.match(calls()[1].prompt, /Decision: Keep the useful audit checks/);
  assert.doesNotMatch(calls()[1].prompt, /EXCLUDED TOOL LOG/);
  assert.ok(Buffer.byteLength(calls()[1].prompt) < 10_000);
  await post('/api/run', { ...model, cwd, prompt: 'Go', attachHandoff: true }, 202);
  for (let attempt = 0; attempt < 100 && calls().length < 3; attempt++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(calls()[2].prompt, 'Read .central-proc/handoff.md first for current project state and next steps.\n\nGo');
  const core = join(cwd, 'handoffs', 'release.md');
  put(core, 'Saved by the skill');
  put(join(cwd, 'handoffs', 'LATEST'), 'release\n');
  await post('/api/run', { ...model, cwd, prompt: 'Review', attachHandoff: true }, 202);
  for (let attempt = 0; attempt < 100 && calls().length < 4; attempt++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(calls()[3].prompt, 'Read handoffs/release.md first for current project state and next steps.\n\nReview');
  await get(handoffPath + '&session=codex:unknown', 400);
  await post('/api/settings', { titleModel: null });
  assert.deepEqual((await get(handoffPath)).generationModel, team.orchestrator);
});

test('named skill handoffs follow the selected conversation and detect external saves', t => {
  const { cwd, dirs } = fixture(t);
  const service = new ProjectHandoffs(() => [cwd], dirs.central);
  const folder = join(cwd, 'handoffs');
  const latest = join(folder, 'LATEST');
  const brief = join(folder, 'release v1.2.md');
  put(brief, 'Release state');
  put(join(folder, 'release.md'), 'Separate brief');
  put(join(folder, 'release.backlog.md'), 'Deferred work');
  put(latest, 'release\r\n');
  const session: Session = { agent: 'codex', id: 'one', cwd, updatedAt: 0, startedAt: 0, active: false, turns: [] };
  addTurn(session, 1, '[$load-handoff](/skills/load-handoff/SKILL.md) release v1.2');
  addTurn(session, 2, 'Continue the work.');
  assert.equal(service.read(cwd).content, 'Separate brief');
  const displayed = service.read(cwd, session);
  assert.equal(displayed.relativePath, 'handoffs/release v1.2.md');
  put(brief, 'Updated by save-handoff');
  assert.equal(service.read(cwd, session).content, 'Updated by save-handoff');
  assert.throws(() => service.save(cwd, { content: 'Stale edit', revision: displayed.revision }, session), /changed on disk/);
  service.save(cwd, { content: 'Edited in the dashboard', revision: service.read(cwd, session).revision }, session);
  assert.equal(readFileSync(brief, 'utf8'), 'Edited in the dashboard');
  assert.throws(() => readFileSync(join(cwd, '.central-proc', 'handoff.md')), { code: 'ENOENT' });
  assert.equal(readFileSync(latest, 'utf8'), 'release\r\n');
  addTurn(session, 3, '<command-message>save-handoff</command-message>\n<command-name>/save-handoff</command-name>\n<command-args>release</command-args>');
  assert.equal(service.read(cwd, session).relativePath, 'handoffs/release.md');
  const unnamed = addTurn(session, 4, '$load-handoff');
  unnamed.tools.push({ id: 'read', at: 4, name: 'Read', input: JSON.stringify({ file_path: brief }) });
  assert.equal(service.read(cwd, session).path, brief);
  addTurn(session, 5, '$load-handoff missing');
  assert.throws(() => service.read(cwd, session), /unavailable/);
  put(latest, 'release.backlog');
  assert.equal(service.read(cwd).exists, false);
  put(latest, '../outside');
  assert.equal(service.read(cwd).exists, false);
});

test('Handoff opens the known project read by an orchestrated session launched from home', async t => {
  const { home, dirs, beforeRemove } = fixture(t);
  put(join(dirs.central, 'friends.json'), JSON.stringify({ antigravity: { enabled: false } }));
  const project = join(home, 'Article workspace');
  const file = join(project, 'handoffs', 'comparison.md');
  put(file, 'Comparison brief');
  put(join(project, 'handoffs', 'LATEST'), 'other');
  put(join(project, 'handoffs', 'other.md'), 'Different brief');
  const shell = (id: string, command: string) => ({ type: 'tool_use', name: 'Bash', id, input: { command } });
  const result = (id: string, content: string) => ({ type: 'tool_result', tool_use_id: id, content });
  const prompt = 'Read handoffs/old.md first for current project state and next steps.\n\n'
    + 'Team Lineup Contract\nOrchestrator: claude (fixture).\n\n/load-handoff comparison\n\nCompare the plans.';
  jsonl(join(dirs.claude, 'projects', 'home', 'launched.jsonl'), [
    { type: 'user', sessionId: 'launched', cwd: home, message: { content: prompt } },
    { type: 'assistant', message: { content: [shell('lookup', 'cd "' + home + '"; ls handoffs; find . -name comparison.md'),
      shell('read', 'cd "' + project + '"; cat handoffs/comparison.md')] } },
    { type: 'user', message: { content: [result('lookup', 'No local file'), result('read', 'Comparison brief')] } },
  ]);
  const store = new Store(project, dirs);
  const app = await startServer({ store, port: 0 });
  beforeRemove.push(app.close);
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const url = 'http://127.0.0.1:' + address.port;
  const headers = { ...(process.env.CPROC_TOKEN ? { Authorization: 'Bearer ' + process.env.CPROC_TOKEN } : {}), 'Content-Type': 'application/json' };
  const snapshot = await (await fetch(url + '/api/snapshot', { headers })).json();
  const selected = snapshot.sessions.find((s: Session) => s.id === 'launched');
  assert.equal(selected.cwd, home);
  assert.equal(selected.handoffCwd, project);
  const endpoint = url + '/api/projects/handoff?' + new URLSearchParams({ cwd: selected.handoffCwd, session: selected.key });
  const handoff = await (await fetch(endpoint, { headers })).json();
  assert.equal(handoff.path, file);
  assert.equal(handoff.content, 'Comparison brief');
  const saved = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ cwd: project, content: 'Edited brief', revision: handoff.revision }) });
  assert.equal(saved.status, 200);
  assert.equal(readFileSync(file, 'utf8'), 'Edited brief');
  assert.throws(() => readFileSync(join(dirs.central, 'handoff.md')), { code: 'ENOENT' });
});

test('handoff confinement rejects traversal, unknown workspaces, links, and invalid team files', async t => {
  const { cwd, dirs, home } = fixture(t);
  const outside = join(home, 'other-project');
  mkdirSync(outside);
  const alias = join(home, 'workspace-link');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(cwd, alias, linkType);
  const service = new ProjectHandoffs(() => [cwd, alias], dirs.central);
  const invalid = [outside, cwd + '/docs/..', alias, cwd + '\0'];
  for (const value of invalid) {
    assert.throws(() => service.read(value), /workspace|directories/);
    assert.throws(() => service.save(value, { content: 'Forbidden' }), /workspace|directories/);
    await assert.rejects(service.generate(value, () => [], async () => assert.fail('Must not launch a model')), /workspace|directories/);
  }
  const dot = join(cwd, '.central-proc');
  symlinkSync(outside, dot, linkType);
  assert.throws(() => service.read(cwd), /directories/);
  assert.throws(() => service.save(cwd, { content: 'Forbidden' }), /directories/);
  await assert.rejects(service.generate(cwd, () => [], async () => assert.fail('Must not launch a model')), /directories/);
  assert.deepEqual(readdirSync(outside), []);
  unlinkSync(dot);
  const file = join(outside, 'handoff.md');
  put(file, 'Outside');
  mkdirSync(dot);
  linkSync(file, join(dot, 'handoff.md'));
  assert.throws(() => service.read(cwd), /without links/);
  assert.throws(() => service.save(cwd, { content: 'Forbidden' }), /without links/);
  assert.equal(readFileSync(file, 'utf8'), 'Outside');
  rmSync(join(dot, 'handoff.md'));
  put(join(dot, 'project.json'), JSON.stringify({ team: { orchestrator: { agent: 'codex', command: 'bad' } } }));
  assert.throws(() => service.read(cwd), /valid agent/);
  assert.ok(Buffer.byteLength(handoffDigest([], '📋'.repeat(20_000))) < 10_000);
});

test('project handoffs cannot access the global Central Proc state directory', async t => {
  const { cwd, home, dirs } = fixture(t);
  const service = new ProjectHandoffs(() => [home], dirs.central);
  assert.throws(() => service.save(home, { team: { orchestrator: { agent: 'codex' } } }), /global Central Proc state/);
  put(join(dirs.central, 'handoff.md'), 'Global state');
  assert.throws(() => service.read(home), /global Central Proc state/);
  assert.throws(() => service.has(home), /global Central Proc state/);
  await assert.rejects(service.generate(home, () => [], async () => assert.fail('Must not launch a model')), /global Central Proc state/);
  assert.deepEqual(readdirSync(dirs.central), ['handoff.md']);
  assert.equal(readFileSync(join(dirs.central, 'handoff.md'), 'utf8'), 'Global state');

  const alias = join(home, 'global-root-alias');
  symlinkSync(cwd, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const overridden = new ProjectHandoffs(() => [cwd], join(alias, '.central-proc'));
  assert.throws(() => overridden.save(cwd, { content: 'Forbidden' }), /global Central Proc state/);
  assert.deepEqual(readdirSync(cwd), []);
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
