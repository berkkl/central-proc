export const workerRoles = /** @type {const} */ (['coder', 'reviewer', 'scout']);
export const roleLabels = { orchestrator: 'Orchestrator', coder: 'Coder', reviewer: 'QA', scout: 'Scout' };

/** @param {unknown} value @returns {value is string} */
export function isModelId(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._:/+@-]{0,127}$/i.test(value);
}

/** @param {string} id @param {string} [label] */
export function modelPrice(id, label = '') {
  const name = (id + ' ' + label).toLowerCase().replace(/[^a-z0-9]+/g, ' ');
  const baseTier = /\b(?:astra|fable|opus)\b/.test(name) ? 4
    : /\b(?:luna|hydrogen|haiku|nano|lite)\b/.test(name) ? 1
    : /\b(?:terra|carbon|flash|mini|fast|neon low)\b/.test(name) ? 2
    : /\b(?:sol|sonnet|neon|orchestrator|grok 4)\b/.test(name) ? 3
    : /\b(?:gpt|gemini|claude|grok|frontier|pro)\b/.test(name) ? 3 : 2;
  const priceTier = Math.min(4, baseTier + Number(/\b(?:xhigh|max|ultra)\b/.test(name)));
  const priceLabel = /** @type {import('../src/types.ts').Model['priceLabel']} */ ('$'.repeat(priceTier));
  return { priceTier, priceLabel };
}

export const teamSafeNote = 'Safe is read-only — switch Permission to Auto for Orchestrate Team to write briefs and delegate to Coder.';

/** @param {import('../src/types.ts').Team} team @param {import('../src/types.ts').Permission} permission */
export function teamContract(team, permission) {
  const lines = [
    'Team Lineup Contract',
    'Orchestrator: ' + team.orchestrator.agent + ' (' + (team.orchestrator.model || 'workspace default') + '). Delegate only to the configured roles below.',
    'For each delegated task, replace TASK_ID with a unique name and write its brief in .central-proc/briefs/TASK_ID/ before running the command.',
  ];
  for (const role of workerRoles) {
    const member = team[role];
    if (!member) continue;
    lines.push(role + ': cproc run ' + member.agent + ' --cwd . --brief .central-proc/briefs/TASK_ID/cproc-' + role + '-brief.md --role ' + role
      + (member.model ? ' --model ' + member.model : '') + ' --permission ' + (role === 'coder' ? permission : 'safe'));
  }
  lines.push('Ask reviewers for a read-only audit. Synthesize the worker outputs and clean up your temporary briefs once the workers finish.');
  return lines.join('\n');
}
