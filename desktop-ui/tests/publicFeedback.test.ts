import { constants, createDecipheriv, generateKeyPairSync, privateDecrypt } from 'node:crypto';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { encryptPublicFeedback, uploadPublicFeedback, validatePublicFeedbackConfiguration } from '../../shared/publicFeedback';
import { FEEDBACK_SERVICE, PublicFeedbackConfigStore } from '../src/main/publicFeedbackConfig';
import { DesktopCredentialVault } from '../src/main/credentialVault';
import { FeedbackSender } from '../src/main/topicSharing';

const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const requestId = 'ed9cc832-401a-4fba-9fd0-33cb7b0f2d0c';
const configuration = { version: 1 as const, uploadUrl: `${FEEDBACK_SERVICE}/reports`,
  publicKey: keys.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
  deviceId: requestId, deviceToken: 'd'.repeat(43) };
const context = { desktop: { version: 'fixture', build: 'fixture' }, backend: { version: 'fixture' } };
const response = (value: unknown) => new Response(JSON.stringify(value));
const pending = { state: 'pending', pairingCode: 'ABCDEF123456', expiresAt: '2099-01-01T00:00:00.000Z' };
function vault(directory: string) {
  return new DesktopCredentialVault({ isEncryptionAvailable: () => false,
    encryptString: () => { throw new Error('No native storage'); }, decryptString: () => { throw new Error('No native storage'); } },
  'darwin', join(directory, 'vault.key'));
}
describe('automatically connected encrypted Feedback', () => {
  it('preserves receiver envelope encryption/AAD and plaintext-digest filename', () => {
    const payload = encryptPublicFeedback('private evidence', requestId, configuration);
    expect(payload.envelope).not.toContain('private evidence');
    const envelope = JSON.parse(payload.envelope);
    const key = privateDecrypt({ key: keys.privateKey, oaepHash: 'sha256', padding: constants.RSA_PKCS1_OAEP_PADDING }, Buffer.from(envelope.key, 'base64'));
    const decrypt = (id: string) => {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'));
      decipher.setAAD(Buffer.from(`wm-feedback-inbox-v1:${id}:${envelope.recipient}`));
      decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(envelope.data, 'base64')), decipher.final()]).toString();
    };
    expect(decrypt(requestId)).toBe('private evidence');
    expect(() => decrypt('different-id')).toThrow();
    expect(payload.url).toBe(encryptPublicFeedback('private evidence', requestId, configuration).url);
    expect(payload.url).toMatch(new RegExp(`${requestId}-[a-f0-9]{64}\\.json$`));
    for (const uploadUrl of ['http://example.test/reports', `${configuration.uploadUrl}?sig=secret`, 'https://user:password@example.test/reports']) {
      expect(() => validatePublicFeedbackConfiguration({ ...configuration, uploadUrl })).toThrow();
    }
  });
  it('prepares and sends from a new installation without a manual connect, protecting credentials before enrollment', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wm-feedback-device-'));
    try {
      const file = join(directory, 'device.json');
      let registration: Record<string, string> = {};
      const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
        expect(init?.redirect).toBe('error');
        expect(url).not.toMatch(/proof|token|sig=/);
        if (url.endsWith('devices/register')) {
          expect(await readFile(file, 'utf8')).not.toContain(JSON.parse(String(init?.body)).token);
          registration = JSON.parse(String(init?.body));
          return response({ state: 'connected' });
        }
        if (url.endsWith('devices/status')) return response({ state: 'connected' });
        if (url.endsWith('devices/disconnect')) return response({ state: 'revoked' });
        if (url.includes('/reports/')) return response({ queued: true, requestId });
        return response(configuration);
      });
      const store = new PublicFeedbackConfigStore(file, vault(directory), fetcher);
      expect((await store.status()).state).toBe('disconnected');
      const sender = new FeedbackSender(async () => ({ topic: { title: 'Test', body: 'Private evidence' }, sourceUrl: '', context }),
        operation => operation === 'prepare' ? store.readForNewReport() : store.read());
      vi.stubGlobal('fetch', fetcher);
      await sender.prepare('topic', requestId);
      expect(fetcher.mock.calls.filter(([url]) => url.includes('/reports/'))).toHaveLength(0);
      expect(await sender.send('topic', requestId)).toMatchObject({ status: 'queued', requestId });
      expect(fetcher.mock.calls.filter(([url]) => url.endsWith('devices/register'))).toHaveLength(1);
      expect(await store.read()).toMatchObject({ deviceToken: registration.token, deviceId: registration.id });
      expect(JSON.stringify(await store.status())).not.toContain(registration.proof);
      expect(await readFile(file, 'utf8')).not.toContain(registration.token);
      await store.clear();
      expect((await store.status()).state).toBe('disconnected');
      await expect(access(file)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { vi.unstubAllGlobals(); await rm(directory, { recursive: true, force: true }); }
  });
  it('does not re-enable old SAS configuration or save credentials to insecure Linux storage', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wm-feedback-insecure-'));
    try {
      const encryptString = vi.fn((value: string) => Buffer.from(value));
      const insecure = new DesktopCredentialVault({ isEncryptionAvailable: () => true,
        getSelectedStorageBackend: () => 'basic_text', encryptString, decryptString: value => value.toString() },
      'linux', join(directory, 'vault.key'));
      const file = join(directory, 'device.json');
      await writeFile(file, JSON.stringify({ encryptedApiKey: 'legacy-SAS-configuration' }));
      const store = new PublicFeedbackConfigStore(file, insecure);
      expect((await store.status()).state).toBe('disconnected');
      await expect(store.read()).rejects.toThrow('OS-backed credential storage');
      await expect(store.connect()).rejects.toThrow('OS-backed credential storage');
      expect(encryptString).not.toHaveBeenCalled();
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  it('keeps revocation and network errors explicit', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wm-feedback-errors-'));
    try {
      const fetcher = vi.fn().mockResolvedValueOnce(response({ state: 'connected' }))
        .mockResolvedValueOnce(response({ state: 'revoked' })).mockRejectedValueOnce(new Error('offline'));
      const store = new PublicFeedbackConfigStore(join(directory, 'device.json'), vault(directory), fetcher);
      await store.connect();
      expect((await store.status()).state).toBe('revoked');
      await expect(store.status()).rejects.toThrow('unreachable');
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  it('recovers expired credentials only for new preparations and serializes concurrent fresh enrollment', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wm-feedback-expired-prepare-'));
    try {
      const file = join(directory, 'device.json');
      const registrations: Array<Record<string, string>> = [];
      let expiredId = '';
      const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('devices/register')) {
          const device = JSON.parse(String(init?.body));
          expect(await readFile(file, 'utf8')).not.toContain(device.token);
          registrations.push(device);
          return response({ state: 'connected' });
        }
        if (url.endsWith('devices/status')) return response({
          state: JSON.parse(String(init?.body)).id === expiredId ? 'expired' : 'connected',
        });
        if (url.includes('/reports/')) return response({ queued: true, requestId: otherRequest });
        return response(configuration);
      });
      const store = new PublicFeedbackConfigStore(file, vault(directory), fetcher);
      expiredId = (await store.read()).deviceId!;
      const protectedFile = await readFile(file, 'utf8');
      const source = vi.fn(async () => ({ topic: { title: 'Test', body: 'Evidence' }, sourceUrl: '', context }));
      const sender = new FeedbackSender(source, operation => operation === 'prepare' ? store.readForNewReport() : store.read());
      await expect(sender.send('topic', requestId)).rejects.toThrow('credentials are expired');
      expect(source).not.toHaveBeenCalled();
      expect(await readFile(file, 'utf8')).toBe(protectedFile);
      const otherRequest = '652baf6c-3a8b-4814-b5d7-87d7da0dc948';
      await Promise.all([sender.prepare('topic', requestId), sender.prepare('other', otherRequest)]);
      expect(registrations).toHaveLength(2);
      for (const field of ['id', 'proof', 'token']) expect(registrations[0][field]).not.toBe(registrations[1][field]);
      expect(fetcher.mock.calls.some(([url]) => url.includes('/reports/'))).toBe(false);
      vi.stubGlobal('fetch', fetcher);
      expect(await sender.send('other', otherRequest)).toMatchObject({ status: 'queued', requestId: otherRequest });
      expect(fetcher.mock.calls.filter(([url]) => url.includes('/reports/'))).toHaveLength(1);
      const upload = fetcher.mock.calls.find(([url]) => url.includes('/reports/'));
      expect(upload?.[1]?.headers).toMatchObject({
        authorization: `Bearer ${registrations[1].token}`, 'x-feedback-device': registrations[1].id,
      });
    } finally { vi.unstubAllGlobals(); await rm(directory, { recursive: true, force: true }); }
  });
  it.each(['revoked', 'offline', 'invalid JSON', 'HTTP 403', 'HTTP 429', 'malformed configuration', 'malformed saved configuration'])(
    'does not replace saved credentials during new preparation on %s', async failure => {
      const directory = await mkdtemp(join(tmpdir(), 'wm-feedback-prepare-rejected-'));
      try {
        const file = join(directory, 'device.json');
        const fetcher = vi.fn(async (url: string) => {
          if (url.endsWith('devices/register')) return response({ state: 'connected' });
          if (failure === 'offline') throw new Error('offline');
          if (failure === 'invalid JSON') return new Response('invalid JSON');
          if (failure.startsWith('HTTP')) return new Response(null, { status: Number(failure.slice(5)) });
          if (url.endsWith('configuration')) return response({ invalid: true });
          return response({ state: failure === 'revoked' ? 'revoked' : 'connected' });
        });
        const store = new PublicFeedbackConfigStore(file, vault(directory), fetcher);
        await store.connect();
        if (failure === 'malformed saved configuration') await writeFile(file, JSON.stringify({ version: 2, encryptedApiKey: 123 }));
        const saved = await readFile(file, 'utf8');
        const source = vi.fn();
        const sender = new FeedbackSender(source, operation => operation === 'prepare' ? store.readForNewReport() : store.read());
        await expect(sender.prepare('topic', requestId)).rejects.toThrow(
          failure === 'revoked' ? 'credentials are revoked' : failure === 'offline' ? 'unreachable'
            : failure === 'malformed configuration' ? 'invalid public configuration'
              : failure === 'malformed saved configuration' ? 'configuration is malformed' : failure);
        expect(source).not.toHaveBeenCalled();
        expect(await readFile(file, 'utf8')).toBe(saved);
        expect(fetcher.mock.calls.filter(([url]) => url.endsWith('devices/register'))).toHaveLength(1);
      } finally { await rm(directory, { recursive: true, force: true }); }
    });
  it.each(['initial', 'replacement'])('retries uncertain %s registration with the same protected credentials through preparation', async kind => {
    const directory = await mkdtemp(join(tmpdir(), 'wm-feedback-register-retry-'));
    try {
      const registrations: unknown[] = [];
      let expiredId = '';
      let interrupt = false;
      const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('devices/register')) {
          registrations.push(JSON.parse(String(init?.body)));
          if (interrupt) { interrupt = false; throw new Error('Registration response lost'); }
        }
        if (url.endsWith('devices/status')) return response({
          state: JSON.parse(String(init?.body)).id === expiredId ? 'expired' : 'connected',
        });
        return response(url.endsWith('configuration') ? configuration : { state: 'connected' });
      });
      const file = join(directory, 'device.json');
      const store = new PublicFeedbackConfigStore(file, vault(directory), fetcher);
      if (kind === 'replacement') {
        expiredId = (await store.read()).deviceId!;
        registrations.length = 0;
      }
      interrupt = true;
      const source = vi.fn(async () => ({ topic: { title: 'Test', body: 'Evidence' }, sourceUrl: '', context }));
      const sender = new FeedbackSender(source, operation => operation === 'prepare' ? store.readForNewReport() : store.read());
      await expect(sender.prepare('topic', requestId)).rejects.toThrow('unreachable');
      expect(source).not.toHaveBeenCalled();
      const protectedFile = await readFile(file, 'utf8');
      const [first, second] = await Promise.all([sender.prepare('topic', requestId), sender.prepare('topic', requestId)]);
      expect(first).toEqual(second);
      expect(registrations).toHaveLength(2);
      expect(registrations[0]).toEqual(registrations[1]);
      expect(await readFile(file, 'utf8')).toBe(protectedFile);
      expect(source).toHaveBeenCalledTimes(1);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  it.each(['expired', 'revoked'])('never silently replaces %s saved credentials; explicit new connection uses a fresh identity', async state => {
    const directory = await mkdtemp(join(tmpdir(), 'wm-feedback-reconnect-'));
    try {
      const registrations: Array<Record<string, string>> = [];
      let currentState = 'connected';
      const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('devices/register')) {
          registrations.push(JSON.parse(String(init?.body)));
          return response({ state: 'connected' });
        }
        return response(url.endsWith('configuration') ? configuration : { state: currentState });
      });
      const file = join(directory, 'device.json');
      const store = new PublicFeedbackConfigStore(file, vault(directory), fetcher);
      await store.read();
      currentState = state;
      const protectedFile = await readFile(file, 'utf8');
      await expect(store.read()).rejects.toThrow(`credentials are ${state}`);
      expect(await readFile(file, 'utf8')).toBe(protectedFile);
      expect(registrations).toHaveLength(1);
      await store.connect();
      expect(registrations).toHaveLength(2);
      for (const field of ['id', 'proof', 'token']) expect(registrations[0][field]).not.toBe(registrations[1][field]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  it('requires explicit fresh connection for unknown enrollment after restart rather than restoring saved credentials', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wm-feedback-register-restart-'));
    try {
      const file = join(directory, 'device.json');
      let original: unknown;
      const first = new PublicFeedbackConfigStore(file, vault(directory), vi.fn(async (_url, init) => {
        original = JSON.parse(String(init?.body));
        throw new Error('Registration interrupted');
      }));
      await expect(first.read()).rejects.toThrow('unreachable');
      const saved = await readFile(file, 'utf8');
      const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('devices/register')) {
          expect(JSON.parse(String(init?.body))).not.toEqual(original);
          return response({ state: 'connected' });
        }
        return response({ state: 'expired' });
      });
      const restarted = new PublicFeedbackConfigStore(file, vault(directory), fetcher);
      await expect(restarted.read()).rejects.toThrow('Create a new connection');
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(await readFile(file, 'utf8')).toBe(saved);
      await restarted.connect();
      expect(fetcher.mock.calls.filter(([url]) => url.endsWith('devices/register'))).toHaveLength(1);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  it('migrates retained pending credentials, keeps approved credentials and reports old-service incompatibility without code entry', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wm-feedback-legacy-'));
    try {
      const file = join(directory, 'device.json');
      const oldService = vi.fn(async () => response(pending));
      const oldStore = new PublicFeedbackConfigStore(file, vault(directory), oldService);
      await expect(oldStore.read()).rejects.toThrow('service needs an update');
      const saved = await readFile(file, 'utf8');
      expect(await oldStore.status()).toEqual({ enabled: false, state: 'pending', destination: FEEDBACK_SERVICE });
      const upgraded = vi.fn(async (url: string) => response(url.endsWith('devices/status') ? pending
        : url.endsWith('configuration') ? configuration : { state: 'connected' }));
      const store = new PublicFeedbackConfigStore(file, vault(directory), upgraded);
      await store.read();
      expect(upgraded.mock.calls.map(([url]) => url.split('/').slice(-2).join('/'))).toEqual(['devices/status', 'devices/register', 'api/configuration']);
      expect(await readFile(file, 'utf8')).toBe(saved);
      const approved = vi.fn(async (url: string) => response(url.endsWith('configuration') ? configuration : { state: 'connected' }));
      const existing = new PublicFeedbackConfigStore(file, vault(directory), approved);
      await existing.read();
      expect(approved.mock.calls.some(([url]) => url.endsWith('devices/register'))).toBe(false);
      const redirected = new PublicFeedbackConfigStore(file, vault(directory), vi.fn(async (url: string) => response(
        url.endsWith('configuration') ? { ...configuration, uploadUrl: 'https://other.example/reports' } : { state: 'connected' })));
      await expect(redirected.read()).rejects.toThrow('outside the configured service');
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  it('retains identical ciphertext/request identity on uncertain retries, reports queued and never edits source', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const recordReceipt = vi.fn();
    const source = vi.fn(async () => ({ topic: { title: 'Report', body: 'Evidence' }, sourceUrl: 'http://127.0.0.1/mcp', context, recordReceipt }));
    const sender = new FeedbackSender(source, async () => configuration);
    const fetcher = vi.fn().mockRejectedValueOnce(new Error('interrupted')).mockResolvedValueOnce(response({ queued: true, requestId }));
    vi.stubGlobal('fetch', fetcher);
    try {
      await sender.prepare('topic', requestId);
      expect(fetcher).not.toHaveBeenCalled();
      await expect(sender.send('topic', requestId)).rejects.toThrow('could not be confirmed');
      clock.mockReturnValue(1000 + 6 * 60_000);
      const result = await sender.send('topic', requestId);
      expect(result).toMatchObject({ status: 'queued', requestId });
      expect(await sender.send('topic', requestId)).toEqual(result);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(fetcher.mock.calls[0][0]).toBe(fetcher.mock.calls[1][0]);
      expect(fetcher.mock.calls[0][1].body).toBe(fetcher.mock.calls[1][1].body);
      expect(fetcher.mock.calls[0][1].headers).toEqual(fetcher.mock.calls[1][1].headers);
      expect(recordReceipt).not.toHaveBeenCalled();
      expect(source).toHaveBeenCalledTimes(1);
    } finally { clock.mockRestore(); vi.unstubAllGlobals(); }
  });
  it('never binds an uncertain report to fresh credentials after explicit reconnect', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wm-feedback-report-reconnect-'));
    try {
      let expired = false;
      const fetcher = vi.fn(async (url: string) => response(url.endsWith('configuration') ? configuration
        : { state: url.endsWith('devices/status') && expired ? 'expired' : 'connected' }));
      const store = new PublicFeedbackConfigStore(join(directory, 'device.json'), vault(directory), fetcher);
      const sender = new FeedbackSender(async () => ({ topic: { title: 'Test', body: 'Evidence' }, sourceUrl: '', context }),
        operation => operation === 'prepare' ? store.readForNewReport() : store.read());
      const uploads = vi.fn().mockRejectedValueOnce(new Error('Upload response lost')).mockResolvedValueOnce(new Response(null, { status: 403 }));
      vi.stubGlobal('fetch', uploads);
      await sender.prepare('topic', requestId);
      await expect(sender.send('topic', requestId)).rejects.toThrow('could not be confirmed');
      expired = true;
      await store.connect();
      await expect(sender.send('topic', requestId)).rejects.toThrow('not resubmitted with new credentials');
      expect(uploads.mock.calls[0][0]).toBe(uploads.mock.calls[1][0]);
      expect(uploads.mock.calls[0][1].body).toBe(uploads.mock.calls[1][1].body);
      expect(uploads.mock.calls[0][1].headers).toEqual(uploads.mock.calls[1][1].headers);
      expect(fetcher.mock.calls.filter(([url]) => url.endsWith('devices/register'))).toHaveLength(2);
      expect(fetcher.mock.calls.filter(([url]) => url.endsWith('configuration'))).toHaveLength(1);
    } finally { vi.unstubAllGlobals(); await rm(directory, { recursive: true, force: true }); }
  });
  it.each(['prepared', 'uncertain'])('does not rebind an expired %s report, even after its cached snapshot is displaced', async state => {
    const directory = await mkdtemp(join(tmpdir(), 'wm-feedback-original-identity-'));
    try {
      const file = join(directory, 'device.json');
      let expiredId = '';
      const fetcher = vi.fn(async (url: string, init?: RequestInit) => response(url.endsWith('configuration') ? configuration
        : { state: url.endsWith('devices/status') && JSON.parse(String(init?.body)).id === expiredId ? 'expired' : 'connected' }));
      const store = new PublicFeedbackConfigStore(file, vault(directory), fetcher);
      const sender = new FeedbackSender(async () => ({ topic: { title: 'Test', body: 'Evidence' }, sourceUrl: '', context }),
        operation => operation === 'prepare' ? store.readForNewReport() : store.read());
      const uploads = vi.fn();
      vi.stubGlobal('fetch', uploads);
      await sender.prepare('topic', requestId);
      const saved = await readFile(file, 'utf8');
      if (state === 'uncertain') {
        uploads.mockRejectedValueOnce(new Error('Upload response lost'));
        await expect(sender.send('topic', requestId)).rejects.toThrow('could not be confirmed');
      }
      expiredId = (await store.read()).deviceId!;
      await sender.prepare('topic', requestId);
      uploads.mockResolvedValue(new Response(null, { status: 403 }));
      await expect(sender.send('topic', requestId)).rejects.toThrow('not resubmitted with new credentials');
      expect(await readFile(file, 'utf8')).toBe(saved);
      expect(fetcher.mock.calls.filter(([url]) => url.endsWith('devices/register'))).toHaveLength(1);
      expect(uploads.mock.calls[0][1].headers['x-feedback-device']).toBe(expiredId);
      if (state === 'uncertain') {
        expect(uploads.mock.calls[0][0]).toBe(uploads.mock.calls[1][0]);
        expect(uploads.mock.calls[0][1].body).toBe(uploads.mock.calls[1][1].body);
        expect(uploads.mock.calls[0][1].headers).toEqual(uploads.mock.calls[1][1].headers);
      }
      await sender.prepare('other', '652baf6c-3a8b-4814-b5d7-87d7da0dc948');
      const calls = fetcher.mock.calls.length;
      const uploadCount = uploads.mock.calls.length;
      await expect(sender.prepare('topic', requestId)).rejects.toThrow('original Feedback snapshot');
      await expect(sender.send('topic', requestId)).rejects.toThrow('original Feedback snapshot');
      expect(fetcher).toHaveBeenCalledTimes(calls);
      expect(uploads).toHaveBeenCalledTimes(uploadCount);
    } finally { vi.unstubAllGlobals(); await rm(directory, { recursive: true, force: true }); }
  });
  it('expires only unattempted snapshots and treats rejected uploads as errors, not duplicate success', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      const sender = new FeedbackSender(async () => ({ topic: { title: 'Report', body: '' }, sourceUrl: '', context }), async () => configuration);
      await sender.prepare('topic', requestId);
      clock.mockReturnValue(1000 + 6 * 60_000);
      await expect(sender.send('topic', requestId)).rejects.toThrow('snapshot expired');
    } finally { clock.mockRestore(); }
    const payload = encryptPublicFeedback('evidence', requestId, configuration);
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, { status: 409 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 })).mockResolvedValueOnce(new Response(null, { status: 429 }));
    await expect(uploadPublicFeedback(payload, fetcher)).rejects.toThrow('HTTP 409');
    await expect(uploadPublicFeedback(payload, fetcher)).rejects.toThrow('invalid, expired or revoked');
    await expect(uploadPublicFeedback(payload, fetcher)).rejects.toThrow('limit reached');
    await expect(uploadPublicFeedback(payload, vi.fn().mockResolvedValue(response({ queued: false, requestId })))).rejects.toThrow('invalid upload confirmation');
    await expect(uploadPublicFeedback(payload, vi.fn().mockResolvedValue(response({ queued: true, requestId: 'other' })))).rejects.toThrow('invalid upload confirmation');
    expect(fetcher.mock.calls[0][1]).toMatchObject({ method: 'PUT', redirect: 'error',
      headers: { authorization: `Bearer ${configuration.deviceToken}`, 'x-feedback-device': requestId } });
  });
});
