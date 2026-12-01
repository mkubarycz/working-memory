import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import { maintenancePath, readInstanceMaintenance } from '../src/main/instanceMaintenance';
import { InstanceMonitor, probeInstanceHealth } from '../src/main/instanceMonitor';

const execute = promisify(execFile);
const script = fileURLToPath(new URL('../../scripts/with-instance-maintenance.mjs', import.meta.url));
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function healthEndpoint(health: () => { ok: boolean; bootId?: string }, replace?: () => void) {
  const server = createServer((request, response) => {
    if (request.url === '/replace' && request.method === 'POST') replace?.();
    const result = health();
    response.statusCode = result.ok ? 200 : 503;
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(result));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture address');
  return `http://127.0.0.1:${address.port}/mcp`;
}

it('coordinates a real external command and health endpoint with restart monitoring, then detects a later restart', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'wm-maintenance-'));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  let bootId = randomUUID();
  const mcpUrl = await healthEndpoint(() => ({ ok: true, bootId }));
  const probe = vi.fn(async () => ({ healthy: true, bootId, evidence: '', diagnostics: null }));
  const monitor = new InstanceMonitor({ file: join(directory, 'incidents.json'), selected: () => ({ mcpUrl }),
    probe, deliver: async () => randomUUID() });
  cleanup.push(() => monitor.stop());
  await monitor.tick();
  const command = execute(process.execPath, ['--experimental-strip-types', script, '--user-data', directory,
    '--mcp-url', mcpUrl, '--', process.execPath, '-e', 'setTimeout(()=>{},250)']);
  const records = join(directory, 'instance-maintenance');
  await vi.waitFor(() => expect(readInstanceMaintenance(records, mcpUrl)).not.toBeNull());
  bootId = randomUUID();
  await monitor.tick();
  expect(probe).toHaveBeenCalledOnce();
  await command;
  expect(readInstanceMaintenance(records, mcpUrl)?.bootId).toBe(bootId);
  await monitor.tick();
  expect(monitor.incidents(mcpUrl)).toHaveLength(0);
  bootId = randomUUID();
  await monitor.tick();
  expect(monitor.incidents(mcpUrl).map(incident => incident.kind)).toEqual(['restart']);
  expect(existsSync(`${maintenancePath(records, mcpUrl)}.lock`)).toBe(false);
});

it.skipIf(process.platform === 'win32')('reproduces an unwrapped replacement report and coordinates container:start entirely between successful probes', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'wm-container-start-'));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const records = join(directory, 'instance-maintenance');
  let bootId = randomUUID();
  let observedRecord: ReturnType<typeof readInstanceMaintenance>;
  const mcpUrl = await healthEndpoint(() => ({ ok: true, bootId }), () => {
    observedRecord = readInstanceMaintenance(records, mcpUrl);
    bootId = randomUUID();
  });
  const monitor = new InstanceMonitor({ file: join(directory, 'incidents.json'), selected: () => ({ mcpUrl }),
    probe: () => probeInstanceHealth(mcpUrl), deliver: async () => randomUUID() });
  cleanup.push(() => monitor.stop());
  const argsFile = join(directory, 'docker-args.json');
  const docker = join(directory, 'docker');
  writeFileSync(docker, `#!${process.execPath}
const fs = require('node:fs');
fs.writeFileSync(process.env.WM_TEST_ARGS, JSON.stringify(process.argv.slice(2)));
fetch(new URL('/replace', process.env.WM_INSTANCE_MCP_URL), { method: 'POST' })
  .then(response => { if (!response.ok) process.exitCode = 1; })
  .catch(error => { console.error(error); process.exitCode = 1; });
`);
  chmodSync(docker, 0o700);
  await monitor.tick();
  const env = { ...process.env, PATH: `${directory}:${process.env.PATH}`, WM_DESKTOP_USER_DATA: directory,
    WM_INSTANCE_MCP_URL: mcpUrl, WM_TEST_ARGS: argsFile };
  await execute(docker, ['compose', 'up', '-d', '--build', 'control-plane'], { env });
  expect(observedRecord!).toBeNull();
  await monitor.tick();
  expect(monitor.incidents(mcpUrl)).toEqual([
    expect.objectContaining({ kind: 'restart', evidence: expect.stringContaining('cause is unknown') }),
  ]);
  const unwrappedIncidentId = monitor.incidents(mcpUrl)[0].id;
  const previousBootId = bootId;
  const root = fileURLToPath(new URL('../../', import.meta.url));
  await execute('npm', ['run', 'container:start'], {
    cwd: root, env,
  });
  expect(JSON.parse(readFileSync(argsFile, 'utf8'))).toEqual(['compose', 'up', '-d', '--build', '--wait', 'control-plane']);
  expect(observedRecord!).toMatchObject({ previousBootId, reason: 'deployment' });
  expect(readInstanceMaintenance(records, mcpUrl)).toMatchObject({ previousBootId, bootId, outcome: 'succeeded' });
  await monitor.tick();
  expect(monitor.incidents(mcpUrl)).toHaveLength(1);
  bootId = randomUUID();
  await monitor.tick();
  expect(monitor.incidents(mcpUrl)).toHaveLength(2);
  expect(monitor.incidents(mcpUrl).find(incident => incident.id !== unwrappedIncidentId))
    .toMatchObject({ kind: 'restart', evidence: expect.stringContaining('deployment') });
});

