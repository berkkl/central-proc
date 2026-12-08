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
const lineupKey = cwd => cwd ? 'cproc.lineup:' + cwd : 'cproc.lineup';
function readLineup(cwd) {
  try {
    const saved = JSON.parse(localStorage.getItem(lineupKey(cwd)));
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) return saved;
  } catch { /* Use the default lineup when storage is unavailable. */ }
}
const defaultLineup = readLineup() ?? {};
let preferences = { ...defaultLineup };
const amount = Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const usd = (value, digits = 2) => '~$' + (value ?? 0).toFixed(digits);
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
  view: '', zoom: null, graph: null, graphNode: '', timelineAnchors: {}, permission: 'auto',
  expanded: new Set(), titleKeys: [], titleBusy: false, projects: new Map(), projectCwd: '', renameKey: '' };
const friendOf = agent => state.snapshot?.friends.find(friend => friend.agent === agent);
const name = agent => friendOf(agent)?.displayName || names[agent] || agent;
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

function tableCells(line) {
  const cells = [''];
  // Keep escaped pipes and inline code inside the current cell.
  for (const token of line.trim().match(/\\[\\|]|`[^`]+`|[^`\\|]+|./g) ?? []) {
    if (token === '|') cells.push('');
    else cells[cells.length - 1] += token === '\\\\' ? '\\' : token.replaceAll('\\|', '|');
  }
  if (cells.length === 1) return [];
  if (cells[0] === '') cells.shift();
  if (cells.at(-1) === '') cells.pop();
  return cells.map(cell => cell.trim());
}

