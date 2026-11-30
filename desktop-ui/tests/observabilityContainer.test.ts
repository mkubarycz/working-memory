import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import type { ContainerClaim } from '../../shared/controlPlaneClient';
import type { ObservabilityStatus } from '../../control-plane/src/observability';
import { ObservabilityContainer, OPENOBSERVE_IMAGE, observabilityAppId } from '../src/main/observabilityContainer';
import type { ClaimClient, DockerContainerService } from '../src/main/dockerContainerService';
import type { DesktopInstanceIdentity } from '../src/main/instanceIdentity';
import { createServer } from 'node:http';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { observabilityDashboard, observabilityDashboardListPath } from '../../shared/observabilityDashboard';

afterEach(() => vi.unstubAllGlobals());
const mcpUrl = 'http://127.0.0.1:7719/mcp';
function setup(backupDirectory?: string) {
  const status: ObservabilityStatus = {
    enabled: false, configured: false, uiUrl: null, claimId: null, retentionDays: 7,
    exportIntervalMs: 10000, lastSuccessAt: null, lastError: null, pendingLogs: 0, droppedLogs: 0, droppedSeries: 0,
  };
  const claims: ContainerClaim[] = [];
  let secret: string | null = null;
  const vault = { available: () => true, read: vi.fn(async () => secret),
    save: vi.fn(async (_origin: string, value: string) => { secret = value; }) };
  const identity: Pick<DesktopInstanceIdentity, 'observability' | 'setFeatures'> = {
    observability: vi.fn(async (_url, config) => {
      if (config) Object.assign(status, { configured: true, claimId: config.claimId, uiUrl: config.uiUrl });
      return { ...status };
    }),
    setFeatures: vi.fn(async (_url, flags) => {
      status.enabled = flags.observability ?? false;
      return { hostTasks: false, search: false, observability: status.enabled };
    }),
  };
  const client: ClaimClient = {
    containerClaimRead: vi.fn(async () => claims),
    containerClaimCreate: vi.fn(), containerClaimUpdate: vi.fn(),
  };
  const stop = vi.fn<DockerContainerService['stop']>();
  const service: Pick<DockerContainerService, 'backendNetwork' | 'ensure' | 'stop'> = {
    backendNetwork: vi.fn(async () => 'working-memory_default'),
    ensure: vi.fn(async (_client, desired) => {
      const claim: ContainerClaim = { ...desired, id: desired.id ?? randomUUID(),
        created_at: 1, updated_at: 1, resourceVersion: 1 };
      claims.splice(0, claims.length, claim);
      return { status: 'ready', claim, action: 'created', url: `http://localhost:${claim.runtime!.hostPort}/web/` };
    }),
    stop,
  };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ dashboards: [] })));
  const manager = new ObservabilityContainer(vault, identity, backupDirectory);
  return { manager, vault, identity, client, service, stop, claims, status };
}

const fixtureCredentials = { username: 'fixture@localhost.invalid', password: 'a synthetic fixture password of sufficient length' };
function legacyDashboard() {
  const baseline = observabilityDashboard('http://localhost:5080');
  return { ...baseline, dashboardId: 'managed-id', owner: 'Original owner', role: 'owner',
    description: 'Managed baseline v6. Custom description preserved.', created: '2026-11-01T00:00:00Z',
    variables: { custom: { name: 'owner-variable', value: 'unchanged' } },
    tabs: baseline.tabs.filter(tab => tab.tabId !== 'flow-runtime-leases'),
  };
}

