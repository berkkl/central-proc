const $ = id => document.getElementById(id);
const node = (tag, text, className) => {
  const item = document.createElement(tag);
  if (text != null) item.textContent = text;
  if (className) item.className = className;
  return item;
};
const button = (text, action, className) => {
  const item = node('button', text, className);
  item.type = 'button';
  item.addEventListener('click', action);
  return item;
};
const names = { antigravity: 'Antigravity', codex: 'Codex', claude: 'Claude Code', grok: 'Grok' };
const previewLabels = new Map([['coder', 'Coder'], ['reviewer', 'Review'], ['review', 'Review'], ['scout', 'Scout']]);
const activeLabels = { antigravity: 'Brewing', codex: 'Coding', claude: 'Auditing', grok: 'Scouting' };
const roleStatus = { orchestrator: 'Brewing', coder: 'Coding', reviewer: 'Auditing', scout: 'Scouting' };
const defaultAgents = { orchestrator: 'antigravity', coder: 'codex', reviewer: 'claude', scout: '' };
const roles = ['orchestrator', ...workerRoles];
const slotNames = { ...roleLabels, reviewer: 'QA / Babysitter' };
let preferences;
try { preferences = JSON.parse(localStorage.getItem('cproc.lineup')) ?? {}; } catch { preferences = {}; }
if (typeof preferences !== 'object' || Array.isArray(preferences)) preferences = {};
const amount = Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const pct = value => value == null ? '—' : Math.round(value) + '%';
const hit = value => pct(value == null ? null : value * 100);
const basename = path => path?.split(/[\\/]/).filter(Boolean).at(-1) || path;
const burn = tokens => tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output;
const period = ms => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? seconds + 's' : seconds < 3600
    ? Math.floor(seconds / 60) + 'm ' + seconds % 60 + 's'
    : Math.floor(seconds / 3600) + 'h ' + Math.floor(seconds / 60) % 60 + 'm';
};
const clip = (text, max = 175) => text?.length > max ? text.slice(0, max).trimEnd() + '…' : text;
const state = { snapshot: null, selected: '', details: new Map(), inspect: null, tab: 'prompt', run: null,
  log: null, token: '', viewId: 0, detailView: '', pendingView: '', detailRequests: new Map(),
  refreshing: false, needsRefresh: false, stream: null, sending: false,
  view: '', zoom: null, graph: null, graphNode: '', timelineAnchors: {}, permission: 'auto' };
const friendOf = agent => state.snapshot?.friends.find(friend => friend.agent === agent);
const name = agent => friendOf(agent)?.displayName || names[agent];
const modelOf = (agent, id) => id ? friendOf(agent)?.models.find(model => model.id === id)
  ?? { id, label: id, ...modelPrice(id) } : null;
const runKey = run => run.childSessionId ? run.agent + ':' + run.childSessionId : '';
const allRuns = () => [...new Map([...state.snapshot.runs, ...state.snapshot.activeRuns].map(run => [run.id, run])).values()];
const runParent = (run, runs) => run.parentSessionId || runKey(runs.find(item => item.id === run.parentRunId) ?? {});
const flash = (message, error = false) => {
  $('order-status').textContent = message;
  $('order-status').dataset.error = error;
};

function inline(target, text) {
  const marks = /`([^`]+)`|\*\*([^*]+)\*\*|\*([^*]+)\*|\[([^\]]+)\]\(([^\s)]+)\)/g;
  let start = 0;
  for (const m of text.matchAll(marks)) {
    target.append(text.slice(start, m.index));
    if (m[1]) target.append(node('code', m[1]));
    else if (m[2]) target.append(node('strong', m[2]));
    else if (m[3]) target.append(node('em', m[3]));
    else {
      const link = node('a', m[4]);
      try {
        const href = new URL(m[5]);
        if (!['https:', 'http:'].includes(href.protocol)) throw new Error();
        link.href = href.href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        target.append(link);
      } catch { target.append(m[4]); }
    }
    start = m.index + m[0].length;
  }
  target.append(text.slice(start));
}

function markdown(text) {
  const root = node('div', null, 'markdown');
  if (!text) return root;
  const lines = text.replace(/\r/g, '').split('\n');
  let current, list, fence;
  for (const line of lines) {
    if (/^```/.test(line)) {
      if (fence) { fence = null; continue; }
      current = list = null;
      fence = node('code');
      const pre = node('pre');
      pre.append(fence);
      root.append(pre);
    } else if (fence) fence.append((fence.textContent ? '\n' : '') + line);
    else if (!line.trim()) current = list = null;
    else if (/^#{1,6}\s/.test(line)) {
      const heading = node('h' + Math.min(6, 3 + line.indexOf(' ')));
      inline(heading, line.replace(/^#+\s+/, ''));
      root.append(heading);
      current = list = null;
    } else if (/^\s*(?:[-*+] |\d+\. )/.test(line)) {
      current = null;
      const tag = /^\s*\d/.test(line) ? 'ol' : 'ul';
      if (list?.localName !== tag) { list = node(tag); root.append(list); }
      const item = node('li');
      inline(item, line.replace(/^\s*(?:[-*+] |\d+\. )/, ''));
      list.append(item);
    } else if (line.startsWith('> ')) {
      const quote = node('blockquote');
      inline(quote, line.slice(2));
      root.append(quote);
      current = list = null;
    } else {
      list = null;
      if (!current) { current = node('p'); root.append(current); }
      else current.append('\n');
      inline(current, line);
    }
  }
  return root;
}

