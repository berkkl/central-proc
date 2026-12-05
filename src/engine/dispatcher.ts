import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { commands, findBinary } from '../config.ts';
import { friends } from '../friends.ts';
import type { Run, RunOptions } from '../types.ts';
import { credentialPath, parseJson, readJsonl, readTail } from '../utils/jsonl.ts';
import { isPidAlive } from '../utils/process.ts';
import { content, string } from '../utils/text.ts';
import { isModelId, teamContract, teamSafeNote } from '../../web/shared.js';

export function spawnCLI(binary: string, args: string[], cwd: string, group = false, teamRunId?: string): ChildProcess {
  const env = { ...process.env };
  delete env.CPROC_TOKEN;
  delete env.CPROC_PARENT_RUN;
  if (teamRunId) env.CPROC_PARENT_RUN = teamRunId;
  const options = { cwd, env, windowsHide: true, detached: group && process.platform !== 'win32' };
  if (process.platform !== 'win32' || !/\.cmd$/i.test(binary)) return spawn(binary, args, options);
  // Batch shims forward arguments through another cmd parsing pass. Keep prompts in stdin or a file.
  const quote = (value: string) => {
    if (/["%!^&|<>\r\n\0]/.test(value)) throw new Error('This Windows shim needs plain arguments. Use the native executable for shell metacharacters.');
    return '"' + value.replace(/\\+$/, tail => tail + tail) + '"';
  };
  const command = '"' + [quote(binary), ...args.map(quote)].join(' ') + '"';
  return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/v:off', '/s', '/c', command],
    { ...options, windowsVerbatimArguments: true });
}

export function quickCommand(binary: string, args: string[], cwd: string, timeoutMs = 5000): Promise<string> {
  return new Promise(resolve => {
    let child: ChildProcess;
    try { child = spawnCLI(binary, args, cwd, true); } catch { resolve(''); return; }
    let output = '';
    const timeout = setTimeout(() => { terminate(child); resolve(''); }, timeoutMs);
    child.stdin?.on('error', () => {});
    child.stdin?.end();
    child.stderr?.resume();
    child.stdout?.setEncoding('utf8').on('data', chunk => {
      if (output.length < 256 * 1024) output += chunk;
    });
    child.once('error', () => { clearTimeout(timeout); resolve(''); });
    child.once('close', code => { clearTimeout(timeout); resolve(code === 0 ? output : ''); });
  });
}

function terminate(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    const command = process.env.SystemRoot ? join(process.env.SystemRoot, 'System32', 'taskkill.exe') : 'taskkill.exe';
    const killer = spawn(command, ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
    const stopLauncher = () => {
      child.kill();
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    killer.on('error', stopLauncher);
    killer.on('exit', code => { if (code !== 0) stopLauncher(); });
  } else {
    const pid = child.pid;
    try { process.kill(-pid, 'SIGTERM'); } catch { child.kill(); }
    const force = setTimeout(() => {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* The process group exited. */ }
    }, 1500);
    force.unref();
  }
}

function invocation(options: RunOptions, id: string, extras: string[], promptFile: string) {
  const { agent, model, resume, permission = 'safe' } = options;
  const modelArgs = model ? ['--model', model] : [];
  const preset = permission === 'safe' ? 'plan' : permission === 'auto' ? 'auto' : 'bypassPermissions';
  if (agent === 'codex') {
    const mode = permission === 'yolo' ? ['--dangerously-bypass-approvals-and-sandbox']
      : ['--sandbox', permission === 'safe' ? 'read-only' : 'workspace-write', '-c', 'approval_policy=never'];
    return ['exec', '--json', '--skip-git-repo-check', ...mode, ...modelArgs, ...extras, ...(resume ? ['resume', resume] : []), '-'];
  }
  if (agent === 'antigravity') return ['-p', '--output-format', 'stream-json', ...modelArgs,
    ...(permission === 'yolo' ? ['--dangerously-skip-permissions'] : ['--mode', preset, '--sandbox']),
    ...(resume ? ['--conversation', resume] : []), ...extras];
  const session = resume ? ['--resume', resume] : ['--session-id', id];
  if (agent === 'claude') return ['-p', '--output-format', 'stream-json', '--verbose',
    '--permission-mode', preset, ...session, ...modelArgs, ...extras];
  return ['--prompt-file', promptFile, '--output-format', 'streaming-json', '--permission-mode', preset,
    ...session, ...modelArgs, ...extras];
}

type Active = { child: ChildProcess; stopping: boolean; finished?: Promise<Run> };
export class Dispatcher {
  readonly dir: string;
  private active = new Map<string, Active>();

  constructor(dir: string) { this.dir = dir; }

  logs(id: string) {
    if (!/^[\da-f-]{36}$/i.test(id)) return;
    return readTail(join(this.dir, 'run-logs', id + '.log'), 64 * 1024, this.dir, true);
  }

  start(options: RunOptions, output?: (chunk: string, stderr: boolean) => void) {
    const team = options.team;
    const orchestrates = team && options.target === 'orchestrate';
    const permission = options.permission ?? 'safe';
    if (orchestrates && permission === 'safe') throw new Error(teamSafeNote);
    const cwd = realpathSync(options.cwd);
    if (!statSync(cwd).isDirectory() || credentialPath(cwd)) throw new Error('Workspace must be an accessible directory.');
    const friend = friends(this.dir, cwd)[options.agent];
    if (!friend.enabled) throw new Error('This friend is disabled.');
    const binary = findBinary(commands[options.agent]);
    if (!binary) throw new Error(commands[options.agent] + ' was not found on PATH or in standard install directories.');
    const model = options.model || friend.defaultModel;
    if (options.resume?.startsWith('-') || model?.trimStart().startsWith('-') || (options.team && model && !isModelId(model))) {
      throw new Error('Invalid model or session ID.');
    }
    const inherited = process.env.CPROC_PARENT_RUN;
    const parentRunId = !options.parent && inherited && /^[\da-f-]{36}$/i.test(inherited) ? inherited : undefined;
    if (options.role === 'reviewer' && (options.target === 'reviewer' || parentRunId)) options = { ...options, permission: 'safe',
      prompt: 'Read-only QA audit. Inspect the work and report findings with evidence. Do not modify files.\n\n' + options.prompt };
    if (orchestrates) options = { ...options, prompt: teamContract(team, permission) + '\n\n' + options.prompt };
    options = { ...options, model, role: options.role || friend.role };
    const id = randomUUID();
    const record: Run = {
      id, agent: options.agent, cwd, model: options.model, role: options.role, startedAt: Date.now(), updatedAt: Date.now(),
      phase: 'running', parentSessionId: options.parent,
      parentRunId,
      target: options.target, team,
      childSessionId: options.resume || (['claude', 'grok'].includes(options.agent) ? id : undefined),
    };
    const logDir = join(this.dir, 'run-logs');
    const taskFile = join(logDir, id + '.log');
    const promptFile = join(this.dir, 'prompt-' + id + '.txt');
    const runsFile = join(this.dir, 'runs.jsonl');
    const out = options.out ? resolve(cwd, options.out) : undefined;
    if (out && (credentialPath(out) || credentialPath(join(realpathSync(dirname(out)), basename(out))))) {
      throw new Error('Output must use a non-credential file.');
    }
    if (out) {
      try {
        if (credentialPath(realpathSync(out)) || statSync(out).nlink !== 1) throw new Error('Output must use a regular local file.');
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    const persist = () => appendFileSync(runsFile, JSON.stringify(record) + '\n', { mode: 0o600 });
    mkdirSync(logDir, { recursive: true, mode: 0o700 });
    writeFileSync(taskFile, '', { mode: 0o600, flag: 'wx' });
    const fromFile = options.agent === 'grok';
    if (fromFile) writeFileSync(promptFile, options.prompt, { mode: 0o600, flag: 'wx' });
    const cleanup = () => {
      if (fromFile) try { unlinkSync(promptFile); } catch { /* The prompt file is temporary. */ }
    };
    let child: ChildProcess;
    try {
      child = spawnCLI(binary, invocation(options, id, friend.extraArgs, promptFile), cwd, true, orchestrates ? id : undefined);
      record.pid = child.pid;
      persist();
    } catch (error) {
      cleanup();
      if (child!) {
        child.on('error', () => {});
        terminate(child);
      }
      throw error;
    }
    const active: Active = { child, stopping: false };
    this.active.set(id, active);
    let pending = '', final = '', streamed = '', raw = '', failure = false, logged = 0;
    const capture = (line: string) => {
      const row = parseJson(line);
      if (!row) return;
      const sessionId = string(row.thread_id ?? row.session_id ?? row.conversation_id ?? row.sessionId ?? row.conversationId);
      if (sessionId && ['thread.started', 'session.started', 'session_start', 'init', 'system', 'result'].includes(row.type)
        && record.childSessionId !== sessionId) {
        record.childSessionId = sessionId;
        record.updatedAt = Date.now();
        persist();
      }
      if (row.type === 'item.completed' && row.item?.type === 'agent_message') final = string(row.item.text) || final;
      if (row.type === 'result') final = content(row.result ?? row.response ?? row.text ?? row.output) || final;
      const update = row.update ?? row.params?.update ?? row;
      if (update.sessionUpdate === 'agent_message_chunk') streamed += content(update.content);
      if (row.type === 'message' && row.role === 'assistant') {
        const text = content(row.content);
        if (row.delta) streamed += text;
        else if (text) final = text;
      }
    };
    const write = (chunk: string, stderr: boolean) => {
      try {
        if (logged < 8 * 1024 * 1024) {
          appendFileSync(taskFile, chunk, { mode: 0o600 });
          logged += Buffer.byteLength(chunk);
        }
        output?.(chunk, stderr);
        if (stderr) return;
        raw = (raw + chunk).slice(-1024 * 1024);
        pending += chunk;
        const lines = pending.split('\n');
        pending = (lines.pop() ?? '').slice(-1024 * 1024);
        for (const line of lines) capture(line);
        streamed = streamed.slice(-8 * 1024 * 1024);
      } catch (error) {
        failure = true;
        output?.(String(error) + '\n', true);
        terminate(child);
      }
    };
    child.stdout?.setEncoding('utf8').on('data', chunk => write(chunk, false));
    child.stderr?.setEncoding('utf8').on('data', chunk => write(chunk, true));
    child.stdin?.on('error', () => {});
    child.stdin?.end(fromFile ? undefined : options.prompt);
    child.on('error', error => { failure = true; write(error.message + '\n', true); });
    const finished = new Promise<Run>((done, reject) => child.once('close', code => {
      this.active.delete(id);
      cleanup();
      record.phase = active.stopping ? 'stopped' : code === 0 && !failure ? 'done' : 'failed';
      record.exitCode = code ?? undefined;
      record.updatedAt = Date.now();
      try {
        if (pending) capture(pending);
        if (out && !active.stopping) writeFileSync(out, final || streamed || raw, { mode: 0o600 });
        persist();
        done({ ...record });
      } catch (error) {
        record.phase = 'failed';
        try { persist(); } catch { /* State could not be written. */ }
        reject(error);
      }
    }));
    active.finished = finished;
    return { run: { ...record }, finished };
  }

  stop(id: string) {
    const active = this.active.get(id);
    if (!active) return false;
    if (active.stopping) return true;
    active.stopping = true;
    terminate(active.child);
    return true;
  }

  owns(id: string) { return this.active.has(id); }

  stopAll() {
    const pending = [...this.active.values()].map(active => active.finished);
    for (const id of this.active.keys()) this.stop(id);
    return Promise.allSettled(pending);
  }
}

export function readRuns(dir: string) {
  const rows = readJsonl(join(dir, 'runs.jsonl'), dir) ?? [];
  const runs = new Map<string, Run>();
  for (const row of rows) if (typeof row.id === 'string' && row.agent && row.phase) runs.set(row.id, row as Run);
  return [...runs.values()].reverse().map(run => run.phase === 'running' && !isPidAlive(run.pid)
    ? { ...run, phase: 'stopped' as const } : run);
}

