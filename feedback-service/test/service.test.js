import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createPublicKey, generateKeyPairSync, publicEncrypt, randomBytes, randomUUID } from 'node:crypto';
import { createService, revoke, publicConfiguration, hash, MAX_BYTES } from '../src/service.js';
import { createBlobStorage } from '../src/storage.js';
import { createHttpHandler } from '../src/http.js';

const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const configuration = publicConfiguration(keys.publicKey.export({ format: 'pem', type: 'spki' }).toString(), 'https://feedback.example/api');
function fakeBlobs() {
  const blobs = new Map();
  let version = 0;
  const client = { getContainerClient: container => ({ getBlockBlobClient: name => {
    const key = `${container}/${name}`;
    const current = () => {
      if (!blobs.has(key)) throw Object.assign(new Error('Missing'), { statusCode: 404 });
      return blobs.get(key);
    };
    return {
      async download() {
        const value = current();
        return { etag: value.etag, readableStreamBody: (async function* () { yield Buffer.from(value.text); })() };
      },
      async downloadToBuffer() { return Buffer.from(current().text); },
      async getProperties() { return { metadata: current().metadata }; },
      async upload(text, length, options) {
        assert.equal(Buffer.byteLength(text), length);
        const old = blobs.get(key);
        if (options.conditions.ifNoneMatch && old || options.conditions.ifMatch && old?.etag !== options.conditions.ifMatch) {
          throw Object.assign(new Error('Precondition'), { statusCode: 412 });
        }
        blobs.set(key, { text, etag: `${++version}`, metadata: options.metadata });
      },
    };
  } }) };
  return { blobs, client };
}
function fixture() {
  const { client, blobs } = fakeBlobs();
  let clock = 1_800_000_000_000;
  const storage = createBlobStorage(client);
  const handle = createService(storage, configuration, () => clock);
  const device = { id: randomUUID(), proof: randomBytes(32).toString('base64url'), token: randomBytes(32).toString('base64url'), name: 'Test computer' };
  const post = (path, body = device) => handle({ method: 'POST', path: `devices/${path}`, json: async () => body });
  const identity = () => ({ id: device.id, proof: device.proof });
  const connect = () => post('register');
  function report(body = 'Private authored report', requestId = randomUUID()) {
    const key = randomBytes(32), iv = randomBytes(12);
    const recipient = hash(createPublicKey(configuration.publicKey).export({ type: 'spki', format: 'der' }));
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(`wm-feedback-inbox-v1:${requestId}:${recipient}`));
    const data = Buffer.concat([cipher.update(body, 'utf8'), cipher.final()]);
    const envelope = JSON.stringify({ version: 1, requestId, recipient,
      key: publicEncrypt({ key: configuration.publicKey, oaepHash: 'sha256' }, key).toString('base64'),
      iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') });
    const path = `reports/${requestId}-${hash(body)}.json`;
    return { path, envelope, requestId };
  }
  const put = (report, overrides = {}) => handle({ method: 'PUT', path: report.path,
    deviceId: device.id, token: device.token, contentLength: Buffer.byteLength(report.envelope), text: async () => report.envelope, ...overrides });
  const http = createHttpHandler({ ...storage, publicKey: async () => configuration.publicKey }, 'https://feedback.example/api');
  return { storage, blobs, handle, http, device, post, identity, connect, report, put,
    bucket: period => Math.floor(clock / period), advance: ms => { clock += ms; } };
}
const status = code => error => error.status === code;
function httpRequest(path, text, device, overrides = {}) {
  return { url: `https://feedback.example/api/${path}`, params: { path }, method: path.startsWith('reports/') ? 'PUT' : 'POST',
    headers: new Headers({ 'content-length': String(Buffer.byteLength(text)), 'x-feedback-device': device.id, authorization: `Bearer ${device.token}` }),
    body: new ReadableStream({ start(controller) { controller.enqueue(Buffer.from(text)); controller.close(); } }),
    ...overrides };
}
const context = { error: () => assert.fail('Unexpected service failure') };

test('public configuration has only receiver key and credential-free HTTPS service location', async () => {
  const f = fixture();
  const result = await f.handle({ method: 'GET', path: 'configuration' });
  assert.deepEqual(Object.keys(result.body).sort(), ['publicKey', 'uploadUrl', 'version']);
  assert.throws(() => publicConfiguration(configuration.publicKey, 'http://feedback.example/api'));
  assert.throws(() => publicConfiguration(configuration.publicKey, 'https://feedback.example/api?sig=secret'));
  assert.throws(() => publicConfiguration(keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), 'https://feedback.example/api'));
});