function options(select, pairs, fallback = '', preferred = select.value) {
  const signature = JSON.stringify(pairs);
  if (select.dataset.options !== signature) {
    select.replaceChildren(...pairs.map(([value, label]) => new Option(label, value)));
    select.dataset.options = signature;
  }
  select.value = pairs.some(([value]) => value === preferred) ? preferred : fallback;
}

function focusFriend(agent) {
  const filter = $('agent-filter');
  filter.value = filter.value === agent ? '' : agent;
  if (filter.value) {
    const project = $('project-filter').value;
    const sessions = state.snapshot.sessions.filter(item => item.agent === agent && (!project || item.cwd === project));
    const session = sessions.find(item => item.active) ?? sessions[0];
    if (session) setSession(session.key);
  }
  renderSessions();
}

function friendPhase(friend) {
  return !friend.enabled ? 'Disabled' : !friend.installed && !friend.active ? 'Missing'
    : friend.active ? roleStatus[friend.role] || activeLabels[friend.agent] : 'Sipping';
}

function tightestQuota(friend) {
  const family = /gemini/i.test(friend.model) ? 'gemini' : /claude|gpt/i.test(friend.model) ? 'claude-gpt' : '';
  const matched = friend.quotas.filter(quota => !family || !quota.modelFamily || family === quota.modelFamily);
  return (matched.length ? matched : friend.quotas).reduce((best, quota) => !best || quota.remaining < best.remaining ? quota : best, null);
}

const lounge = coffeehouse($('coffeehouse'), $('lounge-tooltip'), friend => {
  const model = modelOf(friend.agent, friend.model), quota = tightestQuota(friend);
  return [friend.displayName, (roleLabels[friend.role] || friend.role) + ' · ' + friendPhase(friend),
    model ? model.label + ' · ' + model.priceLabel : 'CLI default', quota ? quota.label + ' · ' + pct(quota.remaining) + ' remaining' : 'Quota unavailable'];
}, focusFriend);

function handoffs(runs) {
  const selected = state.selected;
  if (!selected) return [];
  const index = new Map(state.snapshot.sessions.map(session => [session.key, session]));
  const arcs = new Map();
  const add = (from, to, until) => {
    const key = from + '/' + to;
    if (from && to && from !== to && until > (arcs.get(key)?.until ?? Date.now())) arcs.set(key, { from, to, until });
  };
  for (const edge of state.snapshot.delegates) {
    if (edge.parent !== selected && edge.child !== selected) continue;
    const child = index.get(edge.child);
    add(index.get(edge.parent)?.agent, child?.agent, child?.active ? (child.updatedAt + 120_000) : Math.max(edge.at, child?.updatedAt ?? 0) + 60_000);
  }
  for (const run of runs) {
    const parent = runParent(run, runs);
    const session = index.get(selected);
    if (!parent || (parent !== selected && parent !== session?.id && runKey(run) !== selected)) continue;
    const source = index.get(parent) ?? state.snapshot.sessions.find(item => item.id === parent && item.agent !== run.agent);
    add(source?.agent, run.agent, run.phase === 'running' ? Infinity : run.updatedAt + 60_000);
  }
  return [...arcs.values()];
}

let rosterSignature;
function renderFriends() {
  const runs = allRuns();
  const arcs = handoffs(runs);
  const focused = $('agent-filter').value || state.snapshot.sessions.find(item => item.key === state.selected)?.agent;
  const friends = state.snapshot.friends.map(friend => {
    const run = state.snapshot.activeRuns.find(run => run.agent === friend.agent);
    const role = run?.role || roles.find(role => slots[role].agent.value === friend.agent) || friend.role;
    return { ...friend, role, planning: role === 'orchestrator' && !arcs.some(arc => arc.from === friend.agent) };
  });
  lounge.update(friends, arcs, focused);
  const signature = JSON.stringify([friends, $('agent-filter').value]);
  if (signature === rosterSignature) return;
  rosterSignature = signature;
  const cards = friends.map(friend => {
    const card = node('article', null, 'friend');
    card.dataset.agent = friend.agent;
    card.style.setProperty('--accent', friend.color);
    const heading = node('div', null, 'friend-head');
    const title = node('div', null, 'friend-name');
    const filter = button(friend.displayName, () => focusFriend(friend.agent));
    filter.setAttribute('aria-pressed', $('agent-filter').value === friend.agent);
    title.append(filter, node('small', roleLabels[friend.role] || friend.role, 'role-badge'));
    heading.append(portrait(friend.agent, friend.color), title);
    const model = modelOf(friend.agent, friend.model);
    const readout = node('div', null, 'friend-model');
    const phase = friendPhase(friend);
    const status = node('span', null, 'friend-status');
    status.append(node('i', '', 'status-dot' + (friend.active ? ' active' : '')), ' ' + phase);
    if (friend.active && friend.startedAt) {
      const stamp = node('small');
      stamp.dataset.since = friend.startedAt;
      status.append(' · ', stamp);
    }
    const current = node('span', model?.label || 'CLI default', 'model-name');
    if (model) current.title = model.label;
    readout.append(current);
    if (model) readout.append(node('span', model.priceLabel, 'price'));
    heading.append(status);
    const meters = node('div', null, 'quota-list');
    const quota = tightestQuota(friend);
    if (!quota) meters.append(node('span', 'Quota unavailable', 'subtle'));
    else {
      const meter = node('div', null, 'quota');
      const label = node('span', quota.label);
      label.title = [quota.label, quota.plan].filter(Boolean).join(' · ');
      const reading = node('span', pct(quota.remaining));
      if (quota.resetsAt) {
        const reset = node('small');
        reset.dataset.reset = quota.resetsAt;
        reading.append(' · ', reset);
      }
      const progress = node('progress');
      progress.max = 100;
      progress.value = quota.remaining;
      progress.setAttribute('aria-label', quota.label + ' quota remaining');
      meter.append(label, reading, progress);
      meters.append(meter);
    }
    const metrics = ['5h', '7d'].map(label => label + ' ' + amount.format(burn(friend.windows[label])) + ' tokens · ' + hit(friend.cacheHit[label]) + ' cache');
    card.title = [...metrics, ...friend.quotas.map(quota => quota.label + ' · ' + pct(quota.remaining) + ' remaining')].join('\n');
    card.append(heading, readout, meters);
    return card;
  });
  $('friends').replaceChildren(...cards);
  const usable = state.snapshot.recommendedNext.filter(friend => friend.remaining != null).slice(0, 4);
  $('headroom').textContent = usable.length ? 'Headroom · ' + usable.map(item =>
    name(item.agent) + ' ' + pct(item.remaining) + ' ' + item.window + (item.idle ? '' : ' (busy)')).join('  ·  ')
    : 'Headroom · No current quota readings';
  clocks();
}