it('does not use a later no-op deployment to hide a restart that preceded its preflight probe', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'wm-maintenance-prior-restart-'));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  let bootId = randomUUID();
  const mcpUrl = await healthEndpoint(() => ({ ok: true, bootId }));
  const monitor = new InstanceMonitor({ file: join(directory, 'incidents.json'), selected: () => ({ mcpUrl }),
    probe: () => probeInstanceHealth(mcpUrl), deliver: async () => randomUUID() });
  cleanup.push(() => monitor.stop());
  await monitor.tick();
  bootId = randomUUID();
  await execute(process.execPath, ['--experimental-strip-types', script, '--user-data', directory,
    '--mcp-url', mcpUrl, '--', process.execPath, '-e', '']);
  await monitor.tick();
  expect(monitor.incidents(mcpUrl).map(incident => incident.kind)).toEqual(['restart']);
});

it('expires maintenance immediately on command failure and refuses an unbounded deadline before executing', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'wm-maintenance-failure-'));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const mcpUrl = await healthEndpoint(() => ({ ok: false }));
  const args = ['--experimental-strip-types', script, '--user-data', directory, '--mcp-url', mcpUrl];
  await expect(execute(process.execPath, [...args, '--seconds', '901', '--', process.execPath, '-e', 'process.exit(7)']))
    .rejects.toThrow('deadline of 1');
  const records = join(directory, 'instance-maintenance');
  expect(readInstanceMaintenance(records, mcpUrl)).toBeNull();
  await expect(execute(process.execPath, [...args, '--', process.execPath, '-e', 'process.exit(7)']))
    .rejects.toThrow('Deployment exited with code 7');
  const record = readInstanceMaintenance(records, mcpUrl);
  expect(record?.expiresAt).toBeLessThanOrEqual(Date.now());
  expect(record?.bootId).toBeUndefined();
  expect(existsSync(`${maintenancePath(records, mcpUrl)}.lock`)).toBe(false);
});

it('retains the command failure while accepting only a health-verified recovery boot', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'wm-maintenance-recovery-'));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  let bootId = randomUUID();
  const mcpUrl = await healthEndpoint(() => ({ ok: true, bootId }), () => { bootId = randomUUID(); });
  const monitor = new InstanceMonitor({ file: join(directory, 'incidents.json'), selected: () => ({ mcpUrl }),
    probe: () => probeInstanceHealth(mcpUrl), deliver: async () => randomUUID() });
  cleanup.push(() => monitor.stop());
  await monitor.tick();
  await expect(execute(process.execPath, ['--experimental-strip-types', script, '--user-data', directory,
    '--mcp-url', mcpUrl, '--', process.execPath, '-e',
    `fetch(${JSON.stringify(new URL('/replace', mcpUrl).href)}, { method: 'POST' }).then(() => process.exit(7))`]))
    .rejects.toThrow('Deployment exited with code 7');
  expect(readInstanceMaintenance(join(directory, 'instance-maintenance'), mcpUrl)).toMatchObject({
    bootId, completedAt: expect.any(Number), outcome: 'recovered_after_failure',
  });
  await monitor.tick();
  expect(monitor.incidents(mcpUrl)).toEqual([]);
  bootId = randomUUID();
  await monitor.tick();
  expect(monitor.incidents(mcpUrl).map(incident => incident.kind)).toEqual(['restart']);
});

it('reports a failed deployment outage and restart recovery with its retained maintenance reason', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'wm-maintenance-outage-'));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  let ok = true, bootId = randomUUID();
  const mcpUrl = await healthEndpoint(() => ({ ok, bootId }), () => { ok = false; });
  const monitor = new InstanceMonitor({ file: join(directory, 'incidents.json'), selected: () => ({ mcpUrl }),
    probe: () => probeInstanceHealth(mcpUrl), deliver: async () => randomUUID() });
  cleanup.push(() => monitor.stop());
  await monitor.tick();
  await expect(execute(process.execPath, ['--experimental-strip-types', script, '--user-data', directory,
    '--mcp-url', mcpUrl, '--reason', 'maintenance', '--', process.execPath, '-e',
    `fetch(${JSON.stringify(new URL('/replace', mcpUrl).href)}, { method: 'POST' }).then(() => process.exit(7))`]))
    .rejects.toThrow('Deployment exited with code 7');
  for (let i = 0; i < 3; i++) await monitor.tick();
  expect(monitor.incidents(mcpUrl)).toEqual([
    expect.objectContaining({ kind: 'outage', evidence: expect.stringContaining('no health-verified completion') }),
  ]);
  ok = true;
  bootId = randomUUID();
  await monitor.tick();
  expect(monitor.incidents(mcpUrl)).toEqual([
    expect.objectContaining({ kind: 'restart', evidence: expect.stringContaining('Recovery observation') }),
  ]);
  expect(monitor.incidents(mcpUrl)[0].evidence).toContain('maintenance,');
});