test('first public enrollment uploads immediately, hashes secrets and still rejects invalid/revoked credentials', async () => {
  const f = fixture();
  const connected = await f.http(httpRequest('devices/register', JSON.stringify(f.device), f.device), context);
  assert.deepEqual(connected.jsonBody, { state: 'connected' });
  const stored = [...f.blobs.values()].map(item => item.text).join('');
  assert(!stored.includes(f.device.token));
  assert(!stored.includes(f.device.proof));
  await assert.rejects(f.post('status', { ...f.identity(), proof: randomBytes(32).toString('base64url') }), status(403));
  assert.equal((await f.post('status', f.identity())).body.state, 'connected');
  const report = f.report();
  assert.equal((await f.http(httpRequest(report.path, report.envelope, f.device), context)).status, 201);
  await assert.rejects(f.put(f.report(), { token: randomBytes(32).toString('base64url') }), status(403));
  await assert.rejects(f.put(f.report(), { deviceId: randomUUID() }), status(403));
  await f.storage.mutate(state => revoke(state, f.device.id, 1_800_000_000_000));
  assert.equal((await f.post('status', f.identity())).body.state, 'revoked');
  await assert.rejects(f.put(f.report()), status(403));
  await assert.rejects(f.post('register'), status(403));
});

test('verified retained legacy pending/approved clients migrate without changing hashes, quotas or identity', async () => {
  const f = fixture();
  await f.connect();
  await f.storage.mutate(state => Object.assign(state.devices[f.device.id], {
    state: 'pending', code: 'ABCDEF123456', expires: 1_800_000_000_000 + 900_000,
    uploads: { bucket: f.bucket(86400_000), used: 3 }, futureField: 'preserved',
  }));
  await assert.rejects(f.post('status', { ...f.identity(), proof: 'x'.repeat(43) }), status(403));
  assert.equal(await f.storage.mutate(state => state.devices[f.device.id].state), 'pending');
  assert.deepEqual((await f.post('status', f.identity())).body, { state: 'connected' });
  const stored = await f.storage.mutate(state => state.devices[f.device.id]);
  assert.equal(stored.tokenHash, hash(f.device.token));
  assert.equal(stored.proofHash, hash(f.device.proof));
  assert.equal(stored.uploads.used, 3);
  assert.equal(stored.futureField, 'preserved');
  assert.equal(stored.code, undefined);
  assert.equal(stored.expires, undefined);
  assert.equal((await f.put(f.report())).status, 201);
  assert.deepEqual((await f.post('register')).body, { state: 'connected' });
  await f.post('disconnect', f.identity());
  await assert.rejects(f.put(f.report()), status(403));
});

test('expired/pruned credentials cannot upload and retained revocations cannot re-enroll', async () => {
  const f = fixture();
  await f.connect();
  await f.storage.mutate(state => Object.assign(state.devices[f.device.id], { state: 'pending', expires: 0 }));
  assert.deepEqual((await f.post('status', f.identity())).body, { state: 'expired' });
  await assert.rejects(f.put(f.report()), status(403));
  const revoked = fixture();
  await revoked.connect();
  await revoked.post('disconnect', revoked.identity());
  revoked.advance(29 * 86400_000);
  await assert.rejects(revoked.post('register'), status(403));
  revoked.advance(2 * 86400_000);
  assert.equal((await revoked.post('status', revoked.identity())).body.state, 'expired');
  await assert.rejects(revoked.put(revoked.report()), status(403));
});

test('concurrent/repeated registration preserves identity, rejects conflicts and never bypasses the hourly budget', async () => {
  const f = fixture();
  assert.deepEqual((await Promise.all([f.connect(), f.connect()])).map(result => result.body), [{ state: 'connected' }, { state: 'connected' }]);
  assert.equal(await f.storage.mutate(state => Object.keys(state.devices).length), 1);
  await assert.rejects(f.post('register', { ...f.device, token: 'x'.repeat(43) }), status(409));
  await assert.rejects(f.post('register', { ...f.device, proof: 'x'.repeat(43) }), status(403));
  for (let i = 4; i < 20; i++) await f.connect();
  await assert.rejects(f.connect(), status(429));
  assert.equal(await f.storage.mutate(state => state.registrations.used), 20);
});

