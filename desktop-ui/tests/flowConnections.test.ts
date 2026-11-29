import { expect, it, vi } from 'vitest';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { FlowConnections } from '../src/main/flowConnections';
import { openStore } from '../../control-plane/src/store';
import { loadKinds } from '../../control-plane/src/kinds/loader';
import { startServer } from '../../control-plane/src/server';
import { InstanceIdentity } from '../../control-plane/src/instanceIdentity';
import { ControlPlaneClient } from '../../shared/controlPlaneClient';
import { FlowDocumentClient } from '../../shared/flowDocumentClient';
import { NativeInstanceCredentialVault } from '../src/main/instancePasswordVault';

it('uses browser PKCE sign-in, stores encrypted origin-bound credentials and injects only refreshed access tokens', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wm-flow-connection-'));
  const key = randomBytes(32);
  const native = {
    isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString(value: string) {
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
      const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), data]);
    },
    decryptString(value: Buffer) {
      const decipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
      decipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString('utf8');
    },
  };
  const realFetch = global.fetch;
  await loadKinds();
  const stores = [openStore(':memory:'), openStore(':memory:')];
  const owners = await Promise.all(stores.map(store => new InstanceIdentity(store.db).initialize('synthetic native connection owner password')));
  const servers = await Promise.all(stores.map(store => startServer({ port: 0, store })));
  const clients = servers.map((server, index) => new ControlPlaneClient({
    resolveUrl: () => `${server.url}/mcp`, getToken: () => owners[index].token,
  }));
  const documents = clients.map(client => new FlowDocumentClient(client));
  const requests: URLSearchParams[] = [];
  vi.spyOn(global, 'fetch').mockImplementation(async (url, options) => {
    if (String(url).startsWith('http://127.0.0.1:')) return realFetch(url, options);
    expect(['https://provider.example.invalid/token', 'https://oauth2.googleapis.com/token']).toContain(String(url));
    const body = new URLSearchParams(String(options?.body)); requests.push(body);
    return Response.json({ access_token: requests.length === 1 ? 'temporary-access-token' : 'refreshed-access-token',
      ...(requests.length === 1 ? { refresh_token: 'private-refresh-token', expires_in: 0 } : { expires_in: 3600 }) });
  });

  try {
    const connections = new FlowConnections(directory, native, async authorization => {
      const url = new URL(authorization);
      expect(url.searchParams.get('code_challenge_method')).toBe('S256');
      expect(url.searchParams.get('scope')).toBe(url.hostname === 'provider.example.invalid'
        ? 'mail.read' : 'https://www.googleapis.com/auth/gmail.modify');
      const callback = new URL(url.searchParams.get('redirect_uri')!);
      callback.searchParams.set('state', url.searchParams.get('state')!);
      callback.searchParams.set('code', 'one-time-code');
      await realFetch(callback);
    }, origin => documents[origin === 'http://127.0.0.1:7717' ? 0 : 1]);
    const origin = 'http://127.0.0.1:7717';
    const initial = await documents[0].create('Connection', { name: 'Example mail', oauth: {
      clientId: 'public-client-id', authorizationUrl: 'https://provider.example.invalid/authorize',
      tokenUrl: 'https://provider.example.invalid/token', scopes: 'mail.read',
    } });
    const connection = await connections.connect(origin, { id: initial.metadata.id, name: 'Example mail', clientId: 'public-client-id',
      clientSecret: 'private-client-secret', authorizationUrl: 'https://provider.example.invalid/authorize',
      tokenUrl: 'https://provider.example.invalid/token', scopes: 'mail.read' });
    expect(requests[0].get('code_verifier')).toBeTruthy();
    expect(requests[0].get('grant_type')).toBe('authorization_code');
    expect(JSON.stringify(await connections.list(origin))).not.toMatch(/private-refresh-token|temporary-access-token|private-client-secret/);
    const refreshed = await Promise.all([connections.access(origin, connection.id), connections.access(origin, connection.id)]);
    expect(refreshed).toEqual([{ id: connection.id, accessToken: 'refreshed-access-token' }, { id: connection.id, accessToken: 'refreshed-access-token' }]);
    expect(requests).toHaveLength(2);
    expect(requests[1].get('refresh_token')).toBe('private-refresh-token');
    expect(requests[1].get('grant_type')).toBe('refresh_token');
    expect(await connections.list('http://127.0.0.1:9917')).toEqual([]);
    await expect(connections.access('http://127.0.0.1:9917', connection.id)).rejects.toThrow('Select and connect');
    const { connected: _connected, ...metadata } = connection;
    const revision = (await documents[0].read('Connection', connection.id)).metadata.resourceVersion;
    expect((await connections.configure(origin, { ...metadata, name: 'Renamed connection', revision, concurrency: 2, minIntervalMs: 1000 })).connected).toBe(true);
    await expect(connections.configure(origin, { ...metadata, name: 'Stale rename', revision,
      concurrency: 2, minIntervalMs: 1000 })).rejects.toThrow('Conflict');
    expect(JSON.stringify(stores[0].listDocuments({ kind: 'Connection' }))).not.toMatch(/private-refresh-token|temporary-access-token|private-client-secret/);
    for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) {
        expect((await readFile(join(entry.parentPath, entry.name))).toString('utf8'))
          .not.toMatch(/private-refresh-token|temporary-access-token|refreshed-access-token|private-client-secret/);
      }
    }
    await connections.disconnect(origin, connection.id);
    expect((await connections.list(origin))[0]).toMatchObject({ id: connection.id, connected: false, name: 'Renamed connection' });
    await expect(connections.access(origin, connection.id)).rejects.toThrow('Select and connect');
    const placeholder = await connections.create(origin);
    const defaults = await Promise.all([connections.ensureGmail(origin), connections.ensureGmail(origin)]);
    expect(defaults.map(connection => connection.id)).toEqual([placeholder.id, placeholder.id]);
    expect(defaults[0]).toMatchObject({ name: 'Gmail', connected: false, scopes: 'https://www.googleapis.com/auth/gmail.modify' });
    expect((await connections.list(origin)).filter(connection => connection.name === 'Gmail')).toHaveLength(1);
    const inputFile = join(directory, 'downloaded-google-client.json');
    await writeFile(inputFile, JSON.stringify({ installed: {
      client_id: 'test-desktop.apps.googleusercontent.com', client_secret: 'imported-private-secret',
    } }), { mode: 0o600 });
    const imported = await connections.importGoogleClient(origin, placeholder.id, inputFile);
    expect(imported.clientId).toBe('test-desktop.apps.googleusercontent.com');
    expect(imported.connected).toBe(false);
    expect(JSON.stringify(await connections.list(origin))).not.toContain('imported-private-secret');
    const credentialFiles = await readdir(join(directory, placeholder.id));
    for (const file of credentialFiles) expect((await readFile(join(directory, placeholder.id, file))).toString('utf8')).not.toContain('imported-private-secret');
    const invalidFile = join(directory, 'wrong-client-type.json');
    await writeFile(invalidFile, JSON.stringify({ web: { client_id: 'wrong.apps.googleusercontent.com' } }));
    await expect(connections.importGoogleClient(origin, placeholder.id, invalidFile)).rejects.toThrow('Desktop OAuth');
    await connections.connect(origin, { id: imported.id, name: imported.name, clientId: imported.clientId,
      authorizationUrl: imported.authorizationUrl, tokenUrl: imported.tokenUrl, scopes: imported.scopes });
    expect(requests[2].get('client_secret')).toBe('imported-private-secret');
    expect((await connections.ensureGmail(origin)).connected).toBe(true);
  } finally {
    vi.restoreAllMocks();
    await Promise.all(clients.map(client => client.dispose()));
    await Promise.all(servers.map(server => server.close()));
    stores.forEach(store => store.close());
    await rm(directory, { recursive: true, force: true });
  }
});

