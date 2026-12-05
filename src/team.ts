import { isAgentId } from './types.ts';
import type { Team, TeamMember } from './types.ts';
import { isModelId, workerRoles } from '../web/shared.js';

export function parseTeam(value: unknown): Team {
  const roles = ['orchestrator', ...workerRoles] as const;
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !roles.some(role => role === key))) throw new Error('Choose a valid team lineup.');
  const lineup = value as Record<string, unknown>;
  const team: Partial<Record<keyof Team, TeamMember>> = {};
  for (const role of roles) {
    const slot = lineup[role];
    if (role !== 'orchestrator' && slot === undefined) continue;
    if (!slot || typeof slot !== 'object' || Array.isArray(slot)
      || Object.keys(slot).some(key => key !== 'agent' && key !== 'model')) throw new Error('Choose a valid agent for ' + role + '.');
    const { agent, model } = slot as Partial<TeamMember>;
    if (!isAgentId(agent)) throw new Error('Choose a valid agent for ' + role + '.');
    if (model !== undefined && !isModelId(model)) throw new Error('Invalid model ID for ' + role + '.');
    team[role] = { agent, model };
  }
  return team as Team;
}
