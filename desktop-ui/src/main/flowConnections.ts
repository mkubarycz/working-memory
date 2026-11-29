import { createServer } from 'node:http';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { open, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { NativeInstanceCredentialVault } from './instancePasswordVault';
import type { NativeCredentialStorage } from './credentialVault';
import { oauthSetupSchema, connectionUpdateSchema, type ConnectionSettings, type ConnectionUpdate, type OAuthConnection, type OAuthSetup, type WorkingMemoryConnection } from '../../../shared/flows';
import { projectConnection, projectOAuthConnection, connectionImportSchema, connectionSpecSchema, connectionStatusSchema } from '../../../control-plane/src/flowDocuments';
import type { FlowDocumentClient } from '../../../shared/flowDocumentClient';

interface Secrets { clientSecret?: string; accessToken?: string; refreshToken?: string; expiresAt?: number }
export type ConnectionDocuments = Pick<FlowDocumentClient, 'list' | 'create' | 'read' | 'update' | 'authState' | 'importConnections' | 'saveConnection'>;
export class FlowConnections {
  private readonly pendingAccess = new Map<string, Promise<{ id: string; accessToken: string }>>();
  private readonly pendingGmail = new Map<string, Promise<OAuthConnection>>();
  private readonly imports = new Map<string, Promise<void>>();
  constructor(private readonly directory: string, private readonly native: NativeCredentialStorage,
    private readonly openExternal: (url: string) => Promise<void>,
    private documents?: (origin: string) => ConnectionDocuments) {}
  useDocuments(documents: (origin: string) => ConnectionDocuments): void { this.documents = documents; }
  private api(origin: string): ConnectionDocuments {
    if (!this.documents) throw new Error('Connection document API is not initialized.');
    return this.documents(origin);
  }
  private file(origin: string): string { return join(this.directory, createHash('sha256').update(origin).digest('hex') + '.json'); }
  private vault(id: string): NativeInstanceCredentialVault {
    return new NativeInstanceCredentialVault(this.native, process.platform, join(this.directory, z.string().uuid().parse(id)));
  }
  async list(origin: string): Promise<OAuthConnection[]> {
    let imported = this.imports.get(origin);
    if (!imported) {
      imported = this.importLegacy(origin);
      this.imports.set(origin, imported);
    }
    try { await imported; }
    catch (error) { this.imports.delete(origin); throw error; }
    return (await this.api(origin).list('Connection')).filter(document => document.spec.oauth !== undefined).map(projectOAuthConnection);
  }
  async listAll(origin: string): Promise<Array<OAuthConnection | WorkingMemoryConnection>> {
    await this.list(origin);
    return (await this.api(origin).list('Connection')).flatMap<OAuthConnection | WorkingMemoryConnection>(document => {
      const spec = connectionSpecSchema.parse(document.spec);
      if (spec.oauth) return [projectOAuthConnection(document)];
      if (spec.workingMemory) return [{ id: document.metadata.id, name: spec.name, type: 'working-memory',
        clientId: spec.workingMemory.clientId ?? '', connected: document.status.connected === true }];
      return [];
    });
  }
  async readSettings(origin: string, id: string): Promise<ConnectionSettings> {
    const document = await this.api(origin).read('Connection', z.string().uuid().parse(id));
    const spec = connectionSpecSchema.parse(document.spec), queue = projectConnection(document);
    if (spec.oauth) return { ...projectOAuthConnection(document), ...queue };
    if (spec.workingMemory) return { ...queue, type: 'working-memory',
      clientId: spec.workingMemory.clientId ?? '', connected: connectionStatusSchema.parse(document.status).connected };
    throw new Error('Connection has no account configuration. Import its local definition.');
  }
  async saveWorkingMemory(origin: string, input: { id: string; revision: number; name: string; concurrency: number; minIntervalMs: number }): Promise<WorkingMemoryConnection> {
    const document = await this.api(origin).read('Connection', input.id);
    const spec = connectionSpecSchema.parse(document.spec);
    if (!spec.workingMemory) throw new Error('This is not a Working Memory connection.');
    const saved = await this.api(origin).update('Connection', input.id, input.revision,
      { name: input.name, concurrency: input.concurrency, minIntervalMs: input.minIntervalMs });
    return { id: saved.metadata.id, name: String(saved.spec.name), type: 'working-memory',
      clientId: spec.workingMemory.clientId ?? '', connected: saved.status.connected === true };
  }
  private async importLegacy(origin: string): Promise<void> {
    let source: string;
    try { source = await readFile(this.file(origin), 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    const { connections } = connectionImportSchema.parse({ connections: JSON.parse(source) });
    await this.api(origin).importConnections(connections);
  }
  private async save(origin: string, connection: OAuthConnection): Promise<OAuthConnection> {
    const api = this.api(origin), { id, name, connected, ...oauth } = connection;
    const documents = await api.list('Connection'), previous = documents.find(document => document.metadata.id === id);
    const document = previous
      ? await api.update('Connection', id, previous.metadata.resourceVersion, { name, oauth })
      : await api.create('Connection', { name, oauth });
    return projectOAuthConnection(await api.authState(document.metadata.id, document.metadata.resourceVersion, connected));
  }
  async ensureGmail(origin: string): Promise<OAuthConnection> {
    const pending = this.pendingGmail.get(origin);
    if (pending) return pending;
    const request = this.provisionGmail(origin);
    this.pendingGmail.set(origin, request);
    try { return await request; } finally { this.pendingGmail.delete(origin); }
  }
  private async provisionGmail(origin: string): Promise<OAuthConnection> {
    const connections = await this.list(origin);
    const matches = connections.filter(connection => new URL(connection.authorizationUrl).hostname === 'accounts.google.com'
      && connection.scopes.split(/\s+/).some(scope => scope.startsWith('https://www.googleapis.com/auth/gmail.')));
    const existing = matches.find(connection => connection.connected) ?? matches.find(connection => !!connection.clientId) ?? matches[0];
    if (existing) {
      if (existing.name === 'Untitled connection' && !existing.clientId && !existing.connected) {
        existing.name = 'Gmail'; existing.scopes = 'https://www.googleapis.com/auth/gmail.modify';
        return this.save(origin, existing);
      }
      return existing;
    }
    const connection: OAuthConnection = { id: randomUUID(), name: 'Gmail', clientId: '',
      authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth', tokenUrl: 'https://oauth2.googleapis.com/token',
      scopes: 'https://www.googleapis.com/auth/gmail.modify', connected: false };
    return this.save(origin, connection);
  }
  async importGoogleClient(origin: string, id: string, path: string): Promise<OAuthConnection> {
    const vault = this.vault(id);
    if (!vault.available()) throw new Error('Native secure storage is required to import the OAuth configuration.');
    const connections = await this.list(origin), previous = connections.find(connection => connection.id === id);
    if (!previous) throw new Error('Connection not found.');
    const before = await this.api(origin).read('Connection', id);
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let installed: { client_id: string; client_secret?: string };
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 65536) throw new Error('Select a regular Google Desktop OAuth JSON file up to 64 KiB.');
      try {
        installed = z.object({ installed: z.object({
          client_id: z.string().endsWith('.apps.googleusercontent.com'),
          client_secret: z.string().max(4000).optional(),
        }) }).parse(JSON.parse(await file.readFile('utf8'))).installed;
      } catch {
        throw new Error('This is not a valid Google Desktop OAuth client JSON. Download the Desktop app client, not a Web application or service-account key.');
      }
    } finally { await file.close(); }
    const stored = previous.clientId === installed.client_id ? await vault.read(origin) : null;
    const secrets: Secrets = stored ? JSON.parse(stored) as Secrets : {};
    const connection: OAuthConnection = { ...previous, clientId: installed.client_id,
      authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth', tokenUrl: 'https://oauth2.googleapis.com/token',
      connected: previous.clientId === installed.client_id && previous.connected };
    const { name, connected, id: _id, ...oauth } = connection;
    const configured = await this.api(origin).update('Connection', id, before.metadata.resourceVersion, { name, oauth });
    const disconnected = await this.api(origin).authState(id, configured.metadata.resourceVersion, false);
    await vault.save(origin, JSON.stringify({ ...secrets, clientSecret: installed.client_secret ?? secrets.clientSecret }));
    return projectOAuthConnection(await this.api(origin).authState(id, disconnected.metadata.resourceVersion, connected));
  }
  async create(origin: string): Promise<OAuthConnection> {
    const connection: OAuthConnection = { id: randomUUID(), name: 'Untitled connection', clientId: '',
      authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth', tokenUrl: 'https://oauth2.googleapis.com/token',
      scopes: 'https://www.googleapis.com/auth/gmail.readonly', connected: false };
    await this.list(origin);
    return this.save(origin, connection);
  }
  async configure(origin: string, raw: ConnectionUpdate): Promise<OAuthConnection> {
    const input = connectionUpdateSchema.parse(raw);
    const connections = await this.list(origin), previous = connections.find(connection => connection.id === input.id);
    if (!previous) throw new Error('Connection not found. Reload Connections.');
    const changed = (['clientId', 'authorizationUrl', 'tokenUrl', 'scopes'] as const).some(key => previous[key] !== input[key]);
    const connection = await this.api(origin).saveConnection(input);
    if (changed) await this.vault(input.id).forget(origin);
    return connection;
  }
  private async tokens(url: string, parameters: URLSearchParams): Promise<Secrets> {
    const response = await fetch(url, { method: 'POST', body: parameters, redirect: 'error', signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(`Account token exchange failed (HTTP ${response.status}). Reconnect the account.`);
    const data = z.object({ access_token: z.string().min(1), refresh_token: z.string().optional(), expires_in: z.number().optional() }).parse(await response.json());
    return { accessToken: data.access_token, refreshToken: data.refresh_token,
      expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000 };
  }
  async connect(origin: string, raw: OAuthSetup): Promise<OAuthConnection> {
    const input = oauthSetupSchema.parse(raw);
    const id = input.id ?? randomUUID();
    const vault = this.vault(id);
    if (!vault.available()) throw new Error('Native secure storage is required for Connections. No plaintext fallback is used.');
    const previous = (await this.list(origin)).find(connection => connection.id === id);
    if (!previous) throw new Error('Create the Connection document before connecting an account.');
    const before = await this.api(origin).read('Connection', id);
    const stored = previous?.clientId === input.clientId ? await vault.read(origin) : null;
    const saved: Secrets = stored ? JSON.parse(stored) as Secrets : {};
    const clientSecret = input.clientSecret || saved.clientSecret;
    const state = randomBytes(32).toString('hex'), verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const server = createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Could not open the local sign-in callback.');
      const redirect = `http://127.0.0.1:${address.port}/callback`;
      const authorization = new URL(input.authorizationUrl);
      for (const [key, value] of Object.entries({ client_id: input.clientId, redirect_uri: redirect, response_type: 'code',
        scope: input.scopes, state, code_challenge: challenge, code_challenge_method: 'S256', access_type: 'offline', prompt: 'consent' })) {
        authorization.searchParams.set(key, value);
      }
      const code = await new Promise<string>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Account sign-in timed out. Try again.')), 180000);
        server.on('request', (req, res) => {
          const url = new URL(req.url ?? '/', redirect);
          if (url.pathname !== '/callback' || url.searchParams.get('state') !== state) { res.writeHead(400).end('Invalid callback.'); return; }
          clearTimeout(timeout);
          const code = url.searchParams.get('code');
          res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }).end(code ? 'Connected. Return to Working Memory.' : 'Sign-in was not completed.');
          if (code) resolve(code); else reject(new Error('Account sign-in was declined.'));
        });
        void this.openExternal(authorization.href).catch(error => { clearTimeout(timeout); reject(error); });
      });
      const secret = await this.tokens(input.tokenUrl, new URLSearchParams({ grant_type: 'authorization_code', code,
        client_id: input.clientId, redirect_uri: redirect, code_verifier: verifier,
        ...(clientSecret ? { client_secret: clientSecret } : {}) }));
      const connection: OAuthConnection = { id, name: input.name, clientId: input.clientId,
        authorizationUrl: input.authorizationUrl, tokenUrl: input.tokenUrl, scopes: input.scopes, connected: true };
      const { name, connected: _connected, id: _id, ...oauth } = connection;
      const configured = await this.api(origin).update('Connection', id, before.metadata.resourceVersion, { name, oauth });
      const disconnected = await this.api(origin).authState(id, configured.metadata.resourceVersion, false);
      await vault.save(origin, JSON.stringify({ ...secret, clientSecret }));
      return projectOAuthConnection(await this.api(origin).authState(id, disconnected.metadata.resourceVersion, true));
    } finally { server.close(); }
  }
  async disconnect(origin: string, id: string): Promise<void> {
    await this.vault(id).forget(origin);
    const document = await this.api(origin).read('Connection', id);
    await this.api(origin).authState(id, document.metadata.resourceVersion, false);
  }
  async access(origin: string, id: string): Promise<{ id: string; accessToken: string }> {
    const key = `${origin}:${id}`, pending = this.pendingAccess.get(key);
    if (pending) return pending;
    const request = this.readAccess(origin, id);
    this.pendingAccess.set(key, request);
    try { return await request; } finally { this.pendingAccess.delete(key); }
  }
  private async readAccess(origin: string, id: string): Promise<{ id: string; accessToken: string }> {
    const connection = (await this.list(origin)).find(connection => connection.id === id);
    if (!connection?.connected) throw new Error('Select and connect an account for this runner.');
    const vault = this.vault(id);
    const ensureCurrent = async () => {
      const current = (await this.list(origin)).find(candidate => candidate.id === id);
      if (!current?.connected || (['clientId', 'authorizationUrl', 'tokenUrl', 'scopes'] as const)
        .some(key => current[key] !== connection[key])) throw new Error('Connection changed or disconnected during token access.');
    };
    const stored = await vault.read(origin);
    if (!stored) throw new Error('The saved connection is unavailable. Reconnect the account.');
    let secrets = JSON.parse(stored) as Secrets;
    if (!secrets.accessToken || (secrets.expiresAt ?? 0) <= Date.now() + 60000) {
      if (!secrets.refreshToken) throw new Error('This account requires sign-in again.');
      const refreshed = await this.tokens(connection.tokenUrl, new URLSearchParams({
        grant_type: 'refresh_token', refresh_token: secrets.refreshToken, client_id: connection.clientId,
        ...(secrets.clientSecret ? { client_secret: secrets.clientSecret } : {}),
      }));
      await ensureCurrent();
      secrets = { ...secrets, ...refreshed, refreshToken: refreshed.refreshToken ?? secrets.refreshToken };
      await vault.save(origin, JSON.stringify(secrets));
    }
    await ensureCurrent();
    return { id, accessToken: z.string().min(1).parse(secrets.accessToken) };
  }
}
