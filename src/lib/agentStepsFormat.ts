import type { ToolActionEvent } from '../types';

export type AgentToolCategory =
  | 'exploration'
  | 'edit'
  | 'delete'
  | 'command'
  | 'verify'
  | 'web'
  | 'other';

const EXPLORATION_TOOLS = new Set([
  'list_files',
  'read_file',
  'search_files',
  'inspect_dependencies',
  'inspect_runtime',
  'query_code_index',
  'workspace_diff',
  'read_logs',
  'check_migrations',
]);

const WEB_TOOLS = new Set(['web_search', 'web_fetch', 'fetch_url']);

const EDIT_TOOLS = new Set([
  'write_file',
  'edit_file',
  'create_directory',
  'rollback_checkpoint',
  'update_project_memory',
]);

const DELETE_TOOLS = new Set(['delete_file']);

const VERIFY_TOOLS = new Set(['build_project', 'run_tests', 'validate_project', 'verify_browser']);

const COMMAND_TOOLS = new Set(['run_command', 'install_dependencies']);

export function getAgentToolCategory(tool: string): AgentToolCategory {
  if (DELETE_TOOLS.has(tool)) return 'delete';
  if (EDIT_TOOLS.has(tool)) return 'edit';
  if (WEB_TOOLS.has(tool)) return 'web';
  if (EXPLORATION_TOOLS.has(tool)) return 'exploration';
  if (VERIFY_TOOLS.has(tool)) return 'verify';
  if (COMMAND_TOOLS.has(tool)) return 'command';
  return 'other';
}

export interface AgentStepsSummary {
  total: number;
  exploration: number;
  edits: number;
  commands: number;
  failed: number;
}

export function summarizeAgentSteps(actions: ToolActionEvent[]): AgentStepsSummary {
  let exploration = 0;
  let edits = 0;
  let commands = 0;
  let failed = 0;

  for (const act of actions) {
    const tool = act.tool;
    if (EXPLORATION_TOOLS.has(tool) || WEB_TOOLS.has(tool)) {
      exploration += 1;
    } else if (EDIT_TOOLS.has(tool) || DELETE_TOOLS.has(tool)) {
      edits += 1;
    } else if (COMMAND_TOOLS.has(tool) || VERIFY_TOOLS.has(tool)) {
      commands += 1;
    }
    if (act.status === 'error') {
      failed += 1;
    }
  }

  return {
    total: actions.length,
    exploration,
    edits,
    commands,
    failed,
  };
}

export interface RunCommandPresentation {
  firstLine: string;
  isMultiline: boolean;
  fullCommand: string;
  output: string;
  exitCode: number | null;
  statusLabel: string | null;
}

const TRAILING_STATUS_RE = /\n?\[status=([a-z_]+),\s*exitCode=(-?\d+)\]\s*$/i;

export function parseRunCommandPresentation(
  target: string,
  detail?: string,
  actionStatus?: ToolActionEvent['status']
): RunCommandPresentation {
  const fullCommand = String(target ?? '');
  const rawLines = fullCommand.split(/\r?\n/);
  const nonEmptyFirst = rawLines.find((line) => line.trim().length > 0);
  const firstLine = (nonEmptyFirst ?? fullCommand).trim();
  const isMultiline = rawLines.length > 1;

  const rawDetail = String(detail ?? '');
  const match = rawDetail.match(TRAILING_STATUS_RE);
  if (match) {
    const statusLabel = match[1].toLowerCase();
    const parsedCode = Number.parseInt(match[2], 10);
    const output = rawDetail.slice(0, match.index ?? rawDetail.length).trimEnd();
    return {
      firstLine,
      isMultiline,
      fullCommand,
      output,
      exitCode: Number.isFinite(parsedCode) ? parsedCode : null,
      statusLabel,
    };
  }

  return {
    firstLine,
    isMultiline,
    fullCommand,
    output: rawDetail.trimEnd(),
    exitCode: actionStatus === 'success' ? 0 : null,
    statusLabel: actionStatus === 'success' ? 'ok' : null,
  };
}
