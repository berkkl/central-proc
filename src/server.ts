import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { taskLog } from './adapters/antigravity.ts';
import { Dispatcher, runUtility } from './engine/dispatcher.ts';
import { Store } from './engine/store.ts';
import { removeFriend, updateFriend } from './friends.ts';
import { ProjectHandoffs } from './handoffs.ts';
import { presets } from './presets.ts';
import { parseTeam } from './team.ts';
import { readSettings, updateSettings, validSessionKey } from './titles.ts';
import { isAgentId } from './types.ts';
import type { RunOptions, TeamMember } from './types.ts';
import { parseJson, readText } from './utils/jsonl.ts';
import { isModelId, workerRoles } from '../web/shared.js';

const staticFiles: Record<string, [string, string]> = {
  '/': ['index.html', 'text/html'], '/index.html': ['index.html', 'text/html'],
  '/styles.css': ['styles.css', 'text/css'], '/app.js': ['app.js', 'text/javascript'],
  '/shared.js': ['shared.js', 'text/javascript'], '/coffeehouse.js': ['coffeehouse.js', 'text/javascript'],
  '/graph.js': ['graph.js', 'text/javascript'],
};
const loopback = new Set(['127.0.0.1', 'localhost', '::1']);
const digest = (value: string) => createHash('sha256').update(value).digest();
const webRoot = fileURLToPath(new URL('../web/', import.meta.url));

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

const isJson = (req: IncomingMessage) => /^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '');

async function jsonInput(req: IncomingMessage) {
  if (!isJson(req)) return;
  let body = '';
  for await (const chunk of req.setEncoding('utf8')) {
    body += chunk;
    if (Buffer.byteLength(body) > 256 * 1024) return;
  }
  return parseJson(body);
}

async function runInput(req: IncomingMessage): Promise<RunOptions | undefined> {
  const data = await jsonInput(req);
  if (!data || !isAgentId(data.agent) || typeof data.cwd !== 'string' || !isAbsolute(data.cwd)
    || typeof data.prompt !== 'string' || !data.prompt.trim()) return;
  if (['resume', 'model', 'role', 'parent'].some(key => data[key] != null && typeof data[key] !== 'string')) return;
  if (data.model && !isModelId(data.model)) throw new Error('Invalid model ID.');
  if (data.permission != null && !['safe', 'auto'].includes(data.permission)) return;
  if (data.attachHandoff !== undefined && (typeof data.attachHandoff !== 'boolean' || (data.attachHandoff && data.resume))) return;
  const input: RunOptions = { agent: data.agent, cwd: data.cwd, prompt: data.prompt, model: data.model || undefined, role: data.role,
    parent: data.parent, resume: data.resume, permission: data.permission, attachHandoff: data.attachHandoff };
  if (data.team == null && data.target == null) return input;
  const target = data.target == null || data.target === 'orchestrate' ? 'orchestrate' : workerRoles.find(role => role === data.target);
  if (!target) throw new Error('Choose a valid dispatch target.');
  const team = parseTeam(data.team);
  const role = target === 'orchestrate' ? 'orchestrator' : target;
  const member = team[role];
  if (!member || member.agent !== input.agent || (input.model && input.model !== member.model)) {
    throw new Error('The dispatch agent and model must match the selected team slot.');
  }
  return { ...input, model: member.model, role, target, team };
}

