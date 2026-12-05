import { plainPreview, requestText, roleLabels } from './shared.js';

const namespace = 'http://www.w3.org/2000/svg';
const cardWidth = 204, cardHeight = 104, margin = 18, lane = cardWidth + 30;
const short = (text, limit) => {
  const value = (text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > limit ? value.slice(0, limit - 1).trimEnd() + '…' : value;
};
const svg = (tag, fields = {}, text) => {
  const item = document.createElementNS(namespace, tag);
  for (const [key, value] of Object.entries(fields)) item.setAttribute(key, value);
  if (text != null) item.textContent = text;
  return item;
};
const duration = ms => ms >= 3_600_000 ? Math.floor(ms / 3_600_000) + 'h ' + Math.floor(ms / 60_000) % 60 + 'm'
  : ms >= 60_000 ? Math.floor(ms / 60_000) + 'm' : Math.max(0, Math.floor(ms / 1000)) + 's';

export function byTurn(branches) {
  const result = new Map();
  for (const branch of branches) {
    if (!result.has(branch.turnId)) result.set(branch.turnId, new Map());
    const groups = result.get(branch.turnId);
    if (!groups.has(branch.group)) groups.set(branch.group, []);
    groups.get(branch.group).push(branch);
  }
  return result;
}

export function storyLine(session, branches, orchestrated, friendName) {
  const opening = requestText(session.turns.find(turn => turn.prompt)?.prompt);
  const groups = new Map(), work = new Map();
  const workLabels = { coder: ['build', 'builds'], reviewer: ['audit', 'audits'], scout: ['scout', 'scouts'] };
  for (const branch of branches) {
    groups.set(branch.group, (groups.get(branch.group) ?? 0) + 1);
    const name = friendName(branch.agent);
    const key = branch.agent + ':' + branch.role;
    const previous = work.get(key);
    const count = (previous?.count ?? 0) + 1;
    work.set(key, { name, role: branch.role, count });
  }
  const parallel = [...groups.values()].filter(count => count > 1).length;
  const workers = [...work.values()].map(({ count, role, name }) =>
    count + ' ' + name + ' ' + (workLabels[role]?.[count === 1 ? 0 : 1] ?? (count === 1 ? 'task' : 'tasks'))).join(' · ');
  const turns = session.turns.length;
  const total = Math.max(session.updatedAt, ...branches.map(branch => branch.end));
  const tokens = [session, ...branches.map(branch => branch.session).filter(Boolean)]
    .reduce(({ cached, input }, item) => {
      const { cacheRead, cacheWrite, input: uncached } = item.efficiency.tokens;
      return { cached: cached + cacheRead, input: input + cacheRead + cacheWrite + uncached };
    }, { cached: 0, input: 0 });
  return [
    opening ? 'Started with “' + short(plainPreview(opening), 112) + '”' : 'Session started',
    turns + (orchestrated ? ' Orchestrator' : ' ' + friendName(session.agent)) + (turns === 1 ? ' turn' : ' turns'),
    [workers + (parallel ? ' (' + parallel + (parallel === 1 ? ' parallel group)' : ' parallel groups)') : ''),
      duration(total - session.startedAt) + ' total', tokens.input ? Math.round(tokens.cached / tokens.input * 100) + '% cache hit' : ''].filter(Boolean).join(' · '),
  ].join(' → ');
}

function connection(layer, x1, y1, x2, y2, color, pending = false) {
  const mid = (y1 + y2) / 2;
  const fields = { d: 'M ' + x1 + ' ' + y1 + ' C ' + x1 + ' ' + mid + ', ' + x2 + ' ' + mid + ', ' + x2 + ' ' + y2,
    fill: 'none', stroke: color, 'stroke-width': 2, 'stroke-opacity': .82 };
  if (pending) fields['stroke-dasharray'] = '5 4';
  layer.append(svg('path', fields));
}

const pillWidth = label => label.length * 6.2 + 13;

function pill(box, x, y, label, kind = '') {
  box.append(svg('rect', { x, y, width: pillWidth(label), height: 19, rx: 9, class: 'graph-pill ' + kind }),
    svg('text', { x: x + 7, y: y + 13, class: 'graph-pill-text' }, label));
}

function card(layer, item, onSelect) {
  const { x, y, id, color, label, model, tokens, kind } = item;
  const lines = item.lines.map(line => plainPreview(line || ''));
  const box = svg('g', { transform: 'translate(' + (x - cardWidth / 2) + ' ' + y + ')', class: 'graph-node ' + kind,
    tabindex: 0, role: 'button', 'aria-label': [label, ...lines].filter(Boolean).join('. '), 'aria-pressed': 'false', 'data-node': id });
  box.append(svg('title', {}, [label, ...lines, model && (model.label + ' · ' + model.priceLabel)].filter(Boolean).join('\n')),
    svg('rect', { x: 0, y: 0, width: cardWidth, height: cardHeight, rx: 9, class: 'graph-card' }),
    svg('rect', { x: 0, y: 0, width: 4, height: cardHeight, rx: 2, fill: color }),
    svg('text', { x: 13, y: 23, class: 'graph-label' }, label));
  lines.filter(Boolean).slice(0, 2).forEach((line, index) =>
    box.append(svg('text', { x: 13, y: 43 + index * 15, class: 'graph-copy' }, short(line, 29))));
  let metadataRight = cardWidth - 9;
  if (tokens) {
    metadataRight -= pillWidth(tokens);
    pill(box, metadataRight, 75, tokens);
    metadataRight -= 6;
  }
  if (model) {
    metadataRight -= pillWidth(model.priceLabel);
    pill(box, metadataRight, 75, model.priceLabel, 'price-tag');
    const limit = Math.min(21, Math.floor((metadataRight - 13 - 6) / 6.2));
    if (limit > 0) box.append(svg('text', { x: 13, y: 89, class: 'graph-model' }, short(model.label, limit)));
  }
  box.addEventListener('click', () => onSelect(item));
  box.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onSelect(item);
    }
  });
  layer.append(box);
  return box;
}