it('updates an existing dashboard through the pinned GET/PUT hash API, saving a private backup first and preserving custom content on repeated setup', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wm-dashboard-update-'));
  const { manager } = setup(directory);
  vi.unstubAllGlobals();
  const original = legacyDashboard();
  original.tabs[0].panels[0].title = 'Owner customized queue depth';
  original.tabs[0].panels[0].layout.x = 20;
  original.tabs.push({ tabId: 'custom', name: 'Owner tab', panels: [] });
  let stored = { version: 8, hash: 'current-hash', v8: structuredClone(original), updatedAt: 123 };
  let writes = 0;
  const failures: unknown[] = [], requests: string[] = [];
  const server = createServer((req, res) => {
    void (async () => {
      requests.push(`${req.method} ${req.url}`);
      expect(req.headers.authorization).toBe(`Basic ${Buffer.from(`${fixtureCredentials.username}:${fixtureCredentials.password}`).toString('base64')}`);
      res.setHeader('content-type', 'application/json');
      if (req.url === observabilityDashboardListPath) {
        res.end(JSON.stringify({ dashboards: [
          { title: 'Owner custom dashboard', dashboard_id: 'unrelated', folder_id: 'owner-folder' },
          { title: 'Working Memory diagnostics', dashboard_id: 'managed-id', folder_id: 'owner-folder' },
        ] }));
      } else if (req.method === 'GET' && req.url === '/api/default/dashboards/managed-id?folder=owner-folder') {
        res.end(JSON.stringify(stored));
      } else if (req.method === 'PUT' && req.url === '/api/default/dashboards/managed-id?folder=owner-folder&hash=current-hash') {
        const files = await readdir(directory);
        expect(files).toHaveLength(1);
        const backup = join(directory, files[0]);
        expect((await stat(backup)).mode & 0o777).toBe(0o600);
        expect(JSON.parse(await readFile(backup, 'utf8'))).toMatchObject({
          dashboardId: 'managed-id', folderId: 'owner-folder', response: stored,
        });
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString());
        expect(body.tabs.slice(0, original.tabs.length)).toEqual(original.tabs);
        expect(body).toMatchObject({ owner: original.owner, variables: original.variables,
          description: original.description, dashboardId: original.dashboardId, created: original.created, role: original.role });
        expect(body).not.toHaveProperty('v8');
        expect(body).not.toHaveProperty('hash');
        expect(body.tabs.at(-1).name).toBe('Flows and Automation');
        stored = { ...stored, hash: 'saved-hash', v8: body };
        writes++;
        res.end(JSON.stringify(stored));
      } else { throw new Error(`Unexpected dashboard fixture request: ${req.method} ${req.url}`); }
    })().catch(error => { failures.push(error); res.statusCode = 500; res.end(JSON.stringify({ error: 'Fixture failed' })); });
  });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Fixture did not bind.');
    const origin = `http://localhost:${address.port}`;
    const first = await manager.setupBaseline(origin, fixtureCredentials);
    expect(first).toMatchObject({ action: 'updated', backupPath: expect.any(String) });
    expect(await manager.setupBaseline(origin + '/web/', fixtureCredentials)).toEqual({ action: 'unchanged' });
    expect(writes).toBe(1);
    expect(await readdir(directory)).toHaveLength(1);
    expect(stored.v8.tabs.filter(tab => tab.tabId === 'flow-runtime-leases')).toHaveLength(1);
    expect(requests.filter(request => request.startsWith('POST'))).toEqual([]);
    expect(failures).toEqual([]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

it('refuses unsupported or unhashed existing dashboards, missing IDs and duplicate/custom targets without writes', async () => {
  const { manager } = setup();
  const legacy = legacyDashboard();
  const list = { dashboards: [{ title: 'Working Memory diagnostics', dashboard_id: 'id', folder_id: 'folder' }] };
  for (const metadata of [
    { version: 7, hash: 'h', v7: legacy }, { version: 8, v8: legacy },
    { version: 8, hash: 'h', v8: { ...legacy, description: 'Owner custom dashboard' } },
  ]) {
    const fetcher = vi.fn(async (url: URL | RequestInfo) => Response.json(String(url).includes('?title=') ? list : metadata));
    vi.stubGlobal('fetch', fetcher);
    await expect(manager.setupBaseline('http://localhost:5080', fixtureCredentials)).rejects.toThrow(/No.*dashboard.*changed/);
    expect(fetcher.mock.calls).toHaveLength(2);
  }
  for (const dashboards of [
    [{ title: 'Working Memory diagnostics' }],
    [list.dashboards[0], list.dashboards[0]],
  ]) {
    const fetcher = vi.fn(async () => Response.json({ dashboards }));
    vi.stubGlobal('fetch', fetcher);
    await expect(manager.setupBaseline('http://localhost:5080', fixtureCredentials)).rejects.toThrow(/ID and folder|Multiple/);
    expect(fetcher).toHaveBeenCalledTimes(1);
  }
});

it('keeps backup and concurrency failures explicit instead of overwriting existing edits or claiming an update succeeded', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wm-dashboard-conflict-'));
  const { manager } = setup(directory);
  const metadata = { version: 8, hash: 'h', v8: legacyDashboard() };
  const list = { dashboards: [{ title: 'Working Memory diagnostics', dashboard_id: 'id', folder_id: 'folder' }] };
  const fetcher = vi.fn<typeof fetch>(async (url, options) => options?.method === 'PUT'
    ? new Response('', { status: 409 }) : Response.json(String(url).includes('?title=') ? list : metadata));
  vi.stubGlobal('fetch', fetcher);
  try {
    await expect(manager.setupBaseline('http://localhost:5080', fixtureCredentials)).rejects.toThrow('HTTP 409');
    expect(await readdir(directory)).toHaveLength(1);
    expect(fetcher.mock.calls.filter(([, options]) => options?.method === 'PUT')).toHaveLength(1);
    const { manager: unconfigured } = setup();
    vi.stubGlobal('fetch', fetcher);
    await expect(unconfigured.setupBaseline('http://localhost:5080', fixtureCredentials)).rejects.toThrow('backup directory is required');
    const { manager: unwritable } = setup(join(directory, (await readdir(directory))[0]));
    vi.stubGlobal('fetch', fetcher);
    await expect(unwritable.setupBaseline('http://localhost:5080', fixtureCredentials)).rejects.toThrow();
    expect(fetcher.mock.calls.filter(([, options]) => options?.method === 'PUT')).toHaveLength(1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('generates credentials once, keeps them out of claims, configures before enabling and reuses the data volume', async () => {
  const { manager, vault, identity, client, service, claims } = setup();
  await manager.change(mcpUrl, { observability: true }, client, service, () => {});
  const claim = claims[0];
  const privateEnv = await manager.privateEnvironment(mcpUrl, claim);
  expect(privateEnv.ZO_ROOT_USER_PASSWORD.length).toBeGreaterThanOrEqual(32);
  expect(privateEnv.ZO_ROOT_USER_PASSWORD).toMatch(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^a-zA-Z0-9]).{8,128}$/);
  expect(JSON.stringify(claim)).not.toContain(privateEnv.ZO_ROOT_USER_PASSWORD);
  expect(claim.runtime).toMatchObject({ imageName: OPENOBSERVE_IMAGE, imageSource: 'registry',
    network: 'working-memory_default', environment: { ZO_TELEMETRY: 'false', ZO_COMPACT_DATA_RETENTION_DAYS: '7' } });
  const originalVolume = claim.runtime!.volumes;
  await manager.change(mcpUrl, { observability: true }, client, service, () => {});
  expect(vault.save).toHaveBeenCalledTimes(1);
  expect(claims[0].runtime!.volumes).toEqual(originalVolume);
  expect(vi.mocked(identity.observability).mock.invocationCallOrder[1])
    .toBeLessThan(vi.mocked(identity.setFeatures).mock.invocationCallOrder[0]);
});

it('disables export before stopping and reports a failed stop without claiming success', async () => {
  const { manager, identity, client, service, stop, status } = setup();
  await manager.change(mcpUrl, { observability: true }, client, service, () => {});
  stop.mockRejectedValueOnce(new Error('Engine unavailable'));
  await expect(manager.change(mcpUrl, { observability: false }, client, service, () => {})).rejects.toThrow('Engine unavailable');
  expect(status.enabled).toBe(false);
  expect(vi.mocked(identity.setFeatures).mock.invocationCallOrder.at(-1)).toBeLessThan(stop.mock.invocationCallOrder[0]);
});

it('refuses secrets for another instance or an edited image', async () => {
  const { manager, client, service, claims } = setup();
  await manager.change(mcpUrl, { observability: true }, client, service, () => {});
  await expect(manager.privateEnvironment('http://127.0.0.1:7717/mcp', claims[0])).rejects.toThrow('another instance');
  const changed: ContainerClaim = { ...claims[0], runtime: { ...claims[0].runtime!, imageName: 'untrusted:latest' } };
  await expect(manager.privateEnvironment(mcpUrl, changed)).rejects.toThrow('unrecognized image');
  expect(observabilityAppId(mcpUrl)).not.toBe(observabilityAppId('http://127.0.0.1:7717/mcp'));
});

it('does not enable export when baseline setup fails or selection changes', async () => {
  const { manager, identity, client, service } = setup();
  vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
  await expect(manager.change(mcpUrl, { observability: true }, client, service, () => {})).rejects.toThrow('HTTP 503');
  expect(identity.setFeatures).not.toHaveBeenCalled();
  await expect(manager.change(mcpUrl, { observability: true }, client, service, () => {
    throw new Error('Selected environment changed');
  })).rejects.toThrow('environment changed');
  expect(identity.setFeatures).not.toHaveBeenCalled();
});

it('never silently recreates credentials for registered telemetry storage', async () => {
  const { manager, vault, identity, client, service } = setup();
  await manager.change(mcpUrl, { observability: true }, client, service, () => {});
  vault.read.mockResolvedValueOnce(null);
  await expect(manager.change(mcpUrl, { observability: true }, client, service, () => {})).rejects.toThrow('credentials are missing');
  expect(vault.save).toHaveBeenCalledTimes(1);
  expect(identity.setFeatures).toHaveBeenCalledTimes(1);
});