it('imports local definitions once through real MCP, retains vault IDs and local bytes across disk reopen, and fails changed/malformed imports visibly', async () => {
  await loadKinds();
  const directory = await mkdtemp(join(tmpdir(), 'wm-native-import-')), file = join(directory, 'store.sqlite');
  const native = { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (value: string) => Buffer.from(value).map(byte => byte ^ 0xaa),
    decryptString: (value: Buffer) => value.map(byte => byte ^ 0xaa).toString('utf8') };
  const origin = 'http://127.0.0.1:7717', id = randomUUID();
  const legacy = { id, name: 'Imported Gmail', clientId: 'public-imported-client',
    authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth', tokenUrl: 'https://oauth2.googleapis.com/token',
    scopes: 'https://www.googleapis.com/auth/gmail.readonly', connected: true };
  const source = JSON.stringify([legacy]), local = join(directory, createHash('sha256').update(origin).digest('hex') + '.json');
  await writeFile(local, source);
  await new NativeInstanceCredentialVault(native, process.platform, join(directory, id)).save(origin,
    JSON.stringify({ accessToken: 'synthetic-vault-token', refreshToken: 'synthetic-refresh', expiresAt: Date.now() + 3600000 }));
  let store = openStore(file);
  const owner = await new InstanceIdentity(store.db).initialize('synthetic import owner password');
  store.createDocument({ kind: 'Connection', id, spec: { name: legacy.name, concurrency: 3, minIntervalMs: 12 } });
  let server = await startServer({ port: 0, store });
  let client = new ControlPlaneClient({ resolveUrl: () => `${server.url}/mcp`, getToken: () => owner.token });
  let documents = new FlowDocumentClient(client);
  const service = () => new FlowConnections(directory, native, async () => {}, () => documents);
  try {
    const connections = service();
    expect(await connections.list(origin)).toEqual([legacy]);
    expect(await connections.access(origin, id)).toEqual({ id, accessToken: 'synthetic-vault-token' });
    const imported = await documents.read('Connection', id);
    expect(imported.spec).toMatchObject({ concurrency: 3, minIntervalMs: 12 });
    await documents.update('Connection', id, imported.metadata.resourceVersion, { name: 'API-owned rename' });
    expect(await readFile(local, 'utf8')).toBe(source);
    await client.dispose(); await server.close(); store.close();
    store = openStore(file); server = await startServer({ port: 0, store });
    client = new ControlPlaneClient({ resolveUrl: () => `${server.url}/mcp`, getToken: () => owner.token });
    documents = new FlowDocumentClient(client);
    const reopened = service();
    expect(await reopened.list(origin)).toEqual([{ ...legacy, name: 'API-owned rename' }]);
    expect(await reopened.access(origin, id)).toEqual({ id, accessToken: 'synthetic-vault-token' });
    expect(await readFile(local, 'utf8')).toBe(source);
    const before = await documents.read('Connection', id);
    await writeFile(local, JSON.stringify([{ ...legacy, clientId: 'changed-local-client' }]));
    await expect(service().list(origin)).rejects.toThrow('legacy import changed');
    expect(await documents.read('Connection', id)).toEqual(before);
    await writeFile(local, JSON.stringify([{ ...legacy, refreshToken: 'forbidden-document-secret' }]));
    await expect(service().list(origin)).rejects.toThrow('refreshToken');
    expect(JSON.stringify(await documents.read('Connection', id))).not.toMatch(/synthetic-vault-token|synthetic-refresh|forbidden-document-secret/);
  } finally {
    await client.dispose(); await server.close(); store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
