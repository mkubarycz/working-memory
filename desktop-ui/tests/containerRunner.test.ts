import { expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { ContainerProviderAdapter } from '../src/main/containerProvider';
import { ContainerRunner } from '../src/main/containerRunner';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CommandRunner } from '../src/main/dockerContainerService';
import type { RunnerVersion } from '../../shared/flows';

const image = 'sha256:' + 'a'.repeat(64);
const version: RunnerVersion = { version: 1, image, hash: 'b'.repeat(64),
  definition: { name: 'Example', description: '', timeoutMs: 30000, source: 'module.exports = async () => ({ items: [] });' } };
it('builds the exact draft into a staged image, checks syntax in a container, and passes secrets only on stdin', async () => {
  const calls: Array<{ args: string[]; input?: string }> = [];
  const runner: CommandRunner = { run: vi.fn(async (_file, args, options) => {
    if (args[0] === 'context') return { stdout: 'desktop-linux', stderr: '' };
    const command = args.slice(2);
    if (command[0] === 'context') return { stdout: JSON.stringify('unix:///test/docker.sock'), stderr: '' };
    if (command[0] === 'info') return { stdout: '"29"', stderr: '' };
    calls.push({ args: command, input: options?.input });
    if (command[0] === 'build') {
      expect(await readFile(join(command.at(-1)!, 'task.cjs'), 'utf8')).toBe(version.definition.source);
      return { stdout: 'Built', stderr: '' };
    }
    if (command[0] === 'image') return { stdout: image, stderr: '' };
    if (command[0] === 'run' && command.includes('-i')) return {
      stdout: 'Log with secret-token and another-private-token\nWM_RUNNER_RESULT:{"items":[]}\n', stderr: '',
    };
    return { stdout: '', stderr: '' };
  }) };
  const provider = new ContainerProviderAdapter({ runner, host: { platform: 'darwin', env: {}, homedir: '/test' } });
  const service = new ContainerRunner(provider);
  expect((await service.stage(randomUUID(), version)).image).toBe(image);
  const output = await service.execute(version, { item: {}, gmail: { accessToken: 'secret-token' }, teams: { accessToken: 'another-private-token' } });
  expect(output.result).toEqual({ items: [] });
  expect(output.logs).not.toContain('secret-token');
  expect(output.logs).not.toContain('another-private-token');
  expect(calls.some(call => call.args.includes('--check'))).toBe(true);
  expect(calls.find(call => call.args.includes('-i'))?.input).toContain('secret-token');
  expect(JSON.stringify(calls.map(call => call.args))).not.toContain('secret-token');
  expect(calls.some(call => call.args[0] === 'rm')).toBe(true);
});
it('blocks credentials accidentally returned by task code', async () => {
  const runner: CommandRunner = { run: vi.fn(async (_file, args) => {
    if (args[0] === 'context') return { stdout: 'desktop-linux', stderr: '' };
    const command = args.slice(2);
    if (command[0] === 'context') return { stdout: JSON.stringify('unix:///test/docker.sock'), stderr: '' };
    return { stdout: command[0] === 'run' ? '\nWM_RUNNER_RESULT:{"items":[{"token":"private-token"}]}\n' : '', stderr: '' };
  }) };
  const output = await new ContainerRunner(new ContainerProviderAdapter({
    runner, host: { platform: 'darwin', env: {}, homedir: '/test' },
  })).execute(version, { connection: { accessToken: 'private-token' } });
  expect(output.result).toBeUndefined();
  expect(output.error).toContain('blocked');
  expect(JSON.stringify(output)).not.toContain('private-token');
});
