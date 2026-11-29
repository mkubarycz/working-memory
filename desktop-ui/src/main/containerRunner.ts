import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ContainerProviderAdapter } from './containerProvider';
import { runnerOutputSchema, type RunnerExecution, type RunnerVersion } from '../../../shared/flows';

const runtime = `
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  input += chunk;
  if (Buffer.byteLength(input) > 2097152) { process.stderr.write('Runner input exceeded 2 MiB'); process.exit(1); }
});
process.stdin.on('end', async () => {
  try {
    const fn = require('./task.cjs');
    if (typeof fn !== 'function') throw new Error('Export an async function using module.exports.');
    const parameters = JSON.parse(input);
    for (const [name, descriptor] of Object.entries(parameters)) {
      if (['item', 'settings', 'context'].includes(name)) continue;
      if (!descriptor || descriptor.type !== 'working-memory') continue;
      let sequence = 0, pending = Promise.resolve();
      const call = request => {
        const result = pending.then(async () => {
          const response = await fetch(descriptor.url, {
            method: 'POST', redirect: 'error',
            headers: { Authorization: 'Bearer ' + descriptor.credential, 'Content-Type': 'application/json' },
            body: JSON.stringify({ jobId: descriptor.jobId, sequence: sequence++, request }),
            signal: AbortSignal.timeout(15000)
          });
          const body = await response.json();
          if (!response.ok) throw new Error('Working Memory connection: ' + (body.error || 'HTTP ' + response.status));
          return body;
        });
        pending = result.then(() => undefined, () => undefined);
        return result;
      };
      parameters[name] = Object.freeze({
        id: descriptor.id, inboxId: descriptor.inboxId, topicTypeId: descriptor.topicTypeId,
        create: input => call({ ...input, operation: 'create' }),
        read: id => call({ operation: 'read', id }),
        update: input => call({ ...input, operation: 'update' })
      });
    }
    const result = await fn(parameters);
    const text = JSON.stringify(result);
    if (!text || Buffer.byteLength(text) > 2097152) throw new Error('Runner output exceeded 2 MiB.');
    process.stdout.write('\\nWM_RUNNER_RESULT:' + text + '\\n', () => process.exit(0));
  } catch (error) {
    process.stderr.write(String(error?.stack || error).slice(0, 8000), () => process.exit(1));
  }
});
`;
export function sanitizeRunnerText(text: string, secrets: string[] = []): string {
  let result = text;
  for (const secret of secrets.filter(Boolean)) result = result.split(secret).join('[REDACTED]');
  return result.replace(/Bearer\s+[^\s"']+/gi, 'Bearer [REDACTED]')
    .replace(/("(?:access_token|refresh_token|client_secret|accessToken)"\s*:\s*")[^"]*/gi, '$1[REDACTED]').slice(-32000);
}
export class ContainerRunner {
  constructor(private readonly provider: ContainerProviderAdapter) {}
  async stage(id: string, version: RunnerVersion): Promise<{ image: string; logs: string }> {
    z.string().uuid().parse(id);
    const context = await this.provider.resolve();
    const directory = await mkdtemp(join(tmpdir(), 'wm-runner-'));
    try {
      await Promise.all([
        writeFile(join(directory, 'task.cjs'), version.definition.source, { mode: 0o600 }),
        writeFile(join(directory, 'run.cjs'), runtime, { mode: 0o600 }),
        writeFile(join(directory, 'Dockerfile'), 'FROM node:22-alpine\nWORKDIR /app\nCOPY --chown=node:node task.cjs run.cjs ./\nUSER node\nENTRYPOINT ["node","/app/run.cjs"]\n'),
      ]);
      const built = await this.provider.run(context, ['build', '--tag', `wm-runner-${id}:v${version.version}`, directory], { timeoutMs: 300000 });
      const inspected = await this.provider.run(context, ['image', 'inspect', `wm-runner-${id}:v${version.version}`, '--format', '{{.Id}}'], { timeoutMs: 15000 });
      const image = z.string().regex(/^sha256:[a-f0-9]{64}$/).parse(inspected.stdout.trim());
      await this.provider.run(context, ['run', '--rm', '--network', 'none', '--read-only', '--cap-drop', 'ALL',
        '--security-opt', 'no-new-privileges', '--entrypoint', 'node', image, '--check', '/app/task.cjs'], { timeoutMs: 30000 });
      return { image, logs: sanitizeRunnerText(built.stdout + '\n' + built.stderr + '\nSyntax check passed; staged image: ' + image) };
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
  async execute(version: RunnerVersion, input: Record<string, unknown>, signal?: AbortSignal): Promise<RunnerExecution> {
    if (!version.image) throw new Error('Build and stage this runner version first.');
    const context = await this.provider.resolve(signal);
    const name = `wm-runner-${randomUUID()}`;
    const secrets = Object.values(input).flatMap(value => value && typeof value === 'object'
      ? Object.entries(value).flatMap(([key, secret]) => ['accessToken', 'credential'].includes(key) && typeof secret === 'string'
        ? [secret] : []) : []);
    let result: RunnerExecution;
    try {
      const output = await this.provider.run(context, ['run', '--rm', '-i', '--name', name,
        ...(process.platform === 'linux' && Object.values(input).some(value => value && typeof value === 'object' && 'type' in value && value.type === 'working-memory')
          ? ['--add-host', 'host.docker.internal:host-gateway'] : []),
        '--label', 'com.kubarycz.working-memory.runner=true',
        '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
        '--pids-limit', '64', '--memory', '256m', '--cpus', '1',
        '--tmpfs', '/tmp:rw,noexec,nosuid,size=32m', version.image], {
        timeoutMs: version.definition.timeoutMs, signal, input: JSON.stringify(input),
      });
      const marker = '\nWM_RUNNER_RESULT:';
      const offset = output.stdout.lastIndexOf(marker);
      if (offset < 0) throw new Error('Container exited without a structured runner result.');
      result = { result: runnerOutputSchema.parse(JSON.parse(output.stdout.slice(offset + marker.length))),
        logs: sanitizeRunnerText(output.stdout.slice(0, offset) + '\n' + output.stderr, secrets) };
      if (secrets.some(secret => secret && JSON.stringify(result.result).includes(secret))) {
        result = { error: 'Runner returned a connection credential in its output. Output was blocked.', logs: result.logs };
      }
    } catch (error) {
      const detail = error instanceof Error && 'stderr' in error ? String(error.stderr) : '';
      result = { error: sanitizeRunnerText(error instanceof Error ? error.message : String(error), secrets).slice(0, 4000),
        logs: sanitizeRunnerText(detail, secrets) };
    } finally {
      // Remove only this invocation's unguessable container, including after a CLI timeout.
      try { await this.provider.run(context, ['rm', '-f', name], { timeoutMs: 15000 }); }
      catch (error) {
        const detail = error instanceof Error && 'stderr' in error ? String(error.stderr) : String(error);
        if (!/No such container|no container with name|does not exist/i.test(detail)) throw new Error('Runner cleanup failed: ' + sanitizeRunnerText(detail, secrets));
      }
    }
    return result;
  }
}