export async function startServer(options: { host?: string; port?: number; token?: string; store?: Store } = {}) {
  const { host = '127.0.0.1', port = 4310, store = new Store() } = options;
  const token = process.env.CPROC_TOKEN || options.token;
  const local = loopback.has(host);
  if (!local && !token) throw new Error('A Bearer token is required when listening beyond loopback.');
  const expected = token ? digest('Bearer ' + token) : undefined;
  const dispatcher = new Dispatcher(store.dirs.central, (agent, id) => store.session(agent + ':' + id));
  const handoffs = new ProjectHandoffs(() => store.projects(), store.dirs.central);
  const utility = new AbortController();
  const utilityRun = (member: TeamMember, prompt: string) => {
    const friend = store.utilityFriend(member.agent);
    if (!friend) throw new Error('The utility friend is unavailable.');
    return runUtility(member, friend, prompt, utility.signal);
  };
  const settings = () => {
    const titleModels = store.utilityModels();
    const suggestion = titleModels[0];
    return { ...readSettings(store.dirs.central), titleModels,
      suggestedTitleModel: suggestion ? { agent: suggestion.agent, model: suggestion.model } : null };
  };
  const selectedUtility = () => {
    const { titleModel } = readSettings(store.dirs.central);
    if (titleModel && !store.utilityModels().some(model => model.agent === titleModel.agent && model.model === titleModel.model)) {
      throw new Error('The selected utility model is unavailable. Choose a model in Friends & Setup.');
    }
    return titleModel;
  };
  type Handoff = ReturnType<ProjectHandoffs['read']>;
  const handoffModel = (cwd: string, handoff: Handoff) => {
    const model = selectedUtility() ?? handoff.savedTeam?.orchestrator ?? store.projectOrchestrator(cwd);
    if (!model) throw new Error('Choose a utility model or save an installed project orchestrator before generating a handoff.');
    return model;
  };
  const handoffView = (cwd: string, handoff: Handoff) => {
    try { return { ...handoff, generationModel: handoffModel(cwd, handoff) }; }
    catch (error) { return { ...handoff, generationError: (error as Error).message }; }
  };
  const snapshot = () => {
    const data = store.snapshot();
    return { ...data, activeRuns: data.activeRuns.map(run => ({ ...run, stoppable: dispatcher.owns(run.id) })) };
  };
  const streams = new Set<ServerResponse>();
  let last = '', revision = 0, ticks = 0;
  const update = () => {
    if (!streams.size) return;
    const current = JSON.stringify(snapshot());
    if (current !== last) {
      last = current;
      revision++;
      for (const res of streams) {
        if (res.writableLength > 64 * 1024) res.end();
        else res.write('event: update\ndata: ' + JSON.stringify({ revision }) + '\n\n');
      }
    } else if (++ticks % 10 === 0) for (const res of streams) res.write(': keep-alive\n\n');
  };
  const timer = setInterval(() => {
    void store.refreshQuotas();
    update();
  }, 1500);
  timer.unref();
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      const authority = req.headers.host;
      const origin = authority && 'http://' + authority;
      if (!origin || (local && !loopback.has(new URL(origin).hostname.replace(/^\[|\]$/g, '')))) {
        return json(res, 403, { error: 'Invalid host.' });
      }
      if (req.headers.origin && req.headers.origin !== origin && req.headers.origin !== 'https://' + authority) {
        return json(res, 403, { error: 'Cross-origin requests are disabled.' });
      }
      if (!req.url?.startsWith('/') || req.url.startsWith('//')) return json(res, 400, { error: 'Invalid URL.' });
      const url = new URL(req.url, origin);
      const handoffSession = (cwd: string) => {
        const key = url.searchParams.get('session');
        if (!key) return;
        const session = store.session(key);
        if (!session || (session.handoffCwd ?? session.cwd) !== cwd) throw new Error('Choose a session in this handoff workspace.');
        return session;
      };
      const path = url.pathname;
      const get = req.method === 'GET';
      const post = req.method === 'POST';
      if (path.startsWith('/api/')) {
        if (expected && !timingSafeEqual(digest(req.headers.authorization ?? ''), expected)) {
          res.setHeader('WWW-Authenticate', 'Bearer');
          return json(res, 401, { error: 'Bearer token required.' });
        }
        if (get && path === '/api/status') return json(res, 200, store.status());
        if (get && path === '/api/snapshot') return json(res, 200, snapshot());
        if (get && path === '/api/models') return json(res, 200, store.models());
        if (get && path === '/api/presets') return json(res, 200, presets);
        if (get && path === '/api/settings') return json(res, 200, settings());
        if (post && path === '/api/settings') {
          updateSettings(store.dirs.central, await jsonInput(req), store.utilityModels());
          return json(res, 200, settings());
        }
        if (post && path === '/api/titles/rename') {
          const input = await jsonInput(req);
          if (!input || Object.keys(input).length !== 2 || !validSessionKey(input.key) || !store.session(input.key)) {
            throw new Error('Provide a known session key and a title.');
          }
          const title = store.titles.rename(input.key, input.title);
          update();
          return json(res, 200, { key: input.key, ...title });
        }
        if (post && path === '/api/titles/generate') {
          const input = await jsonInput(req);
          const keys: unknown[] = input?.keys;
          if (!input || Object.keys(input).length !== 1 || !Array.isArray(keys) || keys.length < 1 || keys.length > 10 || !keys.every(validSessionKey)) {
            throw new Error('Provide between 1 and 10 session keys.');
          }
          const sessions = [...new Set(keys as string[])].map(key => store.session(key));
          if (!sessions.every(session => session !== undefined)) throw new Error('Choose known sessions to title.');
          const existing = store.titles.all();
          if (keys.every(key => existing[key as string])) return json(res, 200, { titles: Object.fromEntries(keys.map(key => [key, existing[key as string]])) });
          const model = selectedUtility();
          if (!model) throw new Error('Choose a utility model in Friends & Setup before generating titles.');
          const titles = await store.titles.generate(sessions, model, prompt => utilityRun(model, prompt));
          update();
          return json(res, 200, { titles });
        }
        if (get && path === '/api/projects/handoff') {
          const cwd = url.searchParams.get('cwd') ?? '';
          return json(res, 200, handoffView(cwd, handoffs.read(cwd, handoffSession(cwd))));
        }
        if (post && path === '/api/projects/handoff') {
          const input = await jsonInput(req);
          if (!input || Object.keys(input).some(key => !['cwd', 'content', 'team', 'importFallback', 'revision'].includes(key))) {
            throw new Error('Provide a workspace, handoff Markdown or team lineup.');
          }
          const { cwd, ...patch } = input;
          return json(res, 200, handoffView(cwd, handoffs.save(cwd, patch, handoffSession(cwd))));
        }
        if (post && path === '/api/projects/handoff/generate') {
          const input = await jsonInput(req);
          if (!input || Object.keys(input).length !== 1 || typeof input.cwd !== 'string') throw new Error('Provide a known workspace.');
          const { cwd } = input;
          const session = handoffSession(cwd);
          const model = handoffModel(cwd, handoffs.read(cwd, session));
          const handoff = await handoffs.generate(cwd, path => store.projectSessions(path), prompt => utilityRun(model, prompt), session);
          return json(res, 200, handoffView(cwd, handoff));
        }
        if (post && path === '/api/friends') {
          const input = await jsonInput(req);
          if (!input) return json(res, 400, { error: 'Provide a JSON friend configuration.' });
          const id = updateFriend(store.dirs.central, input);
          store.refresh(true);
          update();
          void store.refreshQuotas();
          return json(res, 200, { id });
        }
        const friend = path.match(/^\/api\/friends\/([^/]+)$/);
        if (req.method === 'DELETE' && friend) {
          if (!isJson(req)) return json(res, 400, { error: 'Use application/json for friend mutations.' });
          const id = decodeURIComponent(friend[1]);
          if (!removeFriend(store.dirs.central, id)) return json(res, 404, { error: 'Friend not found.' });
          store.refresh(true);
          update();
          return json(res, 200, { id });
        }
        if (get && path === '/api/events') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
          streams.add(res);
          res.on('close', () => streams.delete(res));
          res.write('event: update\ndata: ' + JSON.stringify({ revision }) + '\n\n');
          return;
        }
        if (get && path === '/api/task-log') {
          const path = url.searchParams.get('path');
          const output = path && taskLog(store.dirs.antigravity, path, url.searchParams.get('session') ?? undefined);
          return typeof output === 'string' && path ? json(res, 200, { output }) : json(res, 404, { error: 'Task log is unavailable.' });
        }
        if (post && path === '/api/run') {
          const input = await runInput(req);
          if (!input || !store.projects().includes(input.cwd) || (input.resume && store.session(input.agent + ':' + input.resume)?.cwd !== input.cwd)) {
            return json(res, 400, { error: 'Choose a known workspace and provide a prompt. Continued sessions must match the workspace and friend.' });
          }
          if (input.attachHandoff) {
            const handoff = handoffs.read(input.cwd, handoffSession(input.cwd));
            if (!handoff.exists) throw new Error('Save a project handoff before attaching it.');
            input.handoffPath = handoff.relativePath;
          }
          const started = dispatcher.start(input);
          void started.finished.catch(() => {});
          store.refresh(true);
          update();
          return json(res, 202, started.run);
        }
        const session = path.match(/^\/api\/sessions\/([^/]+)\/([^/]+)$/);
        if (get && session && isAgentId(session[1])) {
          const detail = store.detail(session[1], decodeURIComponent(session[2]));
          return detail ? json(res, 200, detail) : json(res, 404, { error: 'Session not found.' });
        }
        const run = path.match(/^\/api\/runs\/([\da-f-]{36})\/(log|stop)$/i);
        if (run && get && run[2] === 'log') {
          const output = dispatcher.logs(run[1]);
          return output === undefined ? json(res, 404, { error: 'Run log not found.' }) : json(res, 200, { output });
        }
        if (run && post && run[2] === 'stop') {
          return dispatcher.stop(run[1]) ? json(res, 202, { stopped: true }) : json(res, 404, { error: 'No running dashboard order with that ID.' });
        }
      } else if (get && path === '/favicon.ico') {
        res.writeHead(204).end();
        return;
      } else if (get && Object.hasOwn(staticFiles, path)) {
        const [name, type] = staticFiles[path];
        const html = readText(fileURLToPath(new URL('../web/' + name, import.meta.url)), 256 * 1024, webRoot);
        if (html !== undefined) {
          res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
          res.end(html);
          return;
        }
      }
      json(res, 404, { error: 'Not found.' });
    } catch (error) {
      if (!res.headersSent) json(res, 400, { error: error instanceof Error ? error.message : 'Request failed.' });
      else res.end();
    }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => { server.off('error', reject); resolve(); });
    });
  } catch (error) { clearInterval(timer); throw error; }
  void store.refreshQuotas();
  void store.refreshModels();
  return {
    server,
    close: async () => {
      clearInterval(timer);
      utility.abort();
      const stopped = dispatcher.stopAll();
      for (const res of streams) res.end();
      await Promise.all([stopped, new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))]);
    },
  };
}