function renderSessions() {
  const { projects, sessions, delegates } = state.snapshot;
  const workspaces = projects.map(path => [path, basename(path) || path]);
  options($('workspace'), workspaces, projects[0]);
  options($('project-filter'), [['', 'All workspaces'], ...workspaces]);
  options($('agent-filter'), [['', 'All friends'], ...state.snapshot.friends.map(friend => [friend.agent, friend.displayName])]);
  const project = $('project-filter').value, agent = $('agent-filter').value;
  const term = $('search').value.trim().toLowerCase();
  const only = $('orchestrated-only').checked;
  const filtered = project || agent || term;
  const children = new Set(delegates.map(edge => edge.child));
  const waiting = delegates.reduce((map, edge) => {
    const counts = map.get(edge.parent) ?? {};
    const agent = edge.child.split(':')[0];
    counts[agent] = (counts[agent] ?? 0) + 1;
    map.set(edge.parent, counts);
    return map;
  }, new Map());
  const shown = sessions.filter(session => (!project || project === session.cwd) && (!agent || agent === session.agent)
    && (!term || [session.title, session.id, session.cwd, name(session.agent)].some(value => value?.toLowerCase().includes(term)))
    && (agent === 'grok' || term || session.agent !== 'grok' || session.turnCount > 0)
    && (!only || waiting.has(session.key)) && (filtered || !children.has(session.key)));
  $('session-count').textContent = String(shown.length);
  if (!state.selected) {
    const previous = sessionStorage.getItem('cproc.session');
    const selected = sessions.find(session => session.key === previous) ?? shown[0];
    if (selected) setSession(selected.key);
  }
  $('sessions').replaceChildren(...(shown.length ? shown.map(session => {
    const entry = button('', () => { setSession(session.key); renderSessions(); }, 'session');
    entry.setAttribute('aria-current', state.selected === session.key);
    entry.append(node('span', session.title, 'session-title'),
      node('span', (session.active ? '● ' : '') + name(session.agent) + (session.cwd ? ' · ' + basename(session.cwd) : ''), 'session-meta'));
    if (waiting.has(session.key)) {
      const chips = node('span', null, 'chips');
      for (const [agent, count] of Object.entries(waiting.get(session.key))) chips.append(node('span', count + ' ' + name(agent), 'chip'));
      entry.append(chips);
    }
    return entry;
  }) : [node('p', 'No sessions match these filters.', 'empty')]));
  renderFriends();
  composerState();
  void loadDetail();
}

function clocks() {
  const now = Date.now();
  for (const item of document.querySelectorAll('[data-since]')) item.textContent = period(now - Number(item.dataset.since));
  for (const item of document.querySelectorAll('[data-reset]')) {
    const remaining = Number(item.dataset.reset) - now;
    item.textContent = remaining > 0 ? 'reset ' + period(remaining) : 'reset due';
  }
}

async function request(path, options = {}) {
  const headers = new Headers(options.headers);
  if (state.token) headers.set('Authorization', 'Bearer ' + state.token);
  const response = await fetch(path, { ...options, headers });
  if (response.status === 401) {
    if (!$('auth').open) $('auth').showModal();
    throw new Error('Enter the dashboard Bearer token.');
  }
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'Request failed.');
  return response;
}
const get = async path => (await request(path)).json();
const sessionPath = key => '/api/sessions/' + key.split(':', 1)[0] + '/' + encodeURIComponent(key.slice(key.indexOf(':') + 1));

function setSession(key) {
  if (state.selected === key) return;
  state.selected = key;
  sessionStorage.setItem('cproc.session', key);
  state.viewId++;
  state.detailView = state.pendingView = '';
  state.inspect = null;
  state.log = null;
  state.graph = null;
  state.graphNode = '';
  state.zoom = null;
  $('story').hidden = true;
  $('flow').scrollTop = 0;
  $('flow').scrollLeft = 0;
  $('flow').replaceChildren(node('p', 'Loading this session…', 'empty'));
  renderInspector();
}

