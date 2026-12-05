export const agents = ['antigravity', 'codex', 'claude', 'grok'] as const;
export type Agent = typeof agents[number];
export type Permission = 'safe' | 'auto' | 'yolo';
export type Phase = 'running' | 'done' | 'failed' | 'stopped';
export type PriceTier = 1 | 2 | 3 | 4;
export interface Model {
  id: string;
  label: string;
  priceTier: PriceTier;
  priceLabel: '$' | '$$' | '$$$' | '$$$$';
  description?: string;
  isDefault?: boolean;
}
export type WorkerRole = 'coder' | 'reviewer' | 'scout';
export type RunTarget = 'orchestrate' | WorkerRole;
export interface TeamMember { agent: Agent; model?: string }
export type Team = { orchestrator: TeamMember } & Partial<Record<WorkerRole, TeamMember>>;

export interface Friend {
  displayName: string;
  role: string;
  color: string;
  defaultModel?: string;
  extraArgs: string[];
  enabled: boolean;
  isOrchestrator: boolean;
  quotaCommand?: string[];
}

export interface Tokens {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
}
export interface Sample extends Tokens { at: number }
export interface Quota {
  label: string;
  remaining: number;
  modelFamily?: 'gemini' | 'claude-gpt';
  windowMinutes?: number;
  resetsAt?: number;
  plan?: string;
}
export interface Tool {
  id: string;
  at: number;
  name: string;
  input: string;
  output?: string;
  error?: boolean;
  taskId?: string;
  taskLogPath?: string;
  durationSec?: number;
  finishedAt?: number;
}
export interface Turn {
  id: string;
  at: number;
  prompt: string;
  response: string;
  thinking: string;
  model?: string;
  tools: Tool[];
  samples: Sample[];
  endedAt?: number;
}
export interface Session {
  agent: Agent;
  id: string;
  cwd: string;
  title?: string;
  startedAt: number;
  updatedAt: number;
  model?: string;
  active: boolean;
  turns: Turn[];
  quotas?: Quota[];
  quotaAt?: number;
  reportedTotal?: number;
  observedModels?: string[];
}
export interface Delegation {
  parent: string;
  child: string;
  turnId: string;
  at: number;
  group: string;
  method: 'dispatched' | 'exact-id' | 'prompt-match';
}
export interface Run {
  id: string;
  agent: Agent;
  cwd: string;
  startedAt: number;
  updatedAt: number;
  phase: Phase;
  parentSessionId?: string;
  parentRunId?: string;
  childSessionId?: string;
  model?: string;
  role?: string;
  pid?: number;
  exitCode?: number;
  target?: RunTarget;
  team?: Team;
}
export interface RunOptions {
  agent: Agent;
  cwd: string;
  prompt: string;
  model?: string;
  role?: string;
  parent?: string;
  resume?: string;
  out?: string;
  permission?: Permission;
  target?: RunTarget;
  team?: Team;
}
export const sessionKey = (session: Pick<Session, 'agent' | 'id'>) => session.agent + ':' + session.id;