test('exact encrypted retries queue once and mismatched ciphertext or request names never pass as duplicates', async () => {
  const f = fixture();
  await f.connect();
  const report = f.report();
  assert.equal((await f.put(report)).status, 201);
  assert.equal((await f.put(report)).status, 200);
  assert.equal([...f.blobs.keys()].filter(key => key.startsWith('reports/')).length, 1);
  assert(!f.blobs.get(`reports/${report.path.slice(8)}`).text.includes('Private authored report'));
  await assert.rejects(f.put(f.report('Private authored report', report.requestId)), status(409));
  await assert.rejects(f.put(f.report('Different report', report.requestId)), status(409));
  const blob = f.blobs.get(`reports/${report.path.slice(8)}`);
  blob.metadata = {};
  await assert.rejects(f.put(report), status(409));
  assert.equal(blob.text, report.envelope);
});

test('uncertain storage completion retains immutable ciphertext claim and permits exact retry', async () => {
  const f = fixture();
  await f.connect();
  const report = f.report();
  const original = f.storage.upload;
  let once = true;
  f.storage.upload = async (...args) => {
    const result = await original(...args);
    if (once) { once = false; throw new Error('Connection interrupted after commit'); }
    return result;
  };
  await assert.rejects(f.put(report), /Connection interrupted/);
  assert.equal((await f.put(report)).status, 200);
});

test('malformed/oversized and unauthenticated reports are rejected without accepting plaintext', async () => {
  const f = fixture();
  await f.connect();
  const report = f.report();
  let read = false;
  const text = async () => { read = true; return report.envelope; };
  await assert.rejects(f.put(report, { token: undefined, text }), status(401));
  await assert.rejects(f.put(report, { contentLength: MAX_BYTES + 1, text }), status(413));
  assert.equal(read, false);
  for (const path of ['reports/../escape.json', 'reports/name.json', `${report.path}?sig=bad`]) {
    await assert.rejects(f.put({ ...report, path }), status(400));
  }
  for (const change of [{ recipient: '0'.repeat(64) }, { iv: 'bad' }, { tag: 'YQ==' }, { key: 'YQ==' }, { data: '' }, { plaintext: 'secret' }]) {
    const envelope = JSON.stringify({ ...JSON.parse(report.envelope), ...change });
    await assert.rejects(f.put({ ...report, envelope }), status(400));
  }
  assert.equal([...f.blobs.keys()].filter(key => key.startsWith('reports/')).length, 0);
});

test('per-device byte/upload quotas, registration quota and concurrent CAS apply across instances', async () => {
  const f = fixture();
  await f.connect();
  for (let i = 0; i < 5; i++) await assert.rejects(f.put(f.report(), { contentLength: MAX_BYTES, text: async () => '' }), status(400));
  await assert.rejects(f.put(f.report()), status(429));
  f.advance(86400_000);
  for (let i = 0; i < 20; i++) await f.put(f.report());
  await assert.rejects(f.put(f.report()), status(429));
  const other = fixture();
  await Promise.all(Array.from({ length: 10 }, () => other.storage.mutate(state => { state.counter = (state.counter ?? 0) + 1; })));
  assert.equal(await other.storage.mutate(state => state.counter), 10);
  for (let i = 0; i < 20; i++) {
    await other.post('register', { ...other.device, id: randomUUID() });
  }
  await assert.rejects(other.post('register'), status(429));
});

test('enforces the exact 29 MiB receiver ciphertext limit, not just the larger HTTP cap', async () => {
  const f = fixture();
  await f.connect();
  const report = f.report();
  const fields = JSON.parse(report.envelope);
  const envelope = JSON.stringify({ ...fields, data: Buffer.alloc(29 * 1024 * 1024).toString('base64') });
  assert.equal((await f.put({ ...report, envelope })).status, 201);
  const tooLarge = JSON.stringify({ ...fields, data: Buffer.alloc(29 * 1024 * 1024 + 1).toString('base64') });
  assert(Buffer.byteLength(tooLarge) < MAX_BYTES);
  await assert.rejects(f.put({ ...report, envelope: tooLarge }), status(413));
});