function fetchDetail(key, updatedAt) {
  const cached = state.details.get(key);
  if (cached?.updatedAt === updatedAt) return cached;
  const requestKey = JSON.stringify([key, updatedAt]);
  if (!state.detailRequests.has(requestKey)) {
    state.detailRequests.set(requestKey, get(sessionPath(key)).finally(() => state.detailRequests.delete(requestKey)));
  }
  return state.detailRequests.get(requestKey);
}

async function loadDetail() {
  const key = state.selected;
  if (!key) return;
  const { sessions, delegates, friends } = state.snapshot;
  const runs = allRuns();
  const edges = delegates.filter(edge => edge.parent === key || edge.child === key);
  const keys = new Set([key, ...edges.filter(edge => edge.parent === key).map(edge => edge.child)]);
  const summaries = sessions.filter(session => keys.has(session.key));
  const parent = sessions.find(item => item.key === key);
  const relevant = runs.filter(run => keys.has(runKey(run)) || [key, parent?.id].includes(runParent(run, runs)));
  const view = JSON.stringify([summaries.map(({ key, updatedAt, active, title }) => [key, updatedAt, active, title]),
    edges, friends.map(({ displayName, role, color, models }) => [displayName, role, color, models.map(model => [model.id, model.label, model.priceLabel])]),
    relevant.map(run => [run.id, run.role, run.model, run.phase, runKey(run), run.phase === 'running' ? null : run.updatedAt])]);
  if (view === state.pendingView || (!state.pendingView && view === state.detailView)) return;
  const version = ++state.viewId;
  state.pendingView = view;
  try {
    const details = await Promise.all(summaries.map(async ({ key, updatedAt }) => [key, await fetchDetail(key, updatedAt)]));
    if (version !== state.viewId || key !== state.selected) return;
    state.details = new Map(details);
    state.detailView = view;
    renderFlow();
    renderInspector();
  } catch (error) {
    if (version === state.viewId && !state.details.has(key)) $('flow').replaceChildren(node('p', 'Could not load session details.', 'empty'));
  } finally {
    if (version === state.viewId) state.pendingView = '';
  }
}

function inspect(key, turnId, tab, run = null, worker = false) {
  state.inspect = { key, turnId, run, worker };
  state.tab = tab;
  state.log = null;
  renderInspector();
}

function branchesFor(session, key) {
  const runs = allRuns();
  const time = Date.now();
  const make = (edge, run, child) => {
    const agent = child?.agent ?? run.agent;
    const active = !!(child?.active || run?.phase === 'running');
    return { ...edge, key: edge.child, session: child, run, agent, active,
      role: run?.role || friendOf(agent)?.role, model: run?.model || child?.model,
      start: child?.startedAt ?? run.startedAt, end: active ? time : child?.updatedAt ?? run.updatedAt };
  };
  const finished = state.snapshot.delegates.filter(edge => edge.parent === key && state.details.has(edge.child)).map(edge =>
    make(edge, runs.find(run => runKey(run) === edge.child), state.details.get(edge.child)));
  for (const run of runs) {
    if (![key, session.id].includes(runParent(run, runs)) || finished.some(branch => branch.key === runKey(run))) continue;
    const turn = session.turns.findLast(item => item.at <= run.startedAt) ?? session.turns[0];
    if (!turn) continue;
    const overlapping = finished.find(branch => branch.turnId === turn.id && run.startedAt <= branch.end && branch.start <= (run.phase === 'running' ? time : run.updatedAt));
    finished.push(make({ turnId: turn.id, group: overlapping?.group || run.id, method: 'dispatched' }, run));
  }
  return finished;
}

function zoomGraph(value, reset = false) {
  const view = state.graph;
  if (!view) return;
  const flow = $('flow');
  const current = view.graph.clientWidth;
  const middle = current ? (flow.scrollLeft + flow.clientWidth / 2) / current : .5;
  const ratio = value ?? Math.max(.72, Math.min(1.2, (flow.clientWidth - 32) / view.width));
  view.graph.setAttribute('width', Math.round(view.width * ratio));
  view.graph.setAttribute('height', Math.round(view.height * ratio));
  flow.scrollLeft = Math.max(0, (reset ? .5 : middle) * view.graph.clientWidth - flow.clientWidth / 2);
}