function appendMarkdownTable(root, lines, start) {
  if (!lines[start].includes('|') || !/^ *[:|\-][\t :|\-]*$/.test(lines[start + 1] ?? '')) return;
  const headers = tableCells(lines[start]);
  const dividers = tableCells(lines[start + 1]);
  if (!headers.length || headers.length !== dividers.length || !dividers.every(cell => /^:?-+:?$/.test(cell))) return;

  const alignments = dividers.map(cell => cell.endsWith(':') ? (cell.startsWith(':') ? 'center' : 'right') : 'left');
  const scroll = node('div', null, 'markdown-table');
  scroll.tabIndex = 0;
  scroll.setAttribute('role', 'group');
  scroll.setAttribute('aria-label', 'Scrollable table');
  const table = node('table');
  const appendRow = (section, values, tag) => {
    const row = section.insertRow();
    for (const [i, alignment] of alignments.entries()) {
      const cell = node(tag);
      if (tag === 'th') cell.scope = 'col';
      cell.dataset.align = alignment;
      inline(cell, values[i] ?? '');
      row.append(cell);
    }
  };
  appendRow(table.createTHead(), headers, 'th');
  const body = table.createTBody();
  let next = start + 2;
  while (next < lines.length && lines[next].includes('|')) {
    if (/^\s*(?:#{1,6}\s|>|[-*+]\s|\d+\.\s|`{3,}|~{3,})/.test(lines[next])) break;
    const cells = tableCells(lines[next]);
    if (!cells.length) break;
    appendRow(body, cells, 'td');
    next++;
  }
  scroll.append(table);
  root.append(scroll);
  return next - 1;
}

function markdown(text) {
  const root = node('div', null, 'markdown');
  if (!text) return root;
  const lines = text.replace(/\r/g, '').split('\n');
  let current, list, fence, fenceMarker;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1].startsWith(fenceMarker) && !marker[2].trim()) fence = null;
      else fence.append(line + '\n');
      continue;
    }
    if (marker) {
      current = list = null;
      fenceMarker = marker[1];
      fence = node('code');
      const pre = node('pre');
      pre.append(fence);
      root.append(pre);
    } else if (!line.trim()) current = list = null;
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
      const tableEnd = appendMarkdownTable(root, lines, i);
      if (tableEnd !== undefined) {
        current = null;
        i = tableEnd;
        continue;
      }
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
    : friend.active ? (Object.hasOwn(roleStatus, friend.role) ? roleStatus[friend.role] : activeLabels[friend.agent] || 'Working') : 'Sipping';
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
  const friends = state.snapshot.friends.filter(friend => friend.enabled).map(friend => {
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
    title.append(filter, node('small', Object.hasOwn(roleLabels, friend.role) ? roleLabels[friend.role] : friend.role, 'role-badge'));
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
  $('friends').replaceChildren(...(cards.length ? cards : [button('Set up a friend', openSetup, 'secondary')]));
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
  const parents = new Map(delegates.filter(edge => !edge.live).map(edge => [edge.child, edge.parent]));
  const workers = delegates.reduce((map, edge) => {
    const list = map.get(edge.parent) ?? [];
    list.push(edge);
    map.set(edge.parent, list);
    return map;
  }, new Map());
  const matches = sessions.filter(session => (!project || project === session.cwd) && (!agent || agent === session.agent)
    && (!term || [session.title, session.id, session.cwd, name(session.agent)].some(value => value?.toLowerCase().includes(term)))
    && (agent === 'grok' || term || session.agent !== 'grok' || session.turnCount > 0)
    && (!only || workers.has(session.key) || parents.has(session.key)));
  const matched = new Set(matches.map(session => session.key));
  const roots = matches.filter(session => !matched.has(parents.get(session.key)));
  const filtered = !!(project || agent || term);
  if (!state.selected) {
    const previous = sessionStorage.getItem('cproc.session');
    const selected = sessions.find(session => session.key === previous) ?? roots[0];
    if (selected) setSession(selected.key);
  }
  const visible = [];
  const rowFor = (session, nested = false) => {
    visible.push(session);
    const group = node('div', null, 'session-group');
    const row = node('div', null, 'session-row');
    const entry = button('', () => { setSession(session.key); renderSessions(); }, 'session');
    entry.setAttribute('aria-current', state.selected === session.key);
    const meta = node('span', null, 'session-row-meta');
    meta.append(node('span', (session.active ? '● ' : '') + name(session.agent) + (session.cwd ? ' · ' + basename(session.cwd) : ''), 'session-meta'));
    if (parents.has(session.key)) meta.append(node('span', roleLabels[session.role] || { qa: 'QA', review: 'QA' }[session.role] || session.role || 'Worker', 'chip'));
    meta.append(node('span', usd(session.costUsd), 'chip cost-chip'));
    entry.append(node('span', (nested ? '↳ ' : '') + session.title, 'session-title'), meta);
    row.append(entry);
    const badge = parentBadge(session.key);
    if (badge) row.append(badge);
    const edges = workers.get(session.key) ?? [];
    const children = edges.filter(edge => edge.live || matched.has(edge.child));
    const open = state.expanded.has(session.key) || (filtered && !state.expanded.has('closed/' + session.key));
    if (children.length) {
      const toggle = button((open ? '▾ ' : '▸ ') + children.length + (children.length === 1 ? ' worker' : ' workers'), () => {
        if (open) { state.expanded.delete(session.key); state.expanded.add('closed/' + session.key); }
        else { state.expanded.add(session.key); state.expanded.delete('closed/' + session.key); }
        renderSessions();
      }, 'worker-toggle');
      toggle.setAttribute('aria-expanded', open);
      row.append(toggle);
    }
    group.append(row);
    if (open && children.length) {
      const list = node('div', null, 'session-children');
      for (const edge of children) {
        if (edge.live) list.append(button('↳ ' + name(edge.live.agent) + ' · Running…', () => {
          setSession(session.key);
          inspect(session.key, edge.turnId, 'tools', null, false, edge.live.toolId);
          renderSessions();
        }, 'worker-toggle'));
        else list.append(rowFor(sessionSummary(edge.child), true));
      }
      group.append(list);
    }
    return group;
  };
  $('sessions').replaceChildren(...(roots.length ? roots.map(session => rowFor(session)) : [node('p', 'No sessions match these filters.', 'empty')]));
  $('session-count').textContent = String(visible.length);
  state.titleKeys = [...roots, ...visible.filter(session => parents.has(session.key))]
    .filter((session, index, list) => !session.titleSource && list.indexOf(session) === index).slice(0, 10).map(session => session.key);
  renderSessionHeading();
  renderFriends();
  syncProject();
  composerState();
  renderHandoff();
  void loadDetail();
}

function parentBadge(key, continuedFrom) {
  const edge = state.snapshot?.delegates.find(item => item.child === key && !item.live);
  const parent = sessionSummary(edge?.parent ?? continuedFrom);
  return parent && button((edge ? 'Child of ' : 'Continued from ') + clip(parent.title, 44) + ' ↗', () => {
    if (state.view === 'handoff') state.view = '';
    setSession(parent.key);
    renderSessions();
    renderFlow();
  }, 'parent-jump');
}

function renderSessionHeading() {
  const selected = sessionSummary(state.selected);
  const visible = !!selected && state.view !== 'handoff';
  $('session-heading').hidden = !visible;
  $('title-recent').disabled = state.titleBusy || !state.titleKeys.length;
  if (!visible) return;
  $('selected-title').textContent = selected.title;
  const badge = parentBadge(selected.key, selected.continuedFrom);
  $('selected-parent').replaceChildren(...(badge ? [badge] : []));
  $('title-auto').disabled = state.titleBusy || !!selected.titleSource;
  $('title-auto').title = selected.titleSource ? 'This session has a saved title.' : 'Generate a title with the configured utility model.';
  $('rename-form').hidden = state.renameKey !== selected.key;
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
const post = async (path, data) => (await request(path, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
})).json();
const sessionPath = key => '/api/sessions/' + key.split(':', 1)[0] + '/' + encodeURIComponent(key.slice(key.indexOf(':') + 1));

function setSession(key) {
  if (state.selected === key) return;
  state.selected = key;
  state.handoffCwd = sessionHandoffCwd(key);
  state.renameKey = '';
  const parents = new Map(state.snapshot.delegates.filter(edge => !edge.live).map(edge => [edge.child, edge.parent]));
  for (let parent = parents.get(key); parent; parent = parents.get(parent)) state.expanded.add(parent);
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

function fetchDetail({ key, updatedAt, title, costUsd, active }) {
  const cached = state.details.get(key);
  if (cached?.updatedAt === updatedAt && cached.title === title && cached.costUsd === costUsd && cached.active === active) return cached;
  const requestKey = JSON.stringify([key, updatedAt, title, costUsd, active]);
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
  const view = JSON.stringify([summaries.map(({ key, updatedAt, active, title, costUsd, cacheSavedUsd }) => [key, updatedAt, active, title, costUsd, cacheSavedUsd]),
    edges, friends.map(({ displayName, role, color, models }) => [displayName, role, color, models.map(model => [model.id, model.label, model.priceLabel])]),
    relevant.map(run => [run.id, run.role, run.model, run.phase, runKey(run), run.phase === 'running' ? null : run.updatedAt])]);
  if (view === state.pendingView || (!state.pendingView && view === state.detailView)) return;
  const version = ++state.viewId;
  state.pendingView = view;
  try {
    const details = await Promise.all(summaries.map(async summary => [summary.key, await fetchDetail(summary)]));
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

function inspect(key, turnId, tab, run = null, worker = false, toolId = null) {
  state.inspect = { key, turnId, run, worker, toolId };
  state.tab = tab;
  state.log = null;
  renderInspector();
}

function branchesFor(session, key) {
  const runs = allRuns();
  const time = Date.now();
  const make = (edge, run, child) => {
    const agent = child?.agent ?? run?.agent ?? edge.live.agent;
    const active = !!(edge.live || child?.active || run?.phase === 'running');
    return { ...edge, key: edge.child, session: child, run, agent, active,
      role: run?.role || friendOf(agent)?.role, model: run?.model || child?.model,
      start: child?.startedAt ?? run?.startedAt ?? edge.at, end: active ? time : child?.updatedAt ?? run?.updatedAt ?? edge.at };
  };
  const finished = state.snapshot.delegates.filter(edge => edge.parent === key && (edge.live || state.details.has(edge.child))).map(edge =>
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
      const worker = button('', () => inspect(branch.live ? state.selected : null, branch.turnId, 'tools',
        branch.run?.id, false, branch.live?.toolId), 'worker');
      worker.append(node('strong', name(parent.agent) + ' → ' + name(branch.agent)),
        node('span', branch.active ? 'Running…' : branch.run.phase, 'subtle'));
      list.append(worker);
      continue;
    }
    const first = child.turns.find(turn => turn.prompt);
    const last = child.turns.at(-1);
    const worker = button('', () => inspect(branch.key, first?.id, 'prompt', branch.run?.id, true), 'worker');
    const duration = Math.max(0, (last?.endedAt ?? child.updatedAt) - child.startedAt);
    const active = branch.active;
    const status = node('span', (active ? activeLabels[child.agent] || 'Working' : 'Session recorded') + ' · ', 'subtle');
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

function renderFlow(reloadHandoff = false) {
  const root = $('flow'), key = state.selected, session = state.details.get(key);
  const handoff = state.view === 'handoff';
  $('view-handoff').setAttribute('aria-pressed', handoff);
  $('project-handoff').hidden = !handoff;
  root.hidden = handoff;
  if (handoff) {
    $('story').hidden = true;
    $('view-graph').setAttribute('aria-pressed', false);
    $('view-timeline').setAttribute('aria-pressed', false);
    renderHandoff(reloadHandoff);
    return;
  }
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
    info.cost = (item, fresh) => fresh ? amount.format(item.freshTokens) + ' new · ' + usd(item.costUsd) : usd(item.costUsd);
    state.graph = storyGraph(session, branches, info, item => {
      state.graphNode = item.id;
      state.graph.select(item.id);
      inspect(item.worker && !item.toolId ? item.key : key, item.turnId, item.tab, item.run, !!item.worker && !item.toolId, item.toolId);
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
  const parts = [];
  state.timelineAnchors = {};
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
    state.timelineAnchors.start ??= row;
    state.timelineAnchors.latest = row;
  }
  if (!parts.length) parts.push(node('p', 'No turns recorded.', 'empty'));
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
  const badge = parentBadge(selected?.key || state.selected, session?.continuedFrom);
  $('inspector-parent').replaceChildren(...(badge ? [badge] : []));
  const turn = selected?.worker && state.tab === 'prompt' ? session?.turns.find(item => item.prompt)
    : selected?.worker && state.tab === 'response' ? session?.turns.findLast(item => item.response)
    : selected?.turnId ? session?.turns.find(item => item.id === selected.turnId)
    : session?.turns.findLast(item => item.prompt || item.response || item.tools.length);
  for (const tab of document.querySelectorAll('[data-tab]')) tab.setAttribute('aria-selected', tab.dataset.tab === state.tab);
  root.setAttribute('aria-labelledby', 'tab-' + state.tab);
  const scroll = root.scrollTop;
  if (state.tab === 'tools') {
    const tools = selected?.worker && session ? session.turns.flatMap(item => item.tools)
      : (turn?.tools ?? []).filter(tool => !selected?.toolId || selected.toolId === tool.id);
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
      if (selected?.toolId && !state.log && (candidate || tool.taskId)) {
        state.log = { path: candidate, taskId: tool.taskId, session: session.id };
      }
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
    const labels = { input: 'Input', cacheRead: 'Cache read', cacheWrite: 'Cache write', output: 'Output', reasoning: 'Reasoning' };
    const turnOnly = !!selected?.turnId && !selected.worker && !!turn;
    const tokens = turnOnly ? Object.fromEntries(Object.keys(labels).map(key =>
      [key, turn.samples.reduce((sum, sample) => sum + sample[key], 0)])) : session.efficiency.tokens;
    const total = tokens.input + tokens.cacheRead + tokens.cacheWrite;
    const pricing = turnOnly ? turn : session;
    const rows = Object.entries(labels).map(([key, label]) => [label, tokens[key].toLocaleString()
      + (key === 'reasoning' ? '' : ' · ' + usd(pricing.costBreakdown[key], 4))]);
    rows.push(['Fresh tokens', pricing.freshTokens.toLocaleString()], ['Total tokens', burn(tokens).toLocaleString()],
      ['Total est. value', usd(pricing.costUsd, 4)], ['Saved via cache', usd(pricing.cacheSavedUsd, 4)]);
    rows.push(['Cache hit', hit(total ? tokens.cacheRead / total : null)]);
    if (!turnOnly) {
      for (const [label, window] of Object.entries(session.windows)) rows.push([label + ' token burn', burn(window).toLocaleString()]);
      if (session.reportedTotal) rows.push(['CLI reported total', session.reportedTotal.toLocaleString()]);
    }
    const data = node('dl', null, 'metrics');
    for (const [label, value] of rows) data.append(node('dt', label), node('dd', value));
    const list = node('ul', null, 'hints');
    if (!turnOnly) list.append(...session.efficiency.hints.map(hint => node('li', hint)));
    root.replaceChildren(node('h3', name(session.agent) + (turnOnly ? ' turn totals' : ' session totals')), data,
      node('p', 'Estimated API-equivalent value — covered by your CLI subscriptions.', 'subtle'), list);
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
  const cwd = $('workspace').value;
  workspacePreferences.set(cwd, { ...preferences });
  try { localStorage.setItem(lineupKey(cwd), JSON.stringify(preferences)); }
  catch { /* The in-memory lineup remains available. */ }
}

function renderLineup() {
  const available = state.snapshot.friends.filter(friend => friend.enabled && friend.installed);
  const agentOptions = available.map(friend => [friend.agent, friend.displayName]);
  for (const role of roles) {
    const { agent, model } = slots[role];
    const pinned = continuedSession();
    const locked = pinned && (state.continuing.target === role || (role === 'orchestrator' && state.continuing.target === 'orchestrate'));
    const preferred = locked ? pinned.agent : preferences[role]?.agent ?? (role === 'orchestrator'
      ? available.find(friend => friend.isOrchestrator)?.agent ?? defaultAgents[role] : defaultAgents[role]);
    options(agent, role === 'orchestrator' ? agentOptions : [['', role === 'scout' ? 'Off' : 'None'], ...agentOptions],
      role === 'orchestrator' ? available[0]?.agent : '', preferred);
    agent.disabled = !available.length || !!locked;
    const models = friendOf(agent.value)?.models ?? [];
    const preferredModel = locked ? pinned.model : preferences[role]?.agent === agent.value ? preferences[role].model : undefined;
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

const handoffEndpoint = '/api/projects/handoff';
const workspacePreferences = new Map();
const handoffTemplate = '## Current State\n\n## Recent Sessions\n\n## Key Decisions\n\n## Next Steps\n';

function sessionHandoffCwd(key) {
  const session = sessionSummary(key);
  return session?.handoffCwd || session?.cwd;
}

function projectUrl(cwd, endpoint = handoffEndpoint) {
  const query = new URLSearchParams({ cwd });
  if (sessionHandoffCwd(state.selected) === cwd) query.set('session', state.selected);
  return endpoint + '?' + query;
}

function projectFor(cwd, reload = false) {
  if (!cwd) return;
  const url = projectUrl(cwd);
  const cached = state.projects.get(url);
  if (cached && (!reload || cached.loading || cached.busy)) return cached;
  const project = cached ?? { draft: null };
  state.projects.set(url, project);
  project.loading = true;
  project.error = '';
  void get(url).then(data => {
    project.data = data;
  }).catch(error => {
    project.data = undefined;
    project.error = error.message;
  }).finally(() => {
    project.loading = false;
    if (cwd === state.projectCwd && url === projectUrl(cwd)) {
      if (!workspacePreferences.has(cwd)) syncProject(true);
      composerState();
    }
    renderHandoff();
  });
  return project;
}

function syncProject(reload = false) {
  const cwd = $('workspace').value;
  const project = projectFor(cwd);
  if (state.projectCwd === cwd && !reload) return;
  state.projectCwd = cwd;
  const team = project?.data?.savedTeam;
  preferences = { ...(workspacePreferences.get(cwd) ?? readLineup(cwd) ?? (team
    ? Object.fromEntries(roles.map(role => [role, team[role] ?? { agent: '' }])) : defaultLineup)) };
  renderLineup();
}

function renderHandoff(reload = false) {
  if (state.view !== 'handoff' || !state.snapshot) return;
  const projects = state.snapshot.projects;
  options($('handoff-workspace'), projects.map(path => [path, basename(path)]), $('workspace').value, state.handoffCwd || $('workspace').value);
  const cwd = $('handoff-workspace').value;
  const project = projectFor(cwd, reload);
  const data = project?.data;
  const content = project?.draft ?? (data?.exists ? data.content : handoffTemplate);
  if ($('handoff-content').value !== content) $('handoff-content').value = content;
  const dirty = project?.draft != null;
  const conflict = dirty && data && project.draftRevision !== data.revision;
  const status = project?.message || project?.error || (conflict ? 'The saved handoff changed. Your draft is still here.'
    : !data && project?.loading ? 'Loading project handoff…'
    : data?.exists ? 'Saved in ' + data.relativePath
    : data?.detectedFallback ? 'Found ' + basename(data.detectedFallback.path) + ' to import.' : 'No handoff saved for this workspace.');
  $('handoff-status').textContent = cwd ? status : 'Choose a workspace.';
  $('handoff-status').dataset.error = !!project?.error;
  const unavailable = !data || project.busy;
  $('handoff-content').disabled = unavailable;
  $('handoff-save').disabled = unavailable || project.loading || conflict || (!dirty && !!data?.exists);
  $('handoff-reload').hidden = !conflict;
  const model = data?.generationModel;
  const modelNote = model ? 'Generate with ' + name(model.agent) + ' / ' + (modelOf(model.agent, model.model)?.label ?? 'CLI default')
    : data?.generationError ?? '';
  $('handoff-generate').disabled = unavailable || dirty || !model;
  $('handoff-generate').title = dirty && model ? modelNote + '. Save the draft before generating an update.' : modelNote;
  $('handoff-model').textContent = modelNote;
  $('handoff-model').hidden = !modelNote;
  $('handoff-import').hidden = !data?.detectedFallback;
  $('handoff-import').disabled = unavailable || dirty;
}

async function saveHandoff(action) {
  const cwd = $('handoff-workspace').value;
  const project = projectFor(cwd);
  if (!project?.data || project.loading || project.busy) return;
  project.busy = true;
  project.error = '';
  project.message = action === 'generate' ? 'Generating a handoff…' : 'Saving…';
  if (cwd === state.projectCwd) composerState();
  renderHandoff();
  try {
    const patch = action === 'save' ? { content: $('handoff-content').value, revision: project.draftRevision ?? project.data.revision }
      : action === 'import' ? { importFallback: true, revision: project.data.revision } : {};
    project.data = await post(projectUrl(cwd, handoffEndpoint + (action === 'generate' ? '/generate' : '')), { cwd, ...patch });
    project.draft = null;
    project.draftRevision = undefined;
  } catch (error) { project.error = error.message; }
  finally {
    project.busy = false;
    project.message = '';
    if (cwd === state.projectCwd) composerState();
    renderHandoff();
  }
}

async function saveProjectLineup() {
  const cwd = $('workspace').value;
  const project = state.projects.get(projectUrl(cwd));
  const team = selectedTeam();
  if (!project?.data || project.loading || project.busy || !team.orchestrator || state.continuing) return;
  project.busy = true;
  composerState();
  renderHandoff();
  try {
    project.data = await post(projectUrl(cwd), { cwd, team });
    flash('Lineup saved to ' + basename(cwd) + '.');
  } catch (error) { flash('Team lineup · ' + error.message, true); }
  finally {
    project.busy = false;
    composerState();
    renderHandoff();
  }
}

const sessionSummary = key => state.snapshot?.sessions.find(session => session.key === key);
const continuedSession = () => sessionSummary(state.continuing?.key);
const ready = session => {
  const friend = friendOf(session?.agent);
  return !!(session?.cwd && friend?.enabled && friend.installed);
};
const contextOnly = session => {
  const friend = friendOf(session?.agent);
  return !!session && !!friend && (!friend.supportsResume || (!friend.builtin && !session.nativeSessionId));
};

function setContinue(key = state.selected) {
  const session = sessionSummary(key);
  if (!ready(session)) return;
  const past = allRuns().find(run => runKey(run) === key && run.target);
  const target = past?.target ?? (friendOf(session.agent)?.isOrchestrator ? 'orchestrate' : 'session');
  const previous = state.continuing?.previous ?? { workspace: $('workspace').value, target: $('target').value };
  state.continuing = { key, target, previous };
  $('session-target').hidden = target !== 'session';
  $('session-target').textContent = 'Direct · ' + name(session.agent);
  $('target').value = target;
  $('workspace').value = session.cwd;
  if (target === 'orchestrate') state.permission = 'auto';
  syncProject();
  renderLineup();
  composerState();
  $('prompt').focus({ preventScroll: true });
  $('order-title').closest('section').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'nearest' });
}

function clearContinue() {
  if (!state.continuing) return;
  const { previous } = state.continuing;
  state.continuing = null;
  $('target').value = previous.target;
  if (state.snapshot.projects.includes(previous.workspace)) $('workspace').value = previous.workspace;
  $('session-target').hidden = true;
  syncProject();
  renderLineup();
  composerState();
}

function dispatchOrder() {
  const target = $('target').value, team = selectedTeam();
  const session = continuedSession();
  if (target === 'session') return { target, member: session && { agent: session.agent, model: isModelId(session.model) ? session.model : undefined } };
  return { target, team, member: team[target === 'orchestrate' ? 'orchestrator' : target] };
}

function composerState() {
  const selected = sessionSummary(state.selected);
  const continuing = continuedSession();
  const candidate = continuing ?? selected;
  const { target, team, member } = dispatchOrder();
  const context = contextOnly(continuing);
  const action = contextOnly(selected) ? 'Continue with Context →' : 'Continue this session →';
  for (const id of ['continue-header', 'continue-bottom']) {
    $(id).textContent = action;
    $(id).disabled = !ready(selected);
    $(id).title = ready(selected) ? action : 'This session needs an enabled, installed friend and a known workspace.';
  }
  $('continue-header').hidden = $('continue-footer').hidden = !selected || state.view === 'handoff';
  $('continue-footer-note').textContent = contextOnly(selected) ? 'Fresh turn with session context' : '';
  $('mode-new').setAttribute('aria-pressed', !continuing);
  $('mode-continue').setAttribute('aria-pressed', !!continuing);
  $('mode-continue').disabled = !ready(candidate);
  $('mode-continue').textContent = candidate ? '↩ Continue: ' + clip(candidate.title, 52) + ' (' + name(candidate.agent) + ' · ' + candidate.id.slice(0, 8) + ')' : '↩ Continue a session';
  $('mode-clear').hidden = !continuing;
  $('context-note').hidden = !context;
  $('send-label').textContent = continuing ? 'Continue →' : 'Send';
  $('workspace').disabled = $('target').disabled = !!continuing;
  $('permission').disabled = target === 'reviewer';
  $('permission').value = target === 'reviewer' ? 'safe' : state.permission;
  const safeTeam = target === 'orchestrate' && state.permission === 'safe';
  const unsafeCustom = (target === 'reviewer' || state.permission === 'safe') && friendOf(member?.agent)?.supportsSafe === false;
  const note = unsafeCustom ? 'This custom friend has no Safe Args. Configure read-only arguments in Friends & Setup before using Safe or Direct QA.'
    : safeTeam ? teamSafeNote : target === 'scout' && !member ? 'Scout is Off. Choose a Scout agent in the team lineup to send a direct Scout order.'
    : target === 'reviewer' ? 'QA audits use Safe permission so the reviewer can inspect the workspace without changing files.' : '';
  $('order-note').textContent = note;
  $('order-note').hidden = !note;
  $('team-preview').hidden = target !== 'orchestrate' || safeTeam || !team?.orchestrator;
  $('contract').textContent = $('team-preview').hidden ? '' : teamContract(team, state.permission);
  $('prompt').placeholder = continuing ? 'What would you like to follow up on?' : target === 'orchestrate'
    ? 'What should the team work on?' : 'What should the ' + roleLabels[target].toLowerCase() + ' do?';
  const run = selectedRun();
  $('send').disabled = state.sending || !!run || safeTeam || unsafeCustom || !member || (team && !team.orchestrator)
    || !$('workspace').value || (!!continuing && (!ready(continuing) || member.agent !== continuing.agent));
  $('stop').disabled = !run;
  const handoff = state.projects.get(projectUrl($('workspace').value));
  if (handoff?.loading && !continuing) $('send').disabled = true;
  $('save-lineup').disabled = !handoff?.data || handoff.loading || handoff.busy || !slots.orchestrator.agent.value || !!continuing;
  $('attach-label').hidden = !!continuing;
  $('attach-label').classList.toggle('handoff-ready', !!handoff?.data?.exists);
  $('attach-handoff').disabled = !handoff?.data?.exists;
  $('attach-handoff').checked = !!handoff?.data?.exists && handoff.attach !== false;
}

const friendForm = $('friend-form');
const friendField = name => friendForm.elements.namedItem(name);
const listFields = ['args', 'models', 'safeArgs', 'autoArgs', 'yoloArgs'];
const flagFields = ['modelFlag', 'resumeFlag', 'cwdFlag', 'sessionsDir'];
const setupTabs = ['configured', 'add'];
let setupBusy = false;

function setupMessage(message, error = false) {
  const status = $('setup-status');
  status.textContent = message;
  status.dataset.error = error;
  status.hidden = !message;
}

function setupTab(active, moveFocus = false) {
  for (const tab of setupTabs) {
    $('setup-' + tab).hidden = tab !== active;
    const button = $('setup-' + tab + '-tab');
    button.setAttribute('aria-selected', tab === active);
    button.tabIndex = tab === active ? 0 : -1;
    if (moveFocus && tab === active) button.focus();
  }
}

function editorField(label, name, value, type = 'text') {
  const field = node('input');
  field.name = name;
  field.type = type;
  field.value = value ?? '';
  field.checked = type === 'checkbox' && value;
  if (type === 'text') field.maxLength = name === 'defaultModel' ? 128 : 120;
  field.required = name === 'displayName' || name === 'role';
  const wrapper = node('label', label, type === 'checkbox' ? 'checkbox' : undefined);
  wrapper.append(field);
  return wrapper;
}

function renderSetup(friends) {
  $('setup-tips').open = !friends.some(friend => friend.installed);
  const cards = friends.map(friend => {
    const profile = friend.setup;
    const form = node('form', null, 'setup-card');
    const heading = node('div', null, 'setup-card-head');
    const name = node('h3', profile.displayName);
    const status = node('span', friend.installed ? 'Ready' : 'Not found on PATH', 'setup-pill');
    status.dataset.ready = friend.installed;
    heading.append(portrait(friend.agent, profile.color), name, status);
    const fields = node('div', null, 'setup-grid');
    fields.append(editorField('Display Name', 'displayName', profile.displayName), editorField('Role', 'role', profile.role),
      editorField('Color', 'color', profile.color, 'color'), editorField('Default Model', 'defaultModel', profile.defaultModel),
      editorField('Enabled', 'enabled', profile.enabled, 'checkbox'));
    const actions = node('div', null, 'setup-buttons');
    if (!friend.builtin) actions.append(button('Remove', event => {
      const action = event.currentTarget;
      if (action.dataset.confirm !== 'true') {
        action.dataset.confirm = 'true';
        action.textContent = 'Confirm removal';
        return;
      }
      void saveSetup(action, '/api/friends/' + encodeURIComponent(friend.agent), 'DELETE', undefined, 'Friend removed.');
    }, 'secondary'));
    const save = node('button', 'Save changes', 'secondary');
    save.type = 'submit';
    actions.append(save);
    form.append(heading, node('p', friend.binaryPath || 'Install ' + friend.command + ' and run it in a terminal to sign in.', 'setup-path'), fields, actions);
    form.addEventListener('submit', event => {
      event.preventDefault();
      const fields = new FormData(form);
      const payload = { id: friend.agent, ...Object.fromEntries(fields), enabled: fields.has('enabled'), defaultModel: fields.get('defaultModel').trim() || null };
      void saveSetup(save, '/api/friends', 'POST', payload, 'Changes saved.');
    });
    return form;
  });
  $('setup-list').replaceChildren(...cards);
}

function promptFlagState() {
  const flagMode = friendField('promptMode').value === 'flag';
  $('prompt-flag-field').hidden = !flagMode;
  friendField('promptFlag').required = flagMode;
  $('windows-prompt-tip').hidden = friendField('promptMode').value === 'stdin'
    || !/^Win/i.test(navigator.userAgentData?.platform || navigator.platform);
}

function pickPreset(preset) {
  friendForm.reset();
  const values = { ...preset.cli, id: preset.id === 'custom' ? '' : preset.id, displayName: preset.displayName, role: preset.role, color: preset.color };
  for (const [key, value] of Object.entries(values)) {
    const field = friendField(key);
    if (field) field.value = Array.isArray(value) ? value.join('\n') : value;
  }
  promptFlagState();
  friendField(preset.id === 'custom' ? 'id' : 'displayName').focus();
}

async function openSetup() {
  if ($('setup').open) return;
  setupMessage('');
  setupTab('configured');
  $('setup').showModal();
  if (state.snapshot) renderSetup(state.snapshot.friends);
  try {
    const [presets, snapshot, settings] = await Promise.all([get('/api/presets'), state.snapshot ?? get('/api/snapshot'), get('/api/settings')]);
    if (!state.snapshot) renderSetup(snapshot.friends);
    $('preset-list').replaceChildren(...presets.map(preset => button(preset.label, () => pickPreset(preset), 'secondary')));
    renderUtility(settings);
  } catch (error) { setupMessage(error.message, true); }
}

const utilityValue = choice => choice ? JSON.stringify({ agent: choice.agent, model: choice.model }) : '';
function renderUtility(settings) {
  const suggestion = utilityValue(settings.suggestedTitleModel);
  const choices = settings.titleModels.map(choice => [utilityValue(choice), choice.label + (utilityValue(choice) === suggestion ? ' · Suggested' : '')]);
  const current = utilityValue(settings.titleModel);
  if (current && !choices.some(([value]) => value === current)) choices.unshift([current, 'Unavailable · ' + settings.titleModel.model]);
  options($('utility-model'), [['', 'Off'], ...choices], '', current);
}

$('utility-form').addEventListener('submit', async event => {
  event.preventDefault();
  event.submitter.disabled = true;
  try {
    const value = $('utility-model').value;
    renderUtility(await post('/api/settings', { titleModel: value ? JSON.parse(value) : null }));
    setupMessage('Utility model saved.');
  } catch (error) { setupMessage(error.message, true); }
  finally { event.submitter.disabled = false; }
});

function titleProgress(text, error = false) {
  $('title-progress').textContent = text;
  $('title-progress').dataset.error = error;
  $('title-progress').hidden = !text;
}

async function generateTitles(keys) {
  if (!keys.length || state.titleBusy) return;
  state.titleBusy = true;
  renderSessionHeading();
  let completed = 0;
  try {
    for (const key of keys) {
      titleProgress('Titling ' + (completed + 1) + ' of ' + keys.length + '…');
      await post('/api/titles/generate', { keys: [key] });
      completed++;
      void refresh();
    }
    titleProgress('Saved ' + completed + (completed === 1 ? ' title.' : ' titles.'));
  } catch (error) { titleProgress((completed ? 'Saved ' + completed + '. ' : '') + error.message, true); }
  finally { state.titleBusy = false; renderSessionHeading(); }
}

$('title-recent').addEventListener('click', () => void generateTitles(state.titleKeys));
$('title-auto').addEventListener('click', () => void generateTitles([state.selected]));
$('title-rename').addEventListener('click', () => {
  state.renameKey = state.selected;
  $('rename-value').value = sessionSummary(state.selected).title;
  renderSessionHeading();
  $('rename-value').select();
  $('rename-value').focus();
});
$('rename-cancel').addEventListener('click', () => { state.renameKey = ''; renderSessionHeading(); });
$('rename-form').addEventListener('submit', async event => {
  event.preventDefault();
  const key = state.renameKey;
  event.submitter.disabled = true;
  try {
    await post('/api/titles/rename', { key, title: $('rename-value').value });
    if (key === state.renameKey) state.renameKey = '';
    titleProgress('Title saved.');
    await refresh();
  } catch (error) { titleProgress(error.message, true); }
  finally { event.submitter.disabled = false; renderSessionHeading(); }
});

async function saveSetup(button, path, method, body, message) {
  if (setupBusy) return;
  setupBusy = button.disabled = true;
  setupMessage('');
  try {
    await request(path, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    const [snapshot, settings] = await Promise.all([get('/api/snapshot'), get('/api/settings')]);
    renderSetup(snapshot.friends);
    renderUtility(settings);
    if ($('setup-configured').hidden) {
      friendForm.reset();
      promptFlagState();
      setupTab('configured', true);
    }
    setupMessage(message);
    void refresh();
  } catch (error) { setupMessage(error.message, true); }
  finally { setupBusy = button.disabled = false; }
}

$('setup-open').addEventListener('click', openSetup);
$('setup').addEventListener('close', () => renderHandoff(true));
for (const tab of setupTabs) {
  const item = $('setup-' + tab + '-tab');
  item.addEventListener('click', () => setupTab(tab));
  item.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    setupTab(event.key === 'Home' ? 'configured' : event.key === 'End' ? 'add' : setupTabs.find(value => value !== tab), true);
  });
}
friendField('promptMode').addEventListener('change', promptFlagState);
friendForm.addEventListener('submit', event => {
  event.preventDefault();
  const value = name => friendField(name).value.trim();
  const id = value('id');
  if (friendOf(id)) {
    setupMessage('That ID already belongs to a configured friend. Choose another ID.', true);
    return;
  }
  const cli = { command: value('command'), promptMode: value('promptMode') };
  for (const key of listFields) {
    const values = value(key).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (values.length) cli[key] = values;
  }
  for (const key of flagFields) if (value(key)) cli[key] = value(key);
  if (cli.promptMode === 'flag') cli.promptFlag = value('promptFlag');
  void saveSetup(event.submitter, '/api/friends', 'POST',
    { id, displayName: value('displayName'), role: value('role'), color: value('color'), cli }, 'Friend added.');
});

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
    if (state.continuing && !continuedSession()) clearContinue();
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
$('workspace').addEventListener('change', () => { syncProject(); composerState(); });
$('save-lineup').addEventListener('click', () => void saveProjectLineup());
$('attach-handoff').addEventListener('change', () => {
  const project = state.projects.get(projectUrl($('workspace').value));
  if (project) project.attach = $('attach-handoff').checked;
});
$('handoff-workspace').addEventListener('change', () => {
  state.handoffCwd = $('handoff-workspace').value;
  renderHandoff(true);
});
$('handoff-content').addEventListener('input', () => {
  const project = projectFor($('handoff-workspace').value);
  const content = $('handoff-content').value;
  if (project.draft == null) project.draftRevision = project.data.revision;
  project.draft = content === (project.data?.exists ? project.data.content : handoffTemplate) ? null : content;
  if (project.draft == null) project.draftRevision = undefined;
  project.error = '';
  renderHandoff();
});
$('handoff-reload').addEventListener('click', () => {
  const project = projectFor($('handoff-workspace').value);
  project.draft = null;
  project.draftRevision = undefined;
  renderHandoff(true);
});
for (const action of ['save', 'import', 'generate']) $('handoff-' + action).addEventListener('click', () => void saveHandoff(action));
for (const id of ['continue-header', 'continue-bottom', 'mode-continue']) $(id).addEventListener('click', () => {
  if (id === 'mode-continue' && state.continuing) $('prompt').focus();
  else setContinue();
});
for (const id of ['mode-new', 'mode-clear']) $(id).addEventListener('click', clearContinue);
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
for (const view of ['graph', 'timeline', 'handoff']) $('view-' + view).addEventListener('click', () => {
  state.view = view;
  if (view === 'handoff') state.handoffCwd = sessionHandoffCwd(state.selected) || $('workspace').value;
  $('flow').scrollTop = $('flow').scrollLeft = 0;
  renderSessionHeading();
  composerState();
  renderFlow(view === 'handoff');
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
  const session = continuedSession(), { target, team, member } = dispatchOrder();
  state.orderOrigin = state.selected;
  const body = {
    ...member, target: team ? target : undefined, team, cwd: $('workspace').value, prompt: $('prompt').value,
    resume: session?.id,
    attachHandoff: !session && $('attach-handoff').checked,
    permission: target === 'reviewer' ? 'safe' : $('permission').value,
  };
  try {
    const endpoint = body.attachHandoff ? projectUrl(body.cwd, '/api/run') : '/api/run';
    const response = await request(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const run = await response.json();
    state.run = run.id;
    $('prompt').value = '';
    if (run.continuation === 'context') clearContinue();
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
setInterval(() => { if (!document.hidden && !$('auth').open) renderHandoff(true); }, 5000);
void connect();
import { coffeehouse, portrait } from './coffeehouse.js';
import { byTurn, storyGraph, storyLine } from './graph.js';
import { isModelId, modelPrice, roleLabels, teamContract, teamSafeNote, workerRoles } from './shared.js';

