import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { hostname } from 'node:os';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFeedbackResponse, validatePublicFeedbackConfiguration, type PublicFeedbackConfiguration } from '../../../shared/publicFeedback';
import type { DesktopCredentialVault } from './credentialVault';
import type { PublicFeedbackSettings } from '../shared/contracts';

export const FEEDBACK_SERVICE = 'https://wm-feedback-inbox-mk.azurewebsites.net/api';
interface Device {
  id: string;
  token: string;
  proof: string;
  name: string;
}
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export class PublicFeedbackConfigStore {
  private operation: Promise<unknown> = Promise.resolve();
  // Only this process's newly created identity can retry an unconfirmed enrollment.
  private registeringId: string | undefined;
  constructor(private readonly file: string, private readonly vault: Pick<DesktopCredentialVault, 'store' | 'decrypt'>,
    private readonly fetcher: typeof fetch = fetch) {}

  private async device(): Promise<Device | undefined> {
    let text: string;
    try { text = await readFile(this.file, 'utf8'); }
    catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
      throw new Error('Feedback device configuration could not be read.', { cause: error });
    }
    const stored: unknown = JSON.parse(text);
    if (isRecord(stored) && stored.version === undefined && typeof stored.encryptedApiKey === 'string') return undefined;
    if (!isRecord(stored) || stored.version !== 2 || typeof stored.encryptedApiKey !== 'string') {
      throw new Error('Feedback device configuration is malformed. Restore its protected configuration or contact the owner to revoke this device.');
    }
    const device: unknown = JSON.parse(this.vault.decrypt({ endpoint: '', model: '', encryptedApiKey: stored.encryptedApiKey }));
    if (!isRecord(device) || typeof device.id !== 'string' || !UUID.test(device.id)
      || typeof device.token !== 'string' || !SECRET.test(device.token) || typeof device.proof !== 'string' || !SECRET.test(device.proof)
      || typeof device.name !== 'string') throw new Error('Feedback device configuration is malformed. Restore its protected configuration or contact the owner to revoke this device.');
    return { id: device.id, token: device.token, proof: device.proof, name: device.name };
  }

  private async call(path: string, body?: unknown): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetcher(`${FEEDBACK_SERVICE}/${path}`, { method: body ? 'POST' : 'GET', redirect: 'error',
        signal: AbortSignal.timeout(30_000), headers: { 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}) });
    } catch (cause) { throw new Error('Feedback service is unreachable. Check your internet connection and retry.', { cause }); }
    if (!response.ok) throw new Error(`Feedback service request failed (HTTP ${response.status}). ${response.status === 429 ? 'Please wait before retrying.' : 'No connection or upload is confirmed.'}`);
    return readFeedbackResponse(response);
  }

  private settings(response: unknown): PublicFeedbackSettings {
    if (!isRecord(response)) throw new Error('Invalid Feedback device status.');
    const state = response.state;
    if (state !== 'pending' && state !== 'connected' && state !== 'revoked' && state !== 'expired') throw new Error('Invalid Feedback device status.');
    return { enabled: state === 'connected', state, destination: FEEDBACK_SERVICE };
  }

  private async deviceStatus(device: Device): Promise<PublicFeedbackSettings> {
    return this.settings(await this.call('devices/status', { id: device.id, proof: device.proof }));
  }

  async status(): Promise<PublicFeedbackSettings> {
    const device = await this.device();
    return device ? this.deviceStatus(device) : { enabled: false, state: 'disconnected', destination: FEEDBACK_SERVICE };
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.operation.then(operation);
    this.operation = next.then(() => undefined, () => undefined);
    return next;
  }

  private async newDevice(): Promise<Device> {
    const device = { id: randomUUID(), token: randomBytes(32).toString('base64url'), proof: randomBytes(32).toString('base64url'),
      name: hostname().slice(0, 80) };
    const stored = this.vault.store({ endpoint: '', model: '' }, JSON.stringify(device));
    if (!stored.encryptedApiKey) throw new Error('Feedback device credentials could not be protected; connection was not started.');
    await mkdir(dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify({ version: 2, encryptedApiKey: stored.encryptedApiKey }), { mode: 0o600, flag: 'wx' });
      await rename(temporary, this.file);
    } finally {
      await unlink(temporary).catch(error => {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      });
    }
    this.registeringId = device.id;
    return device;
  }

  private async register(device: Device): Promise<PublicFeedbackSettings> {
    const settings = this.settings(await this.call('devices/register', device));
    if (!settings.enabled) {
      throw new Error(settings.state === 'pending'
        ? 'Feedback service needs an update for automatic connections. Retry after the service is updated; no upload was attempted.'
        : 'Feedback credentials are expired or revoked. Create a new connection in Settings > Feedback; no upload was attempted.');
    }
    this.registeringId = undefined;
    return settings;
  }

  connect(): Promise<PublicFeedbackSettings> {
    return this.serialize(async () => {
      const device = await this.device();
      if (device) {
        if (this.registeringId === device.id) return this.register(device);
        const settings = await this.deviceStatus(device);
        if (settings.enabled) return settings;
        if (settings.state === 'pending') return this.register(device);
      }
      return this.register(await this.newDevice());
    });
  }

  read(): Promise<PublicFeedbackConfiguration> {
    return this.readConfiguration(false);
  }

  readForNewReport(): Promise<PublicFeedbackConfiguration> {
    return this.readConfiguration(true);
  }

  private readConfiguration(recoverExpired: boolean): Promise<PublicFeedbackConfiguration> {
    return this.serialize(async () => {
      let device = await this.device() ?? await this.newDevice();
      if (this.registeringId === device.id) await this.register(device);
      else {
        const settings = await this.deviceStatus(device);
        if (settings.state === 'pending') await this.register(device);
        else if (settings.state === 'expired' && recoverExpired) {
          device = await this.newDevice();
          await this.register(device);
        }
        else if (!settings.enabled) throw new Error(
          `Feedback credentials are ${settings.state}. Create a new connection in Settings > Feedback; saved credentials were not replaced and no upload was attempted.`);
      }
      const configuration = validatePublicFeedbackConfiguration(await this.call('configuration'));
      if (configuration.uploadUrl !== `${FEEDBACK_SERVICE}/reports`) throw new Error('Feedback configuration points outside the configured service.');
      return { ...configuration, deviceId: device.id, deviceToken: device.token };
    });
  }

  clear(): Promise<PublicFeedbackSettings> {
    return this.serialize(async () => {
      const device = await this.device();
      if (device) await this.call('devices/disconnect', { id: device.id, proof: device.proof });
      try { await unlink(this.file); }
      catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error; }
      this.registeringId = undefined;
      return { enabled: false, state: 'disconnected', destination: FEEDBACK_SERVICE };
    });
  }
}