function jumpTo(id) {
  const flow = $('flow');
  const target = state.graph ? state.graph.card(state.graph.anchors[id]) : state.timelineAnchors[id];
  if (!target) return;
  if (state.graph) target.focus({ preventScroll: true });
  const box = target.getBoundingClientRect(), viewport = flow.getBoundingClientRect();
  flow.scrollTop += box.top - viewport.top - 12;
  if (state.graph) flow.scrollLeft += (box.left + box.width / 2) - (viewport.left + flow.clientWidth / 2);
  target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function message(label, text, key, turn, tab) {
  const item = node('div', null, 'message ' + (tab === 'prompt' ? 'user' : ''));
  const heading = node('div', null, 'message-title');
  heading.append(node('strong', label), button('Inspect', () => inspect(key, turn.id, tab)));
  item.append(heading, markdown(text));
  return item;
}

function workers(parent, group) {
  const list = node('div', null, 'workers');
  for (const branch of group) {
    const child = branch.session;
    if (!child) {
      const worker = button('', () => inspect(null, null, 'tools', branch.run.id, true), 'worker');
      worker.append(node('strong', name(parent.agent) + ' → ' + name(branch.agent)),
        node('span', (branch.active ? 'Live' : branch.run.phase) + ' · dispatched', 'subtle'));
      list.append(worker);
      continue;
    }
    const first = child.turns.find(turn => turn.prompt);
    const last = child.turns.at(-1);
    const worker = button('', () => inspect(branch.key, first?.id, 'prompt', branch.run?.id, true), 'worker');
    const duration = Math.max(0, (last?.endedAt ?? child.updatedAt) - child.startedAt);
    const active = branch.active;
    const status = node('span', (active ? activeLabels[child.agent] : 'Session recorded') + ' · ', 'subtle');
    const timestamp = node('span', period(duration));
    if (active) timestamp.dataset.since = child.startedAt;
    status.append(timestamp, ' · ' + child.turns.reduce((sum, turn) => sum + turn.tools.length, 0) + ' tools');
    const tokens = child.efficiency.tokens;
    worker.append(node('strong', name(parent.agent) + ' → ' + name(child.agent)), status,
      node('p', clip(first?.prompt) || 'Prompt unavailable'), node('span', amount.format(burn(tokens)) + ' tokens · ' + hit(child.efficiency.cacheHit) + ' cache', 'chip'));
    if (last?.response) {
      const label = previewLabels.get(branch.role?.toLowerCase()) || 'Output';
      worker.append(node('p', label + ' · ' + clip(last.response), 'verdict'));
    }
    list.append(worker);
  }
  return list;
}

function renderFlow() {
  const root = $('flow'), key = state.selected, session = state.details.get(key);
  if (!session) return;
  const summary = state.snapshot.sessions.find(item => item.key === key);
  const branches = branchesFor(session, key);
  const run = allRuns().find(item => runKey(item) === key && item.target);
  const orchestrated = !!(branches.length || run?.target === 'orchestrate' || (!run && friendOf(session.agent)?.isOrchestrator));
  const graph = (state.view || (orchestrated ? 'graph' : 'timeline')) === 'graph';
  $('story').hidden = false;
  $('story-line').textContent = storyLine(session, branches, orchestrated, name);
  $('view-graph').setAttribute('aria-pressed', graph);
  $('view-timeline').setAttribute('aria-pressed', !graph);
  $('graph-zoom').hidden = !graph;
  $('story').querySelector('[data-jump="delegations"]').disabled = !branches.length;
  root.classList.toggle('graph-flow', graph);
  if (graph) {
    const scroll = root.scrollTop, left = root.scrollLeft;
    const existing = state.graph;
    const info = (agent, model) => ({ name: name(agent), color: friendOf(agent)?.color, model: modelOf(agent, model) });
    info.tokens = samples => {
      const total = samples.reduce((sum, sample) => sum + burn(sample), 0);
      return total ? amount.format(total) + ' tok' : '';
    };
    state.graph = storyGraph(session, branches, info, item => {
      state.graphNode = item.id;
      state.graph.select(item.id);
      inspect(item.worker ? item.key : key, item.turnId, item.tab, item.run, !!item.worker);
    });
    state.graph.select(state.graphNode);
    root.replaceChildren(state.graph.graph);
    zoomGraph(state.zoom, !existing);
    if (existing) root.scrollLeft = left;
    root.scrollTop = scroll;
    return;
  }
  state.graph = null;
  const groupsByTurn = byTurn(branches);
  const title = node('div', null, 'flow-title');
  title.append(node('h3', clip(summary?.title || session.title || name(session.agent), 95)),
    node('span', summary?.active ? activeLabels[session.agent] : name(session.agent), 'chip'));
  const parts = [title];
  state.timelineAnchors = { start: title, latest: title };
  for (const turn of session.turns) {
    const row = node('article', null, 'turn');
    if (turn.prompt) row.append(message('You', turn.prompt, key, turn, 'prompt'));
    const groups = groupsByTurn.get(turn.id);
    const hasWorkers = !!groups?.size;
    const response = message(hasWorkers ? 'Orchestrator · ' + name(session.agent) : name(session.agent),
      hasWorkers ? '' : turn.response, key, turn, 'response');
    if (turn.tools.length) {
      const pills = node('div', null, 'chips');
      const labels = new Set(turn.tools.map(tool => tool.name));
      for (const label of [...labels].slice(0, 5)) pills.append(node('span', label, 'chip'));
      pills.append(button(turn.tools.length + ' tool records', () => inspect(key, turn.id, 'tools'), 'tool-log'));
      response.append(pills);
    }
    if (turn.thinking) {
      const details = node('details');
      details.append(node('summary', 'Thinking'), markdown(turn.thinking));
      response.append(details);
    }
    if (!turn.response && !turn.thinking && !turn.tools.length) response.append(node('p', summary?.active ? 'Waiting for a response…' : 'No response recorded.', 'subtle'));
    row.append(response);
    for (const group of groups?.values() ?? []) {
      const heading = node('h4', group.length > 1 ? 'Prompt Sent · Parallel workers' : 'Prompt Sent · Worker', 'delegation-title');
      state.timelineAnchors.delegations ??= heading;
      row.append(heading, workers(session, group));
    }
    if (hasWorkers && turn.response) row.append(message('Synthesis', turn.response, key, turn, 'response'));
    parts.push(row);
    state.timelineAnchors.latest = row;
  }
  if (session.efficiency.hints.length) {
    const hints = node('ul', null, 'hints');
    hints.append(...session.efficiency.hints.map(hint => node('li', hint)));
    parts.push(hints);
  }
  const scroll = root.scrollTop;
  const open = [...root.querySelectorAll('details')].map(item => item.open);
  root.replaceChildren(...parts);
  root.querySelectorAll('details').forEach((item, i) => { item.open = !!open[i]; });
  root.scrollTop = scroll;
  clocks();
}

function renderInspector() {
  const root = $('inspect');
  const selected = state.inspect;
  const session = state.details.get(selected ? selected.key : state.selected);
  const turn = selected?.worker && state.tab === 'prompt' ? session?.turns.find(item => item.prompt)
    : selected?.worker && state.tab === 'response' ? session?.turns.findLast(item => item.response)
    : selected?.turnId ? session?.turns.find(item => item.id === selected.turnId)
    : session?.turns.findLast(item => item.prompt || item.response || item.tools.length);
  for (const tab of document.querySelectorAll('[data-tab]')) tab.setAttribute('aria-selected', tab.dataset.tab === state.tab);
  root.setAttribute('aria-labelledby', 'tab-' + state.tab);
  const scroll = root.scrollTop;
  if (state.tab === 'tools') {
    const tools = selected?.worker && session ? session.turns.flatMap(item => item.tools) : turn?.tools ?? [];
    root.replaceChildren(node('h3', session ? name(session.agent) + ' tools' : 'Order output'));
    for (const tool of tools) {
      const block = node('div', null, 'tool');
      const details = node('details');
      details.append(node('summary', tool.name + (tool.error ? ' · Error' : ''), tool.error ? 'error' : ''));
      if (tool.input) details.append(node('pre', tool.input));
      if (tool.output) details.append(node('pre', tool.output));
      if (tool.durationSec != null) details.append(node('p', 'Duration · ' + period(tool.durationSec * 1000), 'subtle'));
      block.append(details);
      const candidate = tool.taskLogPath;
      if (candidate || tool.taskId) block.append(button('Tail task log', () => {
        state.log = { path: candidate, taskId: tool.taskId, session: session.id };
        void updateLog();
      }, 'tool-log'));
      root.append(block);
    }
    if (!tools.length && !selected?.run) root.append(node('p', 'No tools recorded.', 'empty'));
    const log = node('pre', '', 'log');
    log.id = 'live-log';
    log.hidden = !state.log && !selected?.run;
    if (!log.hidden) log.textContent = 'Waiting for output…';
    root.prepend(log);
    if (!log.hidden) void updateLog();
  } else if (!turn && !session) root.replaceChildren(node('p', 'Select a turn or a worker to inspect it.', 'empty'));
  else if (state.tab === 'prompt' || state.tab === 'response') {
    const text = turn?.[state.tab];
    root.replaceChildren(node('h3', name(session.agent)), text ? markdown(text) : node('p', 'Nothing recorded for this tab.', 'empty'));
  } else {
    const labels = { input: 'Uncached input', cacheRead: 'Cache read', cacheWrite: 'Cache write', output: 'Output', reasoning: 'Reasoning' };
    const turnOnly = !!selected?.turnId && !selected.worker && !!turn;
    const tokens = turnOnly ? Object.fromEntries(Object.keys(labels).map(key =>
      [key, turn.samples.reduce((sum, sample) => sum + sample[key], 0)])) : session.efficiency.tokens;
    const total = tokens.input + tokens.cacheRead + tokens.cacheWrite;
    const rows = Object.entries(labels).map(([key, label]) => [label, tokens[key].toLocaleString()]);
    rows.push(['Cache hit', hit(total ? tokens.cacheRead / total : null)]);
    if (!turnOnly) {
      for (const [label, window] of Object.entries(session.windows)) rows.push([label + ' token burn', burn(window).toLocaleString()]);
      if (session.reportedTotal) rows.push(['CLI reported total', session.reportedTotal.toLocaleString()]);
    }
    const data = node('dl', null, 'metrics');
    for (const [label, value] of rows) data.append(node('dt', label), node('dd', value));
    const list = node('ul', null, 'hints');
    if (!turnOnly) list.append(...session.efficiency.hints.map(hint => node('li', hint)));
    root.replaceChildren(node('h3', name(session.agent) + (turnOnly ? ' turn totals' : ' session totals')), data, list);
  }
  root.scrollTop = scroll;
}

async function updateLog() {
  const target = $('live-log');
  if (!target || state.tab !== 'tools') return;
  const task = state.log, run = task ? null : state.inspect?.run;
  if (!run && !task) return;
  const part = task?.taskId?.split('/').at(-1)?.replace(/^task-/i, '');
  const candidates = run ? ['/api/runs/' + run + '/log'] : [
    task.path, part && 'brain/' + task.session + '/.system_generated/tasks/task-' + part + '.log',
    part && 'brain/' + task.session + '/.system_generated/logs/tasks/task-' + part + '.log',
    part && 'tasks/task-' + part + '.log',
  ].filter(Boolean).map(path => '/api/task-log?' + new URLSearchParams({ path, session: task.session }));
  let output;
  for (const url of candidates) {
    try { ({ output } = await get(url)); break; } catch { /* Try the next known task folder. */ }
  }
  if (target !== $('live-log') || run !== (state.log ? null : state.inspect?.run) || task !== state.log) return;
  const nearEnd = target.scrollHeight - target.scrollTop - target.clientHeight < 35;
  target.hidden = false;
  const text = output == null ? 'Live log unavailable.' : output || 'Waiting for output…';
  if (target.textContent !== text) target.textContent = text;
  if (nearEnd) target.scrollTop = target.scrollHeight;
}

function selectedRun() {
  const selected = state.snapshot?.sessions.find(session => session.key === state.selected);
  return state.run ?? (selected && state.snapshot.activeRuns.find(run => run.stoppable
    && (run.agent === selected.agent && run.childSessionId === selected.id
      || [selected.key, selected.id].includes(runParent(run, allRuns()))))?.id);
}

const slots = Object.fromEntries(roles.map(role => {
  const slot = node('div', null, 'team-slot');
  slot.dataset.role = role;
  const heading = node('label', slotNames[role], 'slot-title');
  const agent = node('select'), model = node('select');
  agent.setAttribute('aria-label', slotNames[role] + ' agent');
  model.setAttribute('aria-label', slotNames[role] + ' model');
  heading.append(agent);
  slot.append(heading, model);
  $('team-slots').append(slot);
  agent.addEventListener('change', () => {
    preferences[role] = { agent: agent.value };
    renderLineup();
    saveLineup(role);
    renderFriends();
    composerState();
  });
  model.addEventListener('change', () => { saveLineup(role); composerState(); });
  return [role, { agent, model }];
}));

function saveLineup(role) {
  preferences[role] = { agent: slots[role].agent.value, model: slots[role].model.value };
  try { localStorage.setItem('cproc.lineup', JSON.stringify(preferences)); } catch { /* Keep the lineup for this page. */ }
}

function renderLineup() {
  const available = state.snapshot.friends.filter(friend => friend.enabled && friend.installed);
  const agentOptions = available.map(friend => [friend.agent, friend.displayName]);
  for (const role of roles) {
    const { agent, model } = slots[role];
    const preferred = preferences[role]?.agent ?? (role === 'orchestrator'
      ? available.find(friend => friend.isOrchestrator)?.agent ?? defaultAgents[role] : defaultAgents[role]);
    options(agent, role === 'orchestrator' ? agentOptions : [['', role === 'scout' ? 'Off' : 'None'], ...agentOptions],
      role === 'orchestrator' ? available[0]?.agent : '', preferred);
    agent.disabled = !available.length;
    const models = friendOf(agent.value)?.models ?? [];
    const preferredModel = preferences[role]?.agent === agent.value ? preferences[role].model : undefined;
    const defaultModel = role === 'coder' ? models.find(item => item.id === 'gpt-6.2-sol') ?? models.find(item => item.priceTier === 3)
      : role === 'reviewer' ? models.find(item => item.id === 'sonnet') ?? models.find(item => item.id === 'opus') : undefined;
    const modelOptions = [['', 'CLI default'], ...models.map(item => [item.id, item.label + ' · ' + item.priceLabel])];
    const fallbackModel = defaultModel?.id ?? '';
    options(model, modelOptions, fallbackModel, preferredModel ?? fallbackModel);
    model.disabled = !agent.value || !models.length;
    const active = models.find(item => item.id === model.value);
    model.title = active?.description || '';
  }
}

function selectedTeam() {
  return Object.fromEntries(roles.filter(role => slots[role].agent.value).map(role => [role,
    { agent: slots[role].agent.value, model: slots[role].model.value || undefined }]));
}

function composerState() {
  const selected = state.snapshot?.sessions.find(session => session.key === state.selected);
  const target = $('target').value, team = selectedTeam();
  const member = team[target === 'orchestrate' ? 'orchestrator' : target];
  const canContinue = selected && selected.agent === member?.agent && selected.cwd === $('workspace').value;
  $('mode').options[1].disabled = !canContinue;
  if (!canContinue) $('mode').value = 'new';
  $('permission').disabled = target === 'reviewer';
  $('permission').value = target === 'reviewer' ? 'safe' : state.permission;
  const safeTeam = target === 'orchestrate' && state.permission === 'safe';
  const note = safeTeam ? teamSafeNote : target === 'scout' && !member ? 'Scout is Off. Choose a Scout agent in the team lineup to send a direct Scout order.'
    : target === 'reviewer' ? 'QA audits use Safe permission so the reviewer can inspect the workspace without changing files.' : '';
  $('order-note').textContent = note;
  $('order-note').hidden = !note;
  $('team-preview').hidden = target !== 'orchestrate' || safeTeam || !team.orchestrator;
  $('contract').textContent = $('team-preview').hidden ? '' : teamContract(team, state.permission);
  $('prompt').placeholder = target === 'orchestrate' ? 'What should the team work on?' : 'What should the ' + roleLabels[target].toLowerCase() + ' do?';
  const run = selectedRun();
  $('send').disabled = state.sending || !!run || safeTeam || !member || !team.orchestrator || !$('workspace').value;
  $('stop').disabled = !run;
}

function connection(live, label) {
  const pill = $('connection');
  pill.dataset.live = live;
  pill.replaceChildren(node('i'), ' ' + label);
}

async function refresh() {
  if (state.refreshing) { state.needsRefresh = true; return; }
  state.refreshing = true;
  try {
    const snapshot = await get('/api/snapshot');
    state.snapshot = snapshot;
    connection(true, 'Live · Local data');
    const ours = snapshot.runs.find(run => run.id === state.run);
    if (ours && state.inspect?.run === ours.id && state.selected === state.orderOrigin && runKey(ours) !== state.selected
      && snapshot.sessions.some(session => session.key === runKey(ours))) {
      const log = state.inspect;
      setSession(runKey(ours));
      state.inspect = log;
      renderInspector();
    }
    if (ours && ours.phase !== 'running') {
      state.run = null;
      flash(ours.phase === 'done' ? 'Order complete' : ours.phase === 'stopped' ? 'Order stopped' : 'Order failed · see the live log', ours.phase === 'failed');
    }
    if (state.selected && !snapshot.sessions.some(session => session.key === state.selected)) {
      state.selected = '';
      state.inspect = null;
      state.viewId++;
      state.detailView = state.pendingView = '';
      state.graph = null;
      $('story').hidden = true;
      sessionStorage.removeItem('cproc.session');
      $('flow').replaceChildren(node('p', 'The selected session is no longer available.', 'empty'));
    }
    renderLineup();
    renderSessions();
  } catch {
    connection(false, $('auth').open ? 'Token required' : 'Reconnecting…');
    if (!$('auth').open && !state.stream?.signal.aborted) state.stream?.abort('snapshot unavailable');
  }
  finally {
    state.refreshing = false;
    if (state.needsRefresh) { state.needsRefresh = false; void refresh(); }
  }
}

async function connect() {
  state.stream?.abort();
  const stream = new AbortController();
  state.stream = stream;
  try {
    const response = await request('/api/events', { signal: stream.signal });
    if ($('auth').open) $('auth').close();
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    while (!stream.signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      const messages = buffer.split('\n\n');
      buffer = messages.pop();
      if (messages.some(message => message.startsWith('event: update'))) void refresh();
    }
  } catch { /* Reconnect after an interrupted event stream. */ }
  finally {
    if (state.stream === stream) {
      connection(false, $('auth').open ? 'Token required' : 'Reconnecting…');
      if (!$('auth').open) setTimeout(() => { if (state.stream === stream) void connect(); }, 1800);
    }
  }
}

$('auth-form').addEventListener('submit', event => {
  event.preventDefault();
  state.token = $('token').value;
  $('token').value = '';
  void connect();
});
for (const id of ['search', 'project-filter', 'agent-filter', 'orchestrated-only']) $(id).addEventListener('input', () => {
  if (!state.snapshot) return;
  renderSessions();
});
$('workspace').addEventListener('change', composerState);
$('target').addEventListener('change', () => {
  if ($('target').value === 'orchestrate') state.permission = 'auto';
  composerState();
});
$('permission').addEventListener('change', () => { state.permission = $('permission').value; composerState(); });
$('lounge-toggle').addEventListener('click', () => {
  const visible = $('lounge').hidden;
  $('lounge').hidden = !visible;
  $('lounge-toggle').setAttribute('aria-expanded', visible);
  $('lounge-toggle').textContent = visible ? 'Collapse lounge' : 'Expand lounge';
  lounge.setVisible(visible);
});
for (const view of ['graph', 'timeline']) $('view-' + view).addEventListener('click', () => {
  state.view = view;
  $('flow').scrollTop = $('flow').scrollLeft = 0;
  renderFlow();
});
for (const item of document.querySelectorAll('[data-jump]')) item.addEventListener('click', () => jumpTo(item.dataset.jump));
for (const item of document.querySelectorAll('[data-zoom]')) item.addEventListener('click', () => {
  if (!state.graph) return;
  const ratio = state.graph.graph.clientWidth / state.graph.width;
  state.zoom = item.dataset.zoom === 'fit' ? null : Math.min(2, Math.max(.55, ratio * (item.dataset.zoom === 'in' ? 1.18 : 1 / 1.18)));
  zoomGraph(state.zoom, item.dataset.zoom === 'fit');
});
new ResizeObserver(() => { if (state.graph && state.zoom == null) zoomGraph(null, true); }).observe($('flow'));
for (const tab of document.querySelectorAll('[data-tab]')) tab.addEventListener('click', () => {
  state.tab = tab.dataset.tab;
  renderInspector();
});
$('prompt').addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
    event.preventDefault();
    if (!$('send').disabled) $('composer').requestSubmit();
  }
});
$('send-shortcut').textContent = /^Mac/i.test(navigator.platform) ? '⌘↵' : 'Ctrl↵';
$('composer').addEventListener('submit', async event => {
  event.preventDefault();
  if ($('send').disabled || !$('prompt').value.trim()) return;
  state.sending = true;
  composerState();
  const continueSession = $('mode').value === 'continue';
  const target = $('target').value, team = selectedTeam(), member = team[target === 'orchestrate' ? 'orchestrator' : target];
  state.orderOrigin = state.selected;
  const body = {
    ...member, target, team, cwd: $('workspace').value, prompt: $('prompt').value,
    resume: continueSession ? state.selected.slice(state.selected.indexOf(':') + 1) : undefined,
    permission: target === 'reviewer' ? 'safe' : $('permission').value,
  };
  try {
    const response = await request('/api/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const run = await response.json();
    state.run = run.id;
    $('prompt').value = '';
    flash('Order brewing · ' + name(run.agent));
    inspect('', null, 'tools', run.id);
    void refresh();
  } catch (error) { flash(error.message, true); }
  finally { state.sending = false; composerState(); }
});
$('stop').addEventListener('click', async () => {
  const id = selectedRun();
  if (!id) return;
  $('stop').disabled = true;
  try {
    await request('/api/runs/' + id + '/stop', { method: 'POST' });
    flash('Stopping order…');
  } catch (error) { flash(error.message, true); composerState(); }
});

setInterval(() => { if (!document.hidden) { clocks(); void updateLog(); } }, 1500);
void connect();
import { coffeehouse, portrait } from './coffeehouse.js';
import { byTurn, storyGraph, storyLine } from './graph.js';
import { modelPrice, roleLabels, teamContract, teamSafeNote, workerRoles } from './shared.js';

