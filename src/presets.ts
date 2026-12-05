import type { CustomCliConfig } from './types.ts';

export const presets: { id: string; label: string; displayName: string; role: string; color: string; cli: CustomCliConfig }[] = [
  { id: 'omp', label: 'OMP', displayName: 'OMP (Oh My Pi)', role: 'coder', color: '#528fbe',
    cli: { command: 'omp', args: ['-p'], promptMode: 'stdin', modelFlag: '--model', resumeFlag: '--resume' } },
  { id: 'pi', label: 'Pi', displayName: 'Pi Agent', role: 'coder', color: '#c6758c',
    cli: { command: 'pi', args: ['-p'], promptMode: 'stdin', modelFlag: '--model', resumeFlag: '--resume' } },
  { id: 'junie', label: 'Junie', displayName: 'JetBrains Junie', role: 'coder', color: '#8cae62',
    cli: { command: 'junie', args: [], promptMode: 'arg', modelFlag: '--model' } },
  { id: 'opencode', label: 'OpenCode', displayName: 'OpenCode', role: 'coder', color: '#c28459',
    cli: { command: 'opencode', args: ['run'], promptMode: 'arg', modelFlag: '--model' } },
  { id: 'gemini-cli', label: 'Gemini CLI', displayName: 'Gemini CLI', role: 'scout', color: '#7697d3',
    cli: { command: 'gemini', args: ['-p'], promptMode: 'stdin', modelFlag: '--model' } },
  { id: 'aider', label: 'Aider', displayName: 'Aider', role: 'coder', color: '#c3a35c',
    cli: { command: 'aider', args: ['--no-auto-commits'], safeArgs: ['--chat-mode', 'ask'], autoArgs: ['--yes-always'],
      yoloArgs: ['--yes-always'], promptMode: 'flag', promptFlag: '--message', modelFlag: '--model' } },
  { id: 'custom', label: 'Custom CLI', displayName: '', role: '', color: '#6ca99a',
    cli: { command: '', args: [], promptMode: 'stdin' } },
];