test('real HTTP adapter enforces exact 2 KiB registration/status and declared/streaming 40 MiB limits', async () => {
  const f = fixture();
  assert.equal((await f.http(httpRequest('devices/register', JSON.stringify(f.device), f.device,
    { url: 'http://feedback.example/api/devices/register' }), context)).status, 400);
  const registration = JSON.stringify(f.device).padEnd(2048, ' ');
  assert.equal((await f.http(httpRequest('devices/register', registration, f.device), context)).status, 200);
  assert.equal((await f.http(httpRequest('devices/register', registration + ' ', f.device), context)).status, 413);
  const identity = JSON.stringify(f.identity()).padEnd(2048, ' ');
  assert.equal((await f.http(httpRequest('devices/status', identity, f.device), context)).status, 200);
  assert.equal((await f.http(httpRequest('devices/status', identity + ' ', f.device), context)).status, 413);
  const report = f.report();
  const exact = report.envelope.padEnd(MAX_BYTES, ' ');
  assert.equal((await f.http(httpRequest(report.path, exact, f.device), context)).status, 201);
  let reads = 0, cancelled = false;
  const body = { getReader: () => {
    reads++;
    let step = 0;
    return { read: async () => ({ done: false, value: step++ === 0 ? Buffer.alloc(MAX_BYTES) : Buffer.from('x') }),
      cancel: async () => { cancelled = true; }, releaseLock() {} };
  } };
  const declaredTooLarge = httpRequest(report.path, '', f.device, {
    body, headers: new Headers({ 'content-length': String(MAX_BYTES + 1), 'x-feedback-device': f.device.id, authorization: `Bearer ${f.device.token}` }),
  });
  assert.equal((await f.http(declaredTooLarge, context)).status, 413);
  assert.equal(reads, 0);
  declaredTooLarge.headers.set('content-length', String(MAX_BYTES));
  assert.equal((await f.http(declaredTooLarge, context)).status, 413);
  assert.equal(reads, 1);
  assert.equal(cancelled, true);
  assert.equal((await f.http(httpRequest(report.path, '', f.device, { headers: declaredTooLarge.headers }), context)).status, 400);
  assert.equal(await f.storage.mutate(state => state.devices[f.device.id].uploads.used), 3);
});

test('global request/device capacity and device polling limits hold at exact edges across service instances', async () => {
  const f = fixture();
  await f.storage.mutate(state => { state.requests = { bucket: f.bucket(60_000), used: 599 }; });
  const second = createService(f.storage, configuration, () => 1_800_000_000_000);
  assert.equal((await second({ method: 'GET', path: 'configuration' })).status, 200);
  await assert.rejects(f.handle({ method: 'GET', path: 'configuration' }), status(429));
  f.advance(60_000);
  await f.connect();
  f.advance(60_000);
  for (let i = 0; i < 20; i++) assert.equal((await f.post('status', f.identity())).status, 200);
  await assert.rejects(f.post('status', f.identity()), status(429));
  await f.storage.mutate(state => {
    for (let i = 1; i < 199; i++) {
      const id = randomUUID();
      state.devices[id] = { ...state.devices[f.device.id], id };
    }
  });
  const last = { ...f.device, id: randomUUID() };
  assert.equal((await f.post('register', last)).status, 200);
  assert.equal(await f.storage.mutate(state => Object.keys(state.devices).length), 200);
  await assert.rejects(f.post('register', { ...last, id: randomUUID() }), status(429));
});

test('per-device 200 MiB and global 200 uploads/2 GiB daily limits admit the last exact attempt and reject the next', async () => {
  for (const [holder, key, limit] of [['device', 'bytes', 200 * 1024 * 1024], ['global', 'bytes', 2 * 1024 * 1024 * 1024], ['global', 'uploads', 200]]) {
    const f = fixture();
    await f.connect();
    const report = f.report();
    const amount = key === 'bytes' ? Buffer.byteLength(report.envelope) : 1;
    await f.storage.mutate(state => {
      const target = holder === 'device' ? state.devices[f.device.id] : state;
      target[key] = { bucket: f.bucket(86400_000), used: limit - amount };
    });
    assert.equal((await f.put(report)).status, 201);
    assert.equal(await f.storage.mutate(state => (holder === 'device' ? state.devices[f.device.id] : state)[key].used), limit);
    await assert.rejects(f.put(f.report()), status(429));
    f.advance(86400_000);
    assert.equal((await f.put(f.report())).status, 201);
  }
});