export function storyGraph(session, branches, info, onSelect) {
  const graph = svg('svg', { class: 'story-graph', role: 'group', 'aria-label': 'Session Story Map' });
  const edges = svg('g', { 'aria-hidden': 'true' }), labels = svg('g', { 'aria-hidden': 'true' }), nodes = svg('g');
  graph.append(edges, labels, nodes);
  const grouped = byTurn(branches);
  const siblings = Math.max(1, ...branches.map(branch => grouped.get(branch.turnId).get(branch.group).length));
  const width = cardWidth + (siblings - 1) * lane + margin * 2;
  const x = width / 2;
  const cards = new Map();
  const add = item => {
    const box = card(nodes, item, onSelect);
    cards.set(item.id, box);
    return box;
  };
  const start = session.turns.find(turn => turn.prompt);
  const parent = info(session.agent, session.model);
  const mainColor = parent.color;
  const spine = (y1, y2) => connection(edges, x, y1, x, y2, mainColor);
  add({ x, y: margin, id: 'start', color: mainColor, kind: 'start', label: 'Start · User request',
    lines: [requestText(start?.prompt) || 'No opening request recorded'], tokens: info.cost(session, false), turnId: start?.id, tab: 'prompt' });
  let y = margin + cardHeight, latest = 'start', firstBranch;
  for (const [index, turn] of session.turns.entries()) {
    const rootId = 'turn-' + index;
    const agent = info(session.agent, turn.model || session.model);
    const groups = grouped.get(turn.id);
    spine(y, y + 35);
    y += 35;
    add({ x, y, id: rootId, color: mainColor, kind: 'turn-node', label: 'Turn ' + (index + 1) + ' · ' + short(parent.name, 23),
      lines: [requestText(turn.prompt), turn.response || turn.thinking || (groups ? 'Delegated work' : '')],
      model: agent.model, tokens: info.cost(turn, true), turnId: turn.id, tab: turn.prompt ? 'prompt' : 'response' });
    latest = rootId;
    y += cardHeight;
    if (!groups?.size) continue;
    for (const group of groups.values()) {
      const top = y + 68, bottom = top + cardHeight;
      group.forEach((branch, i) => {
        const child = branch.session;
        const worker = info(branch.agent, branch.model);
        const childX = x + (i - (group.length - 1) / 2) * lane;
        const id = 'worker-' + (branch.run?.id || branch.key);
        firstBranch ??= id;
        latest = id;
        const text = (branch.role === 'reviewer' ? 'QA Audit' : roleLabels[branch.role] || 'Worker') + ' · ' + duration(branch.end - branch.start);
        connection(edges, x, y, childX, top, worker.color, !!branch.active);
        connection(edges, childX, bottom, x, bottom + 29, worker.color, !!branch.active);
        pill(labels, childX - 97, top - 39, text, 'edge');
        pill(labels, childX - 97, top - 19, branch.method, 'edge');
        const prompt = requestText(child?.turns.find(turn => turn.prompt)?.prompt).replace(/^(?:[ \t]*[>-][ \t]+)+/gm, '');
        add({ x: childX, y: top, id, color: worker.color, kind: 'worker-node',
          label: short(worker.name, branch.active ? 13 : 23) + (branch.active ? ' · Running…' : ''),
          lines: [prompt || 'Waiting for worker transcript',
            child?.turns.findLast(turn => turn.response)?.response],
          model: worker.model, tokens: child ? info.cost(child, false) : '',
          key: branch.key, run: branch.run?.id, worker: true, tab: child ? 'prompt' : 'tools',
          turnId: branch.live ? branch.turnId : undefined, toolId: branch.live?.toolId });
      });
      y = bottom + 29;
    }
    if (index === session.turns.length - 1 && turn.response) {
      spine(y, y + 24);
      y += 24;
      latest = 'synthesis';
      add({ x, y, id: latest, color: mainColor, kind: 'synthesis', label: 'Synthesis',
        lines: [turn.response], model: agent.model, turnId: turn.id, tab: 'response' });
      y += cardHeight;
    }
  }
  const height = y + margin;
  graph.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
  function select(id) {
    for (const [key, box] of cards) box.setAttribute('aria-pressed', key === id);
  }
  const anchors = { start: 'start', delegations: firstBranch, latest };
  return { graph, width, height, select, anchors, card: id => cards.get(id) };
}
