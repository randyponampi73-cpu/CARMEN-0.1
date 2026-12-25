import assert from 'node:assert/strict';
import test from 'node:test';
import type { ToolActionEvent } from '../types';
import {
  getAgentToolCategory,
  parseRunCommandPresentation,
  summarizeAgentSteps,
} from './agentStepsFormat';

test('summarizeAgentSteps counts exploration, edits, commands, and failures accurately', () => {
  const actions: ToolActionEvent[] = [
    { id: '1', tool: 'list_files', target: '.', status: 'success' },
    { id: '2', tool: 'read_file', target: 'src/App.tsx', status: 'success' },
    { id: '3', tool: 'web_search', target: 'vite', status: 'success' },
    { id: '4', tool: 'write_file', target: 'src/a.ts', status: 'success' },
    { id: '5', tool: 'edit_file', target: 'src/b.ts', status: 'error' },
    { id: '6', tool: 'delete_file', target: 'src/old.ts', status: 'success' },
    { id: '7', tool: 'run_command', target: 'npm test', status: 'error' },
    { id: '8', tool: 'build_project', target: 'build', status: 'success' },
  ];

  assert.deepEqual(summarizeAgentSteps(actions), {
    total: 8,
    exploration: 3,
    edits: 3,
    commands: 2,
    failed: 2,
  });
  assert.equal(getAgentToolCategory('list_files'), 'exploration');
  assert.equal(getAgentToolCategory('web_search'), 'web');
  assert.equal(getAgentToolCategory('write_file'), 'edit');
  assert.equal(getAgentToolCategory('delete_file'), 'delete');
  assert.equal(getAgentToolCategory('run_command'), 'command');
  assert.equal(getAgentToolCategory('build_project'), 'verify');
});

test('parseRunCommandPresentation handles single-line, multi-line, exitCode tags, and plain success', () => {
  const singleOk = parseRunCommandPresentation('echo halo', 'halo\n', 'success');
  assert.equal(singleOk.firstLine, 'echo halo');
  assert.equal(singleOk.isMultiline, false);
  assert.equal(singleOk.fullCommand, 'echo halo');
  assert.equal(singleOk.output, 'halo');
  assert.equal(singleOk.exitCode, 0);
  assert.equal(singleOk.statusLabel, 'ok');

  const multiFail = parseRunCommandPresentation(
    'cd src\nnpm test\necho done',
    'FAIL foo.test.ts\n[status=failed, exitCode=2]',
    'error'
  );
  assert.equal(multiFail.firstLine, 'cd src');
  assert.equal(multiFail.isMultiline, true);
  assert.equal(multiFail.fullCommand, 'cd src\nnpm test\necho done');
  assert.equal(multiFail.output, 'FAIL foo.test.ts');
  assert.equal(multiFail.exitCode, 2);
  assert.equal(multiFail.statusLabel, 'failed');

  const timedOut = parseRunCommandPresentation(
    'sleep 999',
    'Command timed out\n[status=timeout, exitCode=124]',
    'error'
  );
  assert.equal(timedOut.exitCode, 124);
  assert.equal(timedOut.statusLabel, 'timeout');
  assert.equal(timedOut.output, 'Command timed out');

  const unknownErr = parseRunCommandPresentation('badcmd', 'boom', 'error');
  assert.equal(unknownErr.exitCode, null);
  assert.equal(unknownErr.statusLabel, null);
  assert.equal(unknownErr.output, 'boom');
});
