import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, protocol, safeStorage, screen, shell } from 'electron';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ControlPlaneClient } from '../../../shared/controlPlaneClient';
import { EmbeddingServiceManager } from './embeddingServiceManager';
import { appendEmbeddingServiceLog } from './embeddingServiceLog';
import { startEmbeddingHostService } from './embeddingHostService';
import { LocalEmbeddings } from './localEmbeddings';
import { launchDesktopApplication, registerHeadlessDesktopActivation } from './headlessDesktopActivation';
import { listAgentMessages, recordAgentMessageDecision, snoozeAgentMessage, updateAgentMessageStatus } from './agentMessageLifecycle';
import { renderDocumentByKind } from './documentRenderers';
import type {
  ChatContext,
  ChatPromptImage,
  ChatResult,
  DesktopEnvironmentState,
  PreparedResourceDrag,
  DesktopResourceKind,
  EditableModelProfile,
  SaveConfigInput,
  TopicAutocompleteInput,
  TopicAutocompleteResult,
} from '../shared/contracts';
import type { CommandJournalHistoryInput } from '../../../shared/controlPlaneClient';
import type { ContainerClaim, ToolCallOutcome } from '../../../shared/controlPlaneClient';
import type { DocumentVM, TopicPatch } from '../renderer/documents/types';
import {
  modelAuthHeaders,
  modelEndpoint,
  modelProfiles,
  publicConfig,
  readStoredConfig,
  resolveModelProfile,
  writeStoredConfig,
  type StoredConfig,
  type StoredModelProfile,
} from './config';
import { checkConfiguredModel } from './modelHealth';
import { LocalCopilotProvider } from './copilotProvider';
import { FeedbackSender } from './topicSharing';
import { PublicFeedbackConfigStore } from './publicFeedbackConfig';
import { createChatBugReport } from './chatBugReport';
import { SessionBugReports, sessionBugReportInputSchema } from './sessionBugReport';
import { createSearchBugReport } from './searchBugReport';
import { createFeatureBugReport } from './featureBugReport';
import { BackendBugReports } from './backendBugReport';
import { InstanceMonitor, deliverIncident, formatIncidentToolQueue, probeInstanceHealth, type MonitorProbe } from './instanceMonitor';
import { recoverHeap } from './heapRecovery';
import { z } from 'zod';
import { toolQueueSettingsUpdateSchema } from '../../../control-plane/src/diagnosticContract';
import { parseTopicAutocomplete, topicAutocompletePrompt } from './topicAutocomplete';
import { addSearchTopicToWorkstream, openSearchWorkstreams, readOnlySearchTools, requireSemanticSearchReady, searchWithMatches, searchInstructions, searchOptionsSchema, SEARCH_TIMEOUT_MS } from './documentSearch';
declare const __WM_BUILD_TIMESTAMP__: string;
declare const __WM_BUILD_VERSION__: string;
export let desktopStartup: Promise<void> = Promise.resolve();
import {
  DESKTOP_MODEL_REQUEST_TIMEOUT_MS,
  DesktopChatAgent,
  chatToolsWithFeatures,
  sanitizeForJournal,
  type DesktopAgentResult,
  type ModelHttpRequest,
} from './desktopChatAgent';
import {
  DesktopEnvironmentManager,
  parseLoopbackMcpUrl,
  readPersistedEnvironment,
  writePersistedEnvironment,
  probeInstanceIdentity,
} from './environments';
import { createModelConversation, modelTurnRequest, parseModelTurn } from './modelTools';
import { AppMcpService, parseAppResourceContract } from './appMcpService';
import {
  appMentionSystemInstructions,
  appToolRequiresConfirmation,
  resolveMentionedAppTools,
} from './appToolRouting';
import {
  containerAppDefinitions,
  containerAppRegistration,
  isRegisteredContainerAppUiUrl,
} from './containerAppRegistry';
import { DockerContainerService } from './dockerContainerService';
import type { ContainerRecoveryPreview } from './containerRecovery';
import { createGracefulShutdown } from './gracefulShutdown';
import { recoverChatRun } from './chatRecovery';
import {
  readWindowBounds,
  resolveWindowBounds,
  trackWindowState,
} from './windowState';
import {
  chooseWorkstream,
  loadActivePanelData,
  persistWorkstreamReorder,
  loadTopicViewModel,
  loadWorkstreamViewModel,
  localWorkstreamQuery,
  resolveDesktopAction,
  toResourceDocumentViewModel,
} from './resolver';
import {
  parseDesktopDeepLink,
  parseDesktopResourceLink,
  WORKING_MEMORY_PROTOCOL,
  type DesktopDeepLinkTarget,
} from '../shared/deepLink';
import { DesktopLinkBridge } from './linkBridge';
import { spellingMenuItems, watchSpellingDictionaryFailures } from './editorContextMenu';
import { resourceDragFilename } from './resourceDragContext';
import { DesktopCredentialVault } from './credentialVault';
import { InstancePasswordVault, NativeInstanceCredentialVault } from './instancePasswordVault';
import { ObservabilityContainer, isObservabilityClaim, observabilityAppId } from './observabilityContainer';
import { ObservabilitySurface, openObservabilityWindow } from './observabilityWindow';
import { InstanceMcpConnector } from './instanceMcpConnector';
import { HostTaskCredentialVault } from './hostTaskBroker';
import { assertHostTaskSender, registerHostTaskIpc } from './hostTaskIpc';
import { registerHostScriptIpc } from './hostScriptIpc';
import { registerFlowPlatform } from './flowPlatform';
import { FlowConnections } from './flowConnections';
import { createHostScriptChatTools } from './hostScriptChatTools';
import { DesktopInstanceIdentity } from './instanceIdentity';
import { registerInstanceIdentityIpc } from './instanceIdentityIpc';
import { serveInstanceAttachment } from './instanceAttachments';
import { DesktopImageViewer } from './imageViewer';
import { hostTaskOrigin } from './hostTaskBroker';
import { loadHostTaskAdminCredential } from '../../../control-plane/src/hostTasks';
import { LEGACY_USER_DATA_NAME, migrateLegacyUserData } from './userDataMigration';
import { DesktopUpdater } from './desktopUpdater';
import {
  defaultDesktopChannel,
  fetchUpdateManifest,
  isUpdateChannel,
  readUpdateSettings,
  writeUpdateSettings,
  type BackendUpdateTarget,
  type UpdateSettings,
} from './updateChannels';
import { loadPromptImages } from './promptImages';
import { decodeQrPayloads } from './qrDecoder';
import {
  DataTierManager,
  readManagedInstances,
  dataTierHostDirectory,
  type DataTierInstancesSnapshot,
} from './dataTier';
import { readContainerProvider, writeContainerProvider } from './containerProviderSettings';
import { assertContainerProviderForClaims } from './containerOwnership';
import { parseContainerProvider } from './containerProvider';

const bundleDirectory = dirname(fileURLToPath(import.meta.url));
const STABLE_DESKTOP_EXECUTABLE = '/Applications/Working Memory.app/Contents/MacOS/Electron';
const WINDOW_DEFAULTS = { defaultWidth: 1280, defaultHeight: 820, minWidth: 900, minHeight: 600 };
let configFile = '';
let credentialVault: DesktopCredentialVault | null = null;
let feedbackSender: FeedbackSender | undefined;
let publicFeedbackConfig: PublicFeedbackConfigStore | undefined;
const backendBugReports = new BackendBugReports();
const sessionBugReports = new SessionBugReports();
let sessionBugCaptureGeneration = 0;
let instanceMonitor: InstanceMonitor | undefined;
let credentialMigrationError = '';
let environmentFile = '';
let windowStateFile = '';
let mainWindow: BrowserWindow | null = null;
let mainWindowCreation: Promise<BrowserWindow> | null = null;
let saveWindowStateImmediately: (() => void) | undefined;
let pendingDeepLink: DesktopDeepLinkTarget | null = null;
let desktopLinkBridge: DesktopLinkBridge | null = null;
let containerProvider: 'docker' | 'podman' = 'docker';
let containerProviderChanging = false;
let dockerContainers = new DockerContainerService();
const appMcp = new AppMcpService();
const copilotProvider = new LocalCopilotProvider();
const containerOperations = new Set<AbortController>();
let containerEnvironmentGeneration = 0;
const searches = new Map<string, { owner: number; controller: AbortController }>();
let registeredContainerApps: ContainerClaim[] = [];
let dataTier: DataTierManager | null = null;
let dataTierLaunch: Promise<void> = Promise.resolve();
let documentChangeController: AbortController | undefined;
let instanceVault: HostTaskCredentialVault | null = null;
let instanceIdentity: DesktopInstanceIdentity | null = null;
let hostScripts: ReturnType<typeof registerHostScriptIpc> | undefined;
let flowPlatform: ReturnType<typeof registerFlowPlatform> | undefined;
let observabilityContainer: ObservabilityContainer | undefined;
let featureFailure: {
  mcpUrl: string; capturedAt: string; durationMs: number; error: string;
  requested: import('../../../control-plane/src/instanceFeatures').InstanceFeatureUpdate;
  diagnostics: ReturnType<DockerContainerService['diagnostics']>;
} | undefined;
const observabilitySurface = new ObservabilitySurface();
const surfaceBoundsSchema = z.object({
  x: z.number().finite(), y: z.number().finite(),
  width: z.number().finite().nonnegative(), height: z.number().finite().nonnegative(),
}).strict();

protocol.registerSchemesAsPrivileged([{
  scheme: 'working-memory-attachment',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
}]);

function instanceUnauthorized(mcpUrl: string, rejectedToken?: string | null): void {
  const origin = hostTaskOrigin(mcpUrl);
  if (rejectedToken !== undefined && instanceVault?.session(origin) !== rejectedToken) return;
  const expired = instanceVault?.sessionExpired(origin) ?? false;
  if (!expired) instanceVault?.clearSession(origin);
  if (environmentManager.currentEnvironment?.mcpUrl === mcpUrl) {
    documentChangeController?.abort();
    hostScripts?.stop();
  }
  mainWindow?.webContents.send('instance:authentication-changed', {
    mcpUrl, authenticated: false, ...(expired ? { reason: 'expired' } : {}),
  });
}

function startDocumentChanges(): void {
  documentChangeController?.abort();
  const controller = new AbortController();
  documentChangeController = controller;
  const client = controlPlane();
  const mcpUrl = environmentManager.currentEnvironment!.mcpUrl;
  void (async () => {
    let retryMs = 1_000;
    while (!controller.signal.aborted && environmentManager.currentEnvironment?.mcpUrl === mcpUrl) {
      try {
        await client.watchDocumentChanges((change) => {
          retryMs = 1_000;
          mainWindow?.webContents.send('documents:changed', { mcpUrl, change });
        }, controller.signal);
      } catch (error) {
        if (controller.signal.aborted) return;
        console.error('[desktop] Live document updates disconnected:', error);
        mainWindow?.webContents.send('documents:changed', {
          mcpUrl, error: error instanceof Error ? error.message : String(error),
        });
      }
      if (controller.signal.aborted) return;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          controller.signal.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, retryMs);
        controller.signal.addEventListener('abort', done, { once: true });
        if (controller.signal.aborted) done();
      });
      retryMs = Math.min(retryMs * 2, 30_000);
    }
  })().catch((error) => console.error('[desktop] Live document watcher failed:', error));
}

const environmentManager = new DesktopEnvironmentManager<ControlPlaneClient>({
  createClient: (mcpUrl) => new ControlPlaneClient({
    resolveUrl: () => mcpUrl,
    getToken: url => instanceVault?.session(hostTaskOrigin(url)) ?? null,
    onUnauthorized: instanceUnauthorized,
    onError: error => console.error('[desktop] Control-plane connection failed:', sanitizeForJournal(error instanceof Error ? error.message : String(error))),
  }),
  probe: probeInstanceIdentity,
  readPersistedSelection: () => readPersistedEnvironment(environmentFile),
  writePersistedSelection: (mcpUrl) => writePersistedEnvironment(environmentFile, mcpUrl),
  managedInstances: () => (app.isReady() ? readManagedInstances(dataTierStateDirectory()) : []),
});

function dataTierStateDirectory(): string {
  return join(app.getPath('userData'), 'data-tier');
}

function controlPlane(): ControlPlaneClient {
  return environmentManager.currentClient;
}
let localEmbeddings: LocalEmbeddings | null = null;

/** Installed builds bundle the control-plane image context; source-tree runs do not. */
let updateSettingsFile = '';
let updateSettings: UpdateSettings = { desktopChannel: 'off', backendChannel: 'off' };
let desktopUpdater: DesktopUpdater | null = null;

/** Builds installed by `npm run build` mark themselves so they never self-update by default. */
function isLocalBuild(): boolean {
  try {
    return JSON.parse(readFileSync(join(app.getAppPath(), 'package.json'), 'utf8')).workingMemoryBuild === 'local';
  } catch {
    return false;
  }
}

function desktopVersion(): string {
  return app.isPackaged ? app.getVersion() : __WM_BUILD_VERSION__;
}

async function saveUpdateSettings(patch: Partial<UpdateSettings>): Promise<void> {
  updateSettings = { ...updateSettings, ...patch };
  await writeUpdateSettings(updateSettingsFile, updateSettings);
}

function broadcastDesktopUpdate(): void {
  if (!desktopUpdater) return;
  const state = desktopUpdater.state;
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send('updates:state', state);
  }
}

async function initializeUpdates(): Promise<void> {
  updateSettingsFile = join(app.getPath('userData'), 'updates.json');
  const defaultChannel = defaultDesktopChannel(desktopVersion(), isLocalBuild() || !app.isPackaged);
  updateSettings = await readUpdateSettings(updateSettingsFile, {
    desktopChannel: defaultChannel,
    backendChannel: defaultChannel,
  });
  desktopUpdater = new DesktopUpdater({
    currentVersion: desktopVersion(),
    channel: updateSettings.desktopChannel,
    saveChannel: (desktopChannel) => saveUpdateSettings({ desktopChannel }),
    downloadDirectory: join(app.getPath('userData'), 'updates'),
    executablePath: process.execPath,
    quit: () => app.quit(),
    onState: () => broadcastDesktopUpdate(),
  });
  desktopUpdater.startSchedule();
}

const BACKEND_TARGET_CACHE_MS = 5 * 60_000;
let backendTargetCache: { channel: string; at: number; result: { target: BackendUpdateTarget | null; error: string | null } } | null = null;

/** The backend version managed instances should run for the selected backend channel. */
async function backendTarget(): Promise<{ target: BackendUpdateTarget | null; error: string | null }> {
  const manager = requireDataTier();
  const channel = updateSettings.backendChannel;
  if (channel === 'off') return { target: manager.bundledTarget, error: null };
  if (backendTargetCache?.channel === channel && Date.now() - backendTargetCache.at < BACKEND_TARGET_CACHE_MS) {
    return backendTargetCache.result;
  }
  let result: { target: BackendUpdateTarget | null; error: string | null };
  try {
    const manifest = await fetchUpdateManifest(channel, { timeoutMs: 8_000 });
    result = manifest?.backend
      ? { target: manifest.backend, error: null }
      : { target: null, error: `No ${channel} backend release has been published yet.` };
  } catch (error) {
    // Failures are not cached so the next refresh retries.
    return { target: null, error: error instanceof Error ? error.message : String(error) };
  }
  backendTargetCache = { channel, at: Date.now(), result };
  return result;
}

function requireDesktopUpdater(): DesktopUpdater {
  if (!desktopUpdater) throw new Error('Updates are not ready yet.');
  return desktopUpdater;
}

function createContainerService(): DockerContainerService {
  return new DockerContainerService({
    provider: containerProvider,
    stateDirectory: join(app.getPath('userData'), 'container-app-ownership'),
    privateEnvironment: async id => {
      const mcpUrl = environmentManager.currentEnvironment?.mcpUrl;
      if (!mcpUrl || !observabilityContainer) throw new Error('Select an instance before starting a Container App.');
      const claim = await liveClaim(id);
      return observabilityContainer.privateEnvironment(mcpUrl, claim);
    },
    confirmStorageCreation: async (claim, provider) => {
      const { response } = await dialog.showMessageBox({
        type: 'warning',
        title: 'Initialize new Container App storage?',
        message: `Create empty data volumes for "${claim.title}" on ${provider === 'docker' ? 'Docker' : 'Podman'}?`,
        detail: 'No managed container or verified storage ownership was found. Continue only if this app has never stored data. If it has existing data on another engine or connection, cancel and restore that original provider instead. This does not migrate data.',
        buttons: ['Cancel', 'Initialize new storage'],
        defaultId: 0,
        cancelId: 0,
      });
      return response === 1;
    },
  });
}

async function confirmContainerRecovery(preview: ContainerRecoveryPreview): Promise<boolean> {
  const { response } = await dialog.showMessageBox({
    type: 'warning',
    title: preview.title,
    message: preview.title,
    detail: preview.detail,
    buttons: ['Cancel', 'Recover'],
    defaultId: 0,
    cancelId: 0,
  });
  return response === 1;
}

async function changeContainerProvider(value: unknown): Promise<void> {
  const requested = parseContainerProvider(value);
  if (requested === containerProvider) return;
  if (containerProviderChanging || containerOperations.size) throw new Error('Wait for container operations to finish before changing provider.');
  containerProviderChanging = true;
  try {
    await dataTier?.whenIdle();
    if (environmentManager.currentEnvironment) {
      const claims = await controlPlane().containerClaimRead();
      assertContainerProviderForClaims(join(app.getPath('userData'), 'container-app-ownership'), requested, claims);
    }
    await appMcp.disconnectAll();
    const selected = await writeContainerProvider(join(app.getPath('userData'), 'container-provider.json'), value);
    containerProvider = selected;
    containerEnvironmentGeneration += 1;
    for (const search of searches.values()) search.controller.abort(new Error('The container provider changed. Search again.'));
    dockerContainers = createContainerService();
    dataTier = createDataTierManager();
  } finally {
    containerProviderChanging = false;
  }
}

function createDataTierManager(): DataTierManager | null {
  const buildContext = join(process.resourcesPath, 'data-tier');
  if (!existsSync(join(buildContext, 'image.tar'))) return null;
  return new DataTierManager({
    buildContext,
    stateDirectory: dataTierStateDirectory(),
    version: desktopVersion(),
    provider: containerProvider,
  });
}

async function discoverEnvironments(): Promise<DesktopEnvironmentState['environments']> {
  return environmentManager.discover();
}

/** Connects to a running Working Memory, or starts/creates a managed instance when none is reachable. */
async function startDataTierOnLaunch(): Promise<void> {
  if (!dataTier || process.env.WM_DATA_TIER_AUTOSTART === '0') return;
  const persisted = parseLoopbackMcpUrl(await readPersistedEnvironment(environmentFile) ?? '');
  const persistedPort = persisted ? Number(persisted.port) : undefined;
  const current = environmentManager.currentEnvironment;
  // A reachable environment is enough unless the last-used one is a stopped managed instance.
  if (current && (current.port === persistedPort || !dataTier.instances.some((instance) => instance.port === persistedPort))) return;
  try {
    const mcpUrl = await dataTier.ensureAvailable(persistedPort);
    await environmentManager.initialize();
    await environmentManager.switchTo(mcpUrl, () => chatAgent.reset());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[desktop] Unable to start the data tier:', error);
    const buttons = ['Retry', 'Choose container provider', 'Continue'];
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      title: 'Working Memory data tier unavailable',
      message: 'Working Memory could not start its local data tier.',
      detail: message,
      buttons,
      defaultId: 0,
      cancelId: 2,
    });
    if (response === 1) {
      const selected = await dialog.showMessageBox({
        type: 'question', title: 'Container provider',
        message: 'Select the installed container provider.',
        detail: 'Start it and install its Compose support before retrying. Changing providers does not migrate existing data.',
        buttons: ['Docker', 'Podman', 'Cancel'], cancelId: 2,
        defaultId: containerProvider === 'docker' ? 0 : 1,
      });
      if (selected.response === 2) return;
      try {
        await changeContainerProvider(selected.response === 0 ? 'docker' : 'podman');
      } catch (error) {
        console.error('[desktop] Container provider change refused:', error);
        await dialog.showMessageBox({
          type: 'warning', title: 'Container provider unchanged',
          message: error instanceof Error ? error.message : String(error), buttons: ['OK'],
        });
      }
    } else if (response !== 0) return;
    await startDataTierOnLaunch();
  }
}

async function dataTierSnapshot(): Promise<DataTierInstancesSnapshot | null> {
  if (!dataTier) return null;
  const { target, error: backendTargetError } = await backendTarget();
  const [snapshot, environments] = await Promise.all([
    // Without a resolved channel target, report versions but flag no updates.
    dataTier.list(target ?? { version: '', image: '' }),
    discoverEnvironments().catch(() => environmentManager.availableEnvironments),
  ]);
  if (!target) for (const instance of snapshot.instances) instance.updateAvailable = false;
  const managed = new Set(snapshot.instances.map((instance) => instance.port));
  return {
    ...snapshot,
    backendChannel: updateSettings.backendChannel,
    backendTarget: target,
    backendTargetError,
    selfHosted: environments
      .filter((environment) => !managed.has(environment.port))
      .map(({ port, displayName, mcpUrl }) => ({ port, name: displayName, mcpUrl })),
  };
}

function requireDataTier(): DataTierManager {
  if (containerProviderChanging) throw new Error('Wait for the container provider change to finish.');
  if (!dataTier) throw new Error('Instance management is available in installed builds that include the Working Memory data tier.');
  return dataTier;
}

function environmentState(environments = [] as DesktopEnvironmentState['environments']): DesktopEnvironmentState {
  return { environments, selected: environmentManager.currentEnvironment };
}

async function availableChatTools(client: ControlPlaneClient) {
  const environment = environmentManager.currentEnvironment;
  const generation = containerEnvironmentGeneration;
  const tools = await chatToolsWithFeatures(client, async signal => {
    if (!environment || !instanceIdentity) throw new Error('Instance feature settings are unavailable.');
    return instanceIdentity.features(environment.mcpUrl, signal);
  }, error => console.warn('[chat] Search availability could not be read; omitting Search tools:', error));
  if (generation !== containerEnvironmentGeneration) throw new Error('The selected environment changed.');
  return tools;
}

const chatAgent = new DesktopChatAgent({
  listTools: () => availableChatTools(controlPlane()),
  callTool: (name, args) => controlPlane().callTool(name, args),
  callModel: requestModel,
  journal: {
    read: id => controlPlane().commandJournalRead({ id }),
    create: (input) => controlPlane().commandJournalCreate(input),
    append: (input) => controlPlane().commandJournalAppend(input),
    finalize: (input) => controlPlane().commandJournalFinalize(input),
  },
  resolveDependencies: () => {
    const client = controlPlane();
    return {
      listTools: () => availableChatTools(client),
      callTool: (name, args) => client.callTool(name, args),
      journal: {
        read: id => client.commandJournalRead({ id }),
        create: (input) => client.commandJournalCreate(input),
        append: (input) => client.commandJournalAppend(input),
        finalize: (input) => client.commandJournalFinalize(input),
      },
    };
  },
});

const imageViewer = new DesktopImageViewer(
  app.getPath('temp'),
  request => request.url.startsWith('working-memory-attachment:')
    ? serveInstanceAttachment(request, environmentManager.currentEnvironment, controlPlane())
    : fetch(request, { credentials: 'omit' }),
  path => shell.openPath(path),
);

const gracefulShutdown = createGracefulShutdown({
  resetAgent: async () => {
    documentChangeController?.abort();
    for (const search of searches.values()) search.controller.abort(new Error('Working Memory is shutting down.'));
    await chatAgent.reset();
    await copilotProvider.stop();
    await appMcp.disconnectAll();
    await desktopLinkBridge?.close();
    await imageViewer.dispose();
  },
  disposeEnvironment: () => environmentManager.dispose(),
  quit: () => app.quit(),
  onError: (error) => console.error('[desktop] graceful shutdown failed:', error),
});

function decryptApiKey(config: StoredConfig): string {
  if (credentialMigrationError) throw new Error(credentialMigrationError);
  if (!credentialVault) throw new Error('Credential storage has not been initialized');
  return credentialVault.decrypt(config);
}

async function saveConfig(input: SaveConfigInput): Promise<StoredConfig> {
  if (!credentialVault) throw new Error('Credential storage has not been initialized');
  if (!input.profiles.length) throw new Error('Add at least one model profile.');
  const current = await readStoredConfig(configFile);
  const currentProfiles = new Map(modelProfiles(current).map((profile) => [profile.id, profile]));
  const ids = new Set<string>();
  const profiles: StoredModelProfile[] = input.profiles.map((profile) => {
    const id = profile.id.trim();
    const name = profile.name.trim();
    if (!id || !name || !profile.model.trim()) {
      throw new Error('Every model profile needs a name and model.');
    }

    if (ids.has(id)) throw new Error(`Duplicate model profile id: ${id}`);
    ids.add(id);
    const previous = currentProfiles.get(id);
    if (profile.provider && !['openai-compatible', 'copilot'].includes(profile.provider)) {
      throw new Error('Unsupported model provider.');
    }
    const provider = profile.provider ?? 'openai-compatible';
    const base: StoredConfig = {
      provider,
      endpoint: profile.endpoint,
      model: profile.model,
      ...(provider !== 'copilot' && previous?.encryptedApiKey ? { encryptedApiKey: previous.encryptedApiKey } : {}),
    };
    const stored = provider === 'copilot' ? base : credentialVault!.store(base, profile.apiKey);
    return {
      id,
      name,
      provider,
      endpoint: stored.endpoint,
      model: stored.model,
      ...(stored.encryptedApiKey ? { encryptedApiKey: stored.encryptedApiKey } : {}),
    };
  });
  const primary = profiles[0];
  const next: StoredConfig = {
    provider: primary.provider,
    endpoint: primary.endpoint,
    model: primary.model,
    ...(primary.encryptedApiKey ? { encryptedApiKey: primary.encryptedApiKey } : {}),
    humanName: input.humanName.trim() || 'Flesh Bag',
    profiles,
    routing: input.routing,
  };
  await writeStoredConfig(configFile, next);
  if (input.profiles.some((profile) => profile.apiKey?.trim())) credentialMigrationError = '';
  return next;
}

async function configForProfileTest(input: EditableModelProfile): Promise<StoredConfig> {
  if (!credentialVault) throw new Error('Credential storage has not been initialized');
  const current = await readStoredConfig(configFile);
  const previous = modelProfiles(current).find((profile) => profile.id === input.id);
  if (input.provider && !['openai-compatible', 'copilot'].includes(input.provider)) {
    throw new Error('Unsupported model provider.');
  }
  const provider = input.provider ?? 'openai-compatible';
  const base: StoredConfig = {
    provider,
    endpoint: input.endpoint,
    model: input.model,
    ...(provider !== 'copilot' && previous?.encryptedApiKey ? { encryptedApiKey: previous.encryptedApiKey } : {}),
  };
  return provider === 'copilot' ? base : credentialVault.store(base, input.apiKey);
}

async function openWorkstream(query: string): Promise<ChatResult> {
  const workstreams = await controlPlane().wsRead({ limit: 200 });
  const workstream = chooseWorkstream(query, workstreams);
  if (!workstream) {
    return { message: `I couldn't find a workstream matching “${query}”.`, status: 'failed' };
  }
  return {
    message: `Opened ${workstream.title}.`,
    status: 'succeeded',
    workstream: (await loadWorkstreamViewModel(controlPlane(), workstream.id)) ?? undefined,
  };
}

async function loadResource(
  kind: DesktopResourceKind,
  identifier: string,
): Promise<DocumentVM> {
  if (!identifier.trim()) throw new Error('A document identifier is required.');
  if (kind === 'workstream') {
    const document = await loadWorkstreamViewModel(controlPlane(), identifier);
    if (document) return document;
  } else if (kind === 'topic') {
    const document = await loadTopicViewModel(controlPlane(), identifier);
    if (document) return document;
  } else {
    const controlPlaneKind = kind === 'alert' || kind === 'agent-message' ? 'AgentMessage' : kind === 'topic-type' ? 'TopicType' : undefined;
    let result = await controlPlane().getDocument({ id: identifier, ...(controlPlaneKind ? { kind: controlPlaneKind } : {}) });
    if (result.available && !result.document && controlPlaneKind) {
      result = await controlPlane().getDocument({ id: identifier, kind: controlPlaneKind });
    }
    if (!result.available) throw new Error(result.error ?? 'Control plane is unavailable.');
    if (result.document) return toResourceDocumentViewModel(result.document);
  }
  throw new Error(`Working Memory ${kind} "${identifier}" was not found.`);
}

const RESOURCE_URI_RE =
  /^working-memory:\/(?:\/)?(workstream|topic|document|alert|agent-message|topic-type)\/([^/]+)\.working-memory$/;

function createDragIcon(): Electron.NativeImage {
  const size = 16;
  const bitmap = Buffer.alloc(size * size * 4);
  for (const y of [4, 7, 10]) {
    for (let x = 3; x <= 12; x += 1) {
      const offset = (y * size + x) * 4;
      bitmap[offset] = 157;
      bitmap[offset + 1] = 75;
      bitmap[offset + 2] = 242;
      bitmap[offset + 3] = 255;
    }
  }
  return nativeImage.createFromBitmap(bitmap, {
    width: size,
    height: size,
    scaleFactor: 1,
  });
}

function dragContextDirectory(): string {
  return join(app.getPath('temp'), 'working-memory-chat-context');
}

function isDragContextFile(filePath: string): boolean {
  const root = resolve(dragContextDirectory());
  const candidate = resolve(filePath);
  const rel = relative(root, candidate);
  return rel !== '' && !rel.startsWith('..') && !rel.includes('/../');
}

async function prepareResourceDrag(
  openUri: string,
  label: string,
): Promise<PreparedResourceDrag> {
  const match = RESOURCE_URI_RE.exec(openUri);
  if (!match) throw new Error(`Unsupported Working Memory resource URI: ${openUri}`);
  const kind = match[1] as DesktopResourceKind;
  const identifier = decodeURIComponent(match[2]);
  const controlPlaneKind =
    kind === 'workstream'
      ? 'Workstream'
      : kind === 'topic'
        ? 'Topic'
        : kind === 'topic-type'
          ? 'TopicType'
          : kind === 'alert' || kind === 'agent-message'
            ? 'AgentMessage'
            : undefined;
  let result = await controlPlane().getDocument(
    kind === 'document' || kind === 'alert' || kind === 'agent-message'
      ? { id: identifier, ...(controlPlaneKind ? { kind: controlPlaneKind } : {}) }
      : { id: identifier, ...(controlPlaneKind ? { kind: controlPlaneKind } : {}) },
  );
  if (result.available && !result.document && (kind === 'alert' || kind === 'agent-message')) {
    result = await controlPlane().getDocument({ id: identifier, kind: 'AgentMessage' });
  }
  if (!result.available) {
    throw new Error(result.error ?? 'Working Memory control plane is unavailable.');
  }
  if (!result.document) {
    throw new Error(`Working Memory ${kind} "${identifier}" was not found.`);
  }
  const filename = resourceDragFilename(kind, identifier, label);
  const directory = dragContextDirectory();
  const file = join(directory, filename);
  await mkdir(directory, { recursive: true });
  await writeFile(file, renderDocumentByKind(result.document), {
    encoding: 'utf8',
    mode: 0o600,
  });
  const status = result.document.spec.status;
  const workstreamSection = result.document.kind === 'Workstream'
    && (status === 'queue' || status === 'progress' || status === 'backlog') ? status : undefined;
  return { filename, filePath: file, fileUrl: pathToFileURL(file).toString(),
    ...(workstreamSection ? { workstreamSection } : {}) };
}

async function invokeAction(workstream: string, command: string, args: unknown[]): Promise<DocumentVM> {
  const action = resolveDesktopAction(command, args, workstream);
  if (action.kind === 'workstream') {
    await controlPlane().wsUpdate({ id: action.id, status: action.section });
  } else if (action.kind === 'topic') {
    if (action.operation === 'attach') await controlPlane().topicAttachWorkstream(action);
    else if (action.operation === 'detach') await controlPlane().topicDetachWorkstream(action);
    else if (action.operation === 'transfer') await controlPlane().topicTransfer(action);
  }
  return loadResource('workstream', workstream);
}

async function requestModel(request: ModelHttpRequest, signal?: AbortSignal): Promise<unknown> {
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.throwIfAborted();
  signal?.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(() => controller.abort(), request.timeoutMs);
  try {
    const response = await fetch(request.url, {
      method: 'POST',
      headers: request.headers,
      body: JSON.stringify(request.body),
      signal: controller.signal,
    });
    if (!response.ok) {
      let detail = '';
      try {
        const body = (await response.json()) as { error?: { message?: unknown }; message?: unknown };
        const candidate = body.error?.message ?? body.message;
        if (typeof candidate === 'string') detail = candidate.slice(0, 300);
      } catch {
        if (controller.signal.aborted) throw controller.signal.reason;
      }
      throw new Error(`Model endpoint returned HTTP ${response.status}${detail ? `: ${detail}` : ''}. Check the endpoint, model, and API key.`);
    }
    return await response.json();
  } catch (error) {
    signal?.throwIfAborted();
    if (controller.signal.aborted) {
      throw new Error(`Model request timed out after ${Math.round(request.timeoutMs / 1000)} seconds. Check the endpoint, network, and model availability.`);
    }
    if (error instanceof Error && error.message.startsWith('Model endpoint returned HTTP')) throw error;
    throw new Error(`Could not read the model response. Check the URL and network connection: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
  }
}

function configuredRequest(config: StoredConfig | StoredModelProfile): { mode: ReturnType<typeof modelEndpoint>['mode']; url: string; headers: Record<string, string> } {
  if (config.provider === 'copilot') {
    return { mode: 'chat-completions', url: 'copilot://local', headers: {} };
  }
  const endpoint = modelEndpoint(config.endpoint);
  return {
    ...endpoint,
    headers: {
      'content-type': 'application/json',
      ...modelAuthHeaders(endpoint.url, decryptApiKey(config)),
    },
  };
}

async function presentAgentResult(result: DesktopAgentResult, context?: ChatContext): Promise<ChatResult> {
  let document: DocumentVM | undefined;
  const target = result.navigation ?? (result.mutated && context && context.routeKind !== 'host-task'
    ? { kind: context.routeKind, identifier: context.identifier }
    : undefined);
  if (target) {
    try {
      document = await loadResource(target.kind, target.identifier);
    } catch {
      // The tool result remains useful even when a follow-up navigation target disappeared.
    }
  }
  return {
    journalId: result.journalId,
    resourceVersion: result.resourceVersion,
    persistenceError: result.persistenceError,
    message: result.message,
    status: result.status,
    mutated: result.mutated,
    progress: result.progress,
    pendingConfirmation: result.pendingConfirmation,
    ...(document ? { document } : {}),
  };
}

async function callConfiguredModel(
  message: string,
  config: StoredConfig,
  context?: ChatContext,
  images: ChatPromptImage[] = [],
  hostTaskTools?: ReturnType<typeof createHostScriptChatTools>,
): Promise<ChatResult> {
  const profile = resolveModelProfile(config, 'medium', 'complex');
  if (!profile.model.trim()) throw new Error('Configure a model for Medium / Complex requests first.');
  const request = configuredRequest(profile);
  const environment = environmentManager.currentEnvironment;
  if (images.length && !environment) {
    throw new Error('No healthy Working Memory environment is selected.');
  }
  const mentioned = await resolveMentionedAppTools(message, await readContainerAppDefinitions(), {
    readClaim: currentClaim,
    inspect: (claim) => dockerContainers.inspect(claim),
    connect: async (appId, endpoint) => { await appMcp.connect(appId, endpoint); },
    listTools: (appId, endpoint) => appMcp.listToolsForRoute(appId, endpoint),
  }, context?.containerAppId ? [context.containerAppId] : []);
  const hostToolNames = new Set(hostTaskTools?.tools.map(tool => tool.name));
  const appTools = mentioned.tools.length || hostTaskTools ? {
    tools: [...mentioned.tools, ...(hostTaskTools?.tools ?? [])],
    systemInstructions: [appMentionSystemInstructions(mentioned.contexts), hostTaskTools?.systemInstructions].filter(Boolean).join(' '),
    requiresConfirmation: (name: string) =>
      hostToolNames.has(name) ? hostTaskTools?.requiresConfirmation?.(name) === true : appToolRequiresConfirmation(mentioned.routes.get(name)),
    separateConfirmation: (name: string) => hostTaskTools?.separateConfirmation?.(name) === true,
    deduplicate: (name: string) => hostToolNames.has(name) ? hostTaskTools?.deduplicate?.(name) !== false : true,
    onCancel: hostTaskTools?.onCancel,
    callTool: async (name: string, args: Record<string, unknown>): Promise<ToolCallOutcome> => {
      if (hostToolNames.has(name) && hostTaskTools) return hostTaskTools.callTool(name, args);
      const route = mentioned.routes.get(name);
      if (!route) return { ok: false, error: `Unknown application tool route: ${name}` };
      try {
        return {
          ok: true,
          result: await appMcp.callTool(route.appId, route.originalToolName, args, route),
        };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  } : undefined;
  return presentAgentResult(await chatAgent.start({
    ...request,
    model: profile.model,
    provider: profile.provider,
    ...(profile.provider === 'copilot' ? {
      modelTurn: copilotProvider.turn.bind(copilotProvider),
    } : {}),
    message,
    context,
    images: await loadPromptImages(
      images,
      environment ? new URL(environment.mcpUrl).origin : '',
      controlPlane().fetch.bind(controlPlane()),
      (data) => decodeQrPayloads(nativeImage.createFromBuffer(Buffer.from(data))),
    ),
    ...(appTools ? { appTools } : {}),
  }), context);
}

async function completeSearchOrAutocomplete(prompt: string, config: StoredConfig): Promise<string> {
  const profile = resolveModelProfile(config, 'fast', 'simple');
  if (!profile.model.trim()) throw new Error('Configure a model for Fast / Simple requests first.');
  const request = configuredRequest(profile);
  const body = request.mode === 'responses'
    ? { model: profile.model, input: prompt }
    : {
        model: profile.model,
        messages: [{ role: 'user', content: prompt }],
      };
  return profile.provider === 'copilot'
    ? await copilotProvider.complete(profile.model, prompt, DESKTOP_MODEL_REQUEST_TIMEOUT_MS)
    : parseModelTurn(
        request.mode,
        await requestModel({ ...request, body, timeoutMs: DESKTOP_MODEL_REQUEST_TIMEOUT_MS }),
      ).text;
}

async function autocompleteTopic(input: TopicAutocompleteInput): Promise<TopicAutocompleteResult> {
  const text = await completeSearchOrAutocomplete(topicAutocompletePrompt(input), await readStoredConfig(configFile));
  return parseTopicAutocomplete(text, input);
}

async function requireContainerAppId(rawId: string): Promise<string> {
  return (await liveClaim(rawId)).id;
}

async function readContainerAppDefinitions(): Promise<ReturnType<typeof containerAppDefinitions>> {
  const generation = containerEnvironmentGeneration;
  const claims = await controlPlane().containerClaimRead();
  const definitions = containerAppDefinitions(claims);
  if (generation !== containerEnvironmentGeneration) throw new Error('The selected environment changed while loading container apps.');
  registeredContainerApps = claims.filter((claim) => claim.runtime);
  return definitions;
}

function beginContainerOperation(): { client: ControlPlaneClient; signal: AbortSignal; end: () => void } {
  if (containerProviderChanging) throw new Error('Wait for the container provider change to finish.');
  const controller = new AbortController();
  const generation = containerEnvironmentGeneration;
  containerOperations.add(controller);
  return {
    client: controlPlane(),
    signal: controller.signal,
    end: () => {
      containerOperations.delete(controller);
      if (generation !== containerEnvironmentGeneration) controller.abort();
    },
  };
}

async function containerAppClaim(
  client: ControlPlaneClient,
  id: string,
): Promise<ContainerClaim> {
  return containerAppRegistration(id, await client.containerClaimRead({ id: id }));
}

async function currentClaim(id: string): Promise<ContainerClaim | undefined> {
  const [claim] = await controlPlane().containerClaimRead({ id: id });
  return claim?.runtime ? claim : undefined;
}

async function liveClaim(id: string): Promise<ContainerClaim> {
  const claim = await currentClaim(id);
  if (!claim) throw new Error(`Container App @${id} has no ContainerClaim. Run it first.`);
  return claim;
}

async function ensureConnectedClaim(id: string): Promise<ContainerClaim> {
  const claim = await liveClaim(id);
  if (!claim.mcp) throw new Error(`Container App @${id} does not advertise MCP.`);
  const status = await dockerContainers.inspect(claim);
  if (!status.ready) throw new Error(`Container App @${id} is not healthy (state: ${status.state}).`);
  await appMcp.connect(id, claim.mcp);
  return claim;
}

async function testConfiguredModel(config: StoredConfig): Promise<string> {
  if (config.provider === 'copilot') {
    const response = await copilotProvider.complete(config.model, 'Reply with only: connected', DESKTOP_MODEL_REQUEST_TIMEOUT_MS);
    return `GitHub Copilot (${config.model}): ${response}`;
  }
  const request = configuredRequest(config);
  const body = request.mode === 'responses'
    ? { model: config.model, input: 'Reply with only: connected' }
    : { model: config.model, messages: [{ role: 'user', content: 'Reply with only: connected' }] };
  const parsed = parseModelTurn(request.mode, await requestModel({ ...request, body, timeoutMs: DESKTOP_MODEL_REQUEST_TIMEOUT_MS }));
  return parsed.text || 'Connected.';
}

function restartInstalledDesktop(): void {
  if (process.platform === 'darwin' && existsSync(STABLE_DESKTOP_EXECUTABLE)) {
    app.relaunch({ execPath: STABLE_DESKTOP_EXECUTABLE, args: [] });
    app.quit();
    return;
  }
  if (app.isPackaged) {
    app.relaunch({ args: [] });
    app.quit();
    return;
  }
  dialog.showErrorBox(
    'Working Memory update unavailable',
    'No installed Working Memory application was found to restart.',
  );
}

function registerIpc(): void {
  const embeddingHome = join(app.getPath('userData'), 'embeddings');
  const embeddingService = new EmbeddingServiceManager(process.execPath, embeddingHome,
    `${desktopVersion()}@${__WM_BUILD_TIMESTAMP__}`, app.isPackaged ? undefined : app.getAppPath(), () => containerProvider);
  try {
    localEmbeddings = new LocalEmbeddings(() => {
      const environment = environmentManager.currentEnvironment;
      return environment ? { endpoint: environment.mcpUrl, client: controlPlane() } : null;
    }, embeddingService);
    void localEmbeddings.restore(dataTierLaunch).catch(error => {
      console.error('[embeddings] Background inference or its container route could not be restored:', error);
    });
  } catch (error) {
    console.error('[embeddings] Settings could not be loaded:', error);
    dialog.showErrorBox('Embeddings unavailable', 'Embedding settings could not be read. Existing settings have not been overwritten.');
  }
  const embeddings = () => {
    if (!localEmbeddings) throw new Error('Embeddings are unavailable. Check desktop logs and restart Working Memory.');
    return localEmbeddings;
  };
  ipcMain.handle('embeddings:dashboard', event => {
    assertHostTaskSender(event, mainWindow, rendererUrl);
    return embeddings().snapshot();
  });
  ipcMain.handle('embeddings:diagnostics', event => {
    assertHostTaskSender(event, mainWindow, rendererUrl);
    return embeddingService.diagnostics();
  });
  ipcMain.handle('embeddings:retention', (event, minutes: unknown) => {
    assertHostTaskSender(event, mainWindow, rendererUrl);
    if (minutes !== null && (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440)) {
      throw new Error('Model retention must be 1 to 1440 minutes, or until the host service stops.');
    }
    return embeddings().setRetention(minutes);
  });
  ipcMain.handle('embeddings:action', (event, action: unknown) => {
    assertHostTaskSender(event, mainWindow, rendererUrl);
    if (action !== 'enable' && action !== 'pause' && action !== 'resume' && action !== 'retry' && action !== 'disable') {
      throw new Error('Unknown embedding action.');
    }
    return embeddings().action(action);
  });
  ipcMain.handle('embeddings:related', (event, id: unknown) => {
    assertHostTaskSender(event, mainWindow, rendererUrl);
    if (typeof id !== 'string' || !id || id.length > 256) throw new Error('Choose a saved topic.');
    return embeddings().related(id);
  });
  ipcMain.handle('topic:suggest-placement', (event, id: unknown) => {
    assertHostTaskSender(event, mainWindow, rendererUrl);
    if (typeof id !== 'string' || !id || id.length > 256) throw new Error('Choose a saved topic.');
    return embeddings().placement(id);
  });
  ipcMain.handle('topic:refresh-placement-card', (event, id: unknown, version: unknown, choice?: import('../../../control-plane/src/agentMessageCardContract').PlacementCardChoice) => {
    assertHostTaskSender(event, mainWindow, rendererUrl);
    if (typeof id !== 'string' || !id || id.length > 256 || !Number.isSafeInteger(version) || Number(version) < 0) {
      throw new Error('Choose a saved Topic and its current version.');
    }
    return embeddings().refreshPlacementCard(id, Number(version), choice);
  });
  ipcMain.handle('topic:apply-placement', (event, input: import('../../../control-plane/src/topicPlacementContract').TopicPlacementApply) => {
    assertHostTaskSender(event, mainWindow, rendererUrl);
    return embeddings().applyPlacement(input);
  });
  ipcMain.handle('desktop:build-info', () => ({
    version: desktopVersion(), development: isLocalBuild() || !app.isPackaged,
  }));
  const hostTaskVault = new HostTaskCredentialVault(safeStorage, process.platform, join(app.getPath('userData'), 'host-task-secrets'));
  instanceVault = hostTaskVault;
  const bootstrapFile = (mcpUrl: string): string | null => {
    const url = new URL(mcpUrl);
    const port = Number(url.port);
    if (url.origin !== `http://127.0.0.1:${port}` || url.pathname !== '/mcp'
      || (port !== 7717 && !readManagedInstances(dataTierStateDirectory()).some(instance => instance.port === port))) return null;
    return join(dataTierHostDirectory({ platform: process.platform, env: process.env, homedir: app.getPath('home') }, port), 'host-task-admin.secret');
  };
  const identity = new DesktopInstanceIdentity(hostTaskVault, async (mcpUrl) => {
    const file = bootstrapFile(mcpUrl);
    const port = Number(new URL(mcpUrl).port);
    if (dataTier?.instances.some(instance => instance.port === port)) return dataTier.bootstrapCredential(port);
    if (!file) throw new Error('Initial password setup requires a locally managed instance.');
    const credential = loadHostTaskAdminCredential({ WM_HOST_TASK_ADMIN_TOKEN_FILE: file });
    if (!credential) throw new Error('Local instance owner setup is unavailable.');
    return credential;
  }, (mcpUrl) => {
    const file = bootstrapFile(mcpUrl);
    return !!dataTier?.instances.some(instance => instance.port === Number(new URL(mcpUrl).port))
      || (process.platform !== 'win32' && !!file && existsSync(file));
  }, fetch, instanceUnauthorized,
  new InstancePasswordVault(safeStorage, process.platform, join(
    process.platform === 'win32' ? app.getPath('userData') : join(app.getPath('appData'), 'Working Memory'),
    'instance-sign-in',
  ), process.platform !== 'win32'));
  instanceIdentity = identity;
  observabilityContainer = new ObservabilityContainer(new NativeInstanceCredentialVault(safeStorage, process.platform,
    join(process.platform === 'win32' ? app.getPath('userData') : join(app.getPath('appData'), 'Working Memory'),
      'observability-secrets')), identity, join(app.getPath('userData'), 'observability-dashboard-backups'));
  const changeFeatures = async (mcpUrl: string, flags: import('../../../control-plane/src/instanceFeatures').InstanceFeatureUpdate,
    ensureCurrent: () => void) => {
    if (flags.observability === undefined) return identity.setFeatures(mcpUrl, flags);
    const scope = beginContainerOperation();
    const service = dockerContainers;
    const startedAt = Date.now();
    featureFailure = undefined;
    try { return await observabilityContainer!.change(mcpUrl, flags, scope.client, service, ensureCurrent, scope.signal); }
    catch (error) {
      const diagnostics = service.diagnostics();
      featureFailure = { mcpUrl, capturedAt: new Date().toISOString(), durationMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error), requested: flags,
        diagnostics: { ...diagnostics, commands: diagnostics.commands.filter(command => Date.parse(command.startedAt) >= startedAt) } };
      throw error;
    }
    finally { scope.end(); }
  };
  const observabilityTarget = async (mcpUrl: string, ensureCurrent: () => void, claimId?: string) => {
    const state = await identity.observability(mcpUrl);
    if (!state.enabled || !state.claimId) throw new Error('Enable the Observability Container App in Settings > Features first.');
    if (claimId !== undefined && state.claimId !== claimId) throw new Error("This is not the selected instance's Observability Container App.");
    const claim = await liveClaim(state.claimId);
    if (claim.application?.id !== observabilityAppId(mcpUrl)) throw new Error('The Observability Container App does not belong to this instance.');
    const status = await dockerContainers.inspect(claim);
    if (!status.ready) throw new Error('OpenObserve is not healthy. Re-enable its feature to start or repair it.');
    const credentials = await observabilityContainer!.credentials(mcpUrl);
    ensureCurrent();
    await observabilityContainer!.setupBaseline(status.url, credentials, ensureCurrent);
    ensureCurrent();
    return { status, credentials };
  };
  const openObservability = async (mcpUrl: string, ensureCurrent: () => void, source?: 'http' | 'queue' | 'embeddings') => {
    const { status, credentials } = await observabilityTarget(mcpUrl, ensureCurrent);
    await openObservabilityWindow(status.url, credentials, mainWindow ?? undefined, source);
  };
  const rendererUrl = process.env.ELECTRON_RENDERER_URL ?? pathToFileURL(join(bundleDirectory, '../renderer/index.html')).href;
  const probeInstance = async (target: { mcpUrl: string }): Promise<MonitorProbe> => {
    let dockerEvidence = '', dockerStart: string | null = null;
    const port = Number(new URL(target.mcpUrl).port);
    if (dataTier?.instances.some(instance => instance.port === port)) {
      try {
        const state = await dataTier.diagnosticState(port);
        dockerEvidence = state.evidence;
        dockerStart = state.startedAt;
      } catch (error) {
        console.error('[instance-monitor] Docker inspection failed:', error);
        dockerEvidence = 'Docker state could not be inspected; no container crash cause is inferred.';
      }
    }
    const health = await probeInstanceHealth(target.mcpUrl, dockerStart);
    const evidence = `${health.evidence}\n${dockerEvidence}`;
    if (!health.healthy) return { ...health, evidence };
    try { return { ...health, diagnostics: await identity.diagnostics(target.mcpUrl), evidence }; }
    catch (error) {
      // Sign-in or an older diagnostics API is not a service outage.
      return { ...health, evidence: `${evidence}\n${error instanceof Error ? error.message : String(error)}` };
    }
  };
  try {
    instanceMonitor = new InstanceMonitor({
      file: join(app.getPath('userData'), 'instance-incidents.json'),
      selected: () => environmentManager.currentEnvironment,
      probe: probeInstance,
      captureEvidence: async (target, since, healthy, signal) => {
        const port = Number(new URL(target.mcpUrl).port);
        const container = dataTier?.instances.some(instance => instance.port === port)
          ? dataTier.incidentEvidence(port, since, signal).catch(error => {
            console.error('[instance-monitor] Container incident evidence failed:', error);
            return 'Container logs and resource sample unavailable: the selected container engine could not be queried.';
          })
          : Promise.resolve('Container logs and resource sample unavailable: this instance is not managed by this desktop.');
        const queue = healthy ? identity.toolQueue(target.mcpUrl, signal).then(snapshot =>
          `Persisted tool history captured at ${new Date(snapshot.observedAt).toISOString()} (boot ${snapshot.bootId}):\n`
          + formatIncidentToolQueue(snapshot, snapshot.observedAt)).catch(error => {
          console.error('[instance-monitor] Incident tool history failed:', error);
          return 'Persisted tool history unavailable: the owner diagnostics request failed. See desktop logs.';
        }) : Promise.resolve('Backend tool history cannot be queried during the outage; it will be captured after recovery.');
        const [containerEvidence, queueEvidence] = await Promise.all([container, queue]);
        return `${queueEvidence}\n\n${containerEvidence}`;
      },
      deliver: (target, incident, current, signal) => {
        if (!current() || environmentManager.currentEnvironment?.mcpUrl !== target.mcpUrl) {
          throw new Error('Selected environment changed.');
        }
        return deliverIncident(identity, incident, current, signal);
      },
    });
    void dataTierLaunch.then(() => instanceMonitor?.start());
  } catch (error) {
    console.error('[instance-monitor] Unable to initialize persistent monitoring:', error);
    dialog.showErrorBox('Instance monitoring unavailable', 'The local incident queue could not be read. Existing reports have not been overwritten.');
  }
  ipcMain.handle('instance:diagnostics', async event => {
    assertHostTaskSender(event, mainWindow, rendererUrl);
    const target = environmentManager.currentEnvironment;
    if (!target) throw new Error('Select a Working Memory instance first.');
    let instance = null, error = null;
    try { instance = await identity.diagnostics(target.mcpUrl); }
    catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }
    if (environmentManager.currentEnvironment?.mcpUrl !== target.mcpUrl) throw new Error('Selected environment changed. Refresh Diagnostics.');
    return { instance, error: instanceMonitor ? error : 'Persistent instance monitoring is unavailable. Check desktop logs.',
      incidents: instanceMonitor?.incidents(target.mcpUrl) ?? [] };
  });
  let recoveringHeap = false;
  ipcMain.handle('instance:tool-queue', async event => {
    assertHostTaskSender(event, mainWindow, rendererUrl);
    const target = environmentManager.currentEnvironment;
    if (!target) throw new Error('Select a Working Memory instance first.');
    let snapshot = null, error = null;
    try { snapshot = await identity.toolQueue(target.mcpUrl); }
    catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }
    if (environmentManager.currentEnvironment?.mcpUrl !== target.mcpUrl) throw new Error('Selected environment changed. Refresh Queue.');
    return { endpoint: target.mcpUrl, snapshot, error };
  });
  ipcMain.handle('instance:queue-settings', async (event, raw: unknown) => {
    assertHostTaskSender(event, mainWindow, rendererUrl);
    const { update, mcpUrl } = z.object({ update: toolQueueSettingsUpdateSchema, mcpUrl: z.string().min(1) }).strict().parse(raw);
    if (environmentManager.currentEnvironment?.mcpUrl !== mcpUrl) throw new Error('Selected environment changed. Refresh Queue.');
    const snapshot = await identity.updateToolQueueSettings(mcpUrl, update);
    if (environmentManager.currentEnvironment?.mcpUrl !== mcpUrl) throw new Error('Selected environment changed. Refresh Queue.');
    return snapshot;
  });
  ipcMain.handle('instance:queued-request', async (event, raw: unknown) => {
    assertHostTaskSender(event, mainWindow, rendererUrl);
    const { requestId, mcpUrl } = z.object({ requestId: z.string().uuid(), mcpUrl: z.string().min(1) }).strict().parse(raw);
    if (environmentManager.currentEnvironment?.mcpUrl !== mcpUrl) throw new Error('Selected environment changed. Refresh Queue.');
    const result = await identity.queuedRequest(mcpUrl, requestId);
    if (environmentManager.currentEnvironment?.mcpUrl !== mcpUrl) throw new Error('Selected environment changed. Refresh Queue.');
    return result;
  });
  ipcMain.handle('instance:recover-heap', async (event, raw: unknown) => {
    assertHostTaskSender(event, mainWindow, rendererUrl);
    const { mcpUrl } = z.object({ mcpUrl: z.string().min(1) }).strict().parse(raw);
    const window = mainWindow, environment = environmentManager.currentEnvironment;
    if (!window || !environment || environment.mcpUrl !== mcpUrl) throw new Error('Selected environment changed. Review Sessions again.');
    if (!instanceMonitor) throw new Error('The persistent incident queue is unavailable. No garbage collection was performed.');
    if (recoveringHeap) throw new Error('A heap recovery request is already in progress.');
    const monitor = instanceMonitor;
    const ensureCurrent = () => {
      assertHostTaskSender(event, mainWindow, rendererUrl);
      if (mainWindow !== window || environmentManager.currentEnvironment?.mcpUrl !== mcpUrl) {
        throw new Error('Selected environment changed. No garbage collection will be performed on another instance.');
      }
    };
    recoveringHeap = true;
    try {
      return await recoverHeap({
        ensureCurrent,
        snapshot: () => identity.sessions(mcpUrl),
        confirm: async snapshot => {
          const used = (snapshot.memory.heapUsedBytes / 1048576).toFixed(1);
          const limit = (snapshot.memory.heapLimitBytes / 1048576).toFixed(1);
          const result = await dialog.showMessageBox(window, {
            type: 'warning', title: 'Save heap report and collect garbage?',
            message: `JavaScript heap: ${used} / ${limit} MiB`,
            detail: `Selected instance: ${new URL(mcpUrl).origin}\n`
              + 'First save a sanitized bug report in Inbox, then reclaim already-idle MCP sessions and ask V8 to collect garbage. '
              + 'Active requests are not interrupted, and the container is not restarted. Collection can briefly pause the backend '
              + 'and cannot free objects still retained by live sessions. Nothing will be sent through feedback automatically.',
            buttons: ['Cancel', 'Save report and collect garbage'], defaultId: 0, cancelId: 0, noLink: true,
          });
          return result.response === 1;
        },
        saveReport: snapshot => monitor.recordMemoryReport({ mcpUrl }, snapshot,
          incidentId => identity.saveHeapReport(mcpUrl, snapshot.startedAt, incidentId)),
        collect: (snapshot, topicId) => identity.collectHeap(mcpUrl, snapshot.startedAt, topicId),
      });
    } finally { recoveringHeap = false; }
  });
  const onSessionChanged = async (mcpUrl: string, authenticated: boolean) => {
    documentChangeController?.abort();
    if (!authenticated) hostScripts?.stop();
    await environmentManager.resetClient();
    mainWindow?.webContents.send('instance:authentication-changed', { mcpUrl, authenticated });
  };
  registerInstanceIdentityIpc({
    ipc: ipcMain, dialog, getWindow: () => mainWindow,
    getEnvironment: () => environmentManager.currentEnvironment,
    rendererUrl, vault: hostTaskVault, identity, platform: process.platform,
    onSessionChanged,
    beforeSessionChanged: () => environmentManager.resetClient(),
  });
  hostScripts = registerHostScriptIpc({
    ipc: ipcMain, dialog, getWindow: () => mainWindow,
    getEnvironment: () => environmentManager.currentEnvironment,
    rendererUrl: process.env.ELECTRON_RENDERER_URL ?? pathToFileURL(join(bundleDirectory, '../renderer/index.html')).href,
    vault: hostTaskVault, identity, onSessionChanged,
    setFeatures: changeFeatures, openObservability,
    onFeaturesChanged: features => {
      if (!features.search) {
        for (const search of searches.values()) search.controller.abort(new Error('Search is turned off. Enable it in Settings > Features.'));
      }
    },
    platform: process.platform, directory: join(app.getPath('userData'), 'host-scripts'),
  });
  registerHostTaskIpc({
    ipc: ipcMain,
    dialog,
    getWindow: () => mainWindow,
    getEnvironment: () => environmentManager.currentEnvironment,
    rendererUrl: process.env.ELECTRON_RENDERER_URL ?? pathToFileURL(join(bundleDirectory, '../renderer/index.html')).href,
    vault: hostTaskVault,
    platform: process.platform,
  });
  flowPlatform = registerFlowPlatform({
    ipc: ipcMain, dialog, getWindow: () => mainWindow,
    getEnvironment: () => environmentManager.currentEnvironment, rendererUrl,
    vault: hostTaskVault, platform: process.platform, provider: () => containerProvider,
    connections: new FlowConnections(join(app.getPath('userData'), 'flow-connections'), safeStorage,
      url => shell.openExternal(url)),
  });
  app.once('before-quit', () => flowPlatform?.stop());
  ipcMain.handle('feedback:public-settings', event => {
    assertHostTaskSender(event, mainWindow, rendererUrl);
    if (!publicFeedbackConfig) throw new Error('Feedback is not initialized.');
    return publicFeedbackConfig.status();
  });
  ipcMain.handle('feedback:public-connect', event => {
    assertHostTaskSender(event, mainWindow, rendererUrl);
    if (!publicFeedbackConfig) throw new Error('Feedback is not initialized.');
    return publicFeedbackConfig.connect();
  });
  ipcMain.handle('feedback:public-clear', event => {
    assertHostTaskSender(event, mainWindow, rendererUrl);
    if (!publicFeedbackConfig) throw new Error('Feedback is not initialized.');
    return publicFeedbackConfig.clear();
  });
  ipcMain.handle('feedback:prepare', (event, id: string, requestId: string) => {
    assertHostTaskSender(event, mainWindow, rendererUrl);
    if (!feedbackSender) throw new Error('Feedback is not initialized.');
    return feedbackSender.prepare(id, requestId);
  });
  ipcMain.handle('feedback:send', (event, id: string, requestId: string) => {
    assertHostTaskSender(event, mainWindow, rendererUrl);
    if (!feedbackSender) throw new Error('Feedback is not initialized.');
    return feedbackSender.send(id, requestId);
  });
  ipcMain.handle('session:report-bug-capture', async (event, input: unknown) => {
    assertHostTaskSender(event, mainWindow, rendererUrl);
    const captureGeneration = ++sessionBugCaptureGeneration;
    const generation = containerEnvironmentGeneration;
    const environment = environmentManager.currentEnvironment;
    const parsed = sessionBugReportInputSchema.parse(input);
    const diagnostics = chatAgent.diagnostics();
    const chatDiagnostics = parsed.operation?.kind === 'chat'
      ? chatAgent.diagnostics(parsed.operation.input.run.journalId) : diagnostics;
    const upgradeFailure = parsed.operation?.kind === 'backend' && parsed.operation.failure.instance
      ? dataTier?.upgradeFailure(parsed.operation.failure.instance.port) : undefined;
    const selectedFeatureFailure = featureFailure?.mcpUrl === environment?.mcpUrl ? featureFailure : undefined;
    const config = await readStoredConfig(configFile);
    if (captureGeneration !== sessionBugCaptureGeneration) throw new Error('A newer session report was opened. Reopen Report Bug.');
    if (generation !== containerEnvironmentGeneration) throw new Error('The selected environment changed. Reopen Report Bug.');
    return sessionBugReports.capture(parsed, {
      environment: { desktopVersion: desktopVersion(), desktopBuild: __WM_BUILD_TIMESTAMP__,
        backendUrl: environment?.mcpUrl ?? null, platform: process.platform, arch: process.arch, processId: process.pid },
      uptimeSeconds: process.uptime(),
      diagnostics: id => id ? chatDiagnostics : diagnostics,
      featureDiagnostics: selectedFeatureFailure,
      upgradeFailure: () => upgradeFailure,
      secrets: [...modelProfiles(config).map(profile => decryptApiKey(profile)),
        ...environmentManager.availableEnvironments.flatMap(candidate => {
          const token = instanceVault?.session(hostTaskOrigin(candidate.mcpUrl));
          return token ? [token] : [];
        })],
    });
  });
  ipcMain.handle('session:report-bug-describe', (event, id: unknown, description: unknown) => {
    assertHostTaskSender(event, mainWindow, rendererUrl);
    return sessionBugReports.describe(id, description);
  });
  ipcMain.handle('backend:report-bug', async (event, input: unknown) => {
    assertHostTaskSender(event, mainWindow, rendererUrl);
    const config = await readStoredConfig(configFile);
    return backendBugReports.create(input, {
      environment: { desktopVersion: desktopVersion(), desktopBuild: __WM_BUILD_TIMESTAMP__,
        backendUrl: environmentManager.currentEnvironment?.mcpUrl ?? null,
        platform: process.platform, arch: process.arch, processId: process.pid },
      secrets: [...modelProfiles(config).map(profile => decryptApiKey(profile)),
        ...environmentManager.availableEnvironments.flatMap(environment => {
          const token = instanceVault?.session(hostTaskOrigin(environment.mcpUrl));
          return token ? [token] : [];
        })],
      upgradeFailure: port => dataTier?.upgradeFailure(port),
    });
  });
  for (const [channel, createReport] of [
    ['chat:report-bug', createChatBugReport], ['search:report-bug', createSearchBugReport],
    ['features:report-bug', createFeatureBugReport],
  ] as const) ipcMain.handle(channel, async (event, input: unknown) => {
    assertHostTaskSender(event, mainWindow, rendererUrl);
    const generation = containerEnvironmentGeneration;
    const environment = environmentManager.currentEnvironment;
    if (!environment) throw new Error('Select a Working Memory environment first.');
    const client = controlPlane();
    const config = await readStoredConfig(configFile);
    const token = instanceVault?.session(hostTaskOrigin(environment.mcpUrl));
    return createReport(input, {
      client,
      environment: { desktopVersion: desktopVersion(), desktopBuild: __WM_BUILD_TIMESTAMP__,
        backendUrl: environment.mcpUrl, platform: process.platform, arch: process.arch, processId: process.pid },
      diagnostics: id => chatAgent.diagnostics(id),
      featureDiagnostics: featureFailure?.mcpUrl === environment.mcpUrl ? featureFailure : undefined,
      secrets: [...modelProfiles(config).map(profile => decryptApiKey(profile)), ...(token ? [token] : [])],
      assertCurrent: () => {
        if (generation !== containerEnvironmentGeneration) throw new Error('The selected environment changed. Reopen Bug Report.');
      },
    });
  });
  ipcMain.handle('documents:watch', () => startDocumentChanges());
  ipcMain.on('app:restart', () => {
    restartInstalledDesktop();
  });
  ipcMain.handle('environment:discover', async () => {
    await dataTierLaunch;
    return environmentState(await (environmentManager.currentEnvironment
      ? discoverEnvironments() : environmentManager.initialize()));
  });
  ipcMain.handle('environment:switch', async (_event, mcpUrl: string) => {
    observabilitySurface.close();
    documentChangeController?.abort();
    for (const search of searches.values()) search.controller.abort(new Error('The selected environment changed. Search again.'));
    containerEnvironmentGeneration += 1;
    registeredContainerApps = [];
    for (const operation of containerOperations) operation.abort();
    await appMcp.disconnectAll();
    await environmentManager.switchTo(mcpUrl, () => chatAgent.reset());
    return environmentState(environmentManager.availableEnvironments);
  });
  ipcMain.handle('instances:list', () => dataTierSnapshot());
  ipcMain.handle('instances:recover', async () => {
    await requireDataTier().recover(confirmContainerRecovery);
    return dataTierSnapshot();
  });
  ipcMain.handle('container-provider:get', () => containerProvider);
  ipcMain.handle('container-provider:set', async (_event, value: unknown) => {
    await dataTierLaunch;
    await changeContainerProvider(value);
  });
  ipcMain.handle('instances:create', async (_event, name?: unknown) => {
    await requireDataTier().create(typeof name === 'string' ? name : undefined);
    return dataTierSnapshot();
  });
  ipcMain.handle('instances:start', async (_event, port: number) => {
    await requireDataTier().start(port);
    return dataTierSnapshot();
  });
  ipcMain.handle('instances:stop', async (_event, port: number) => {
    if (environmentManager.currentEnvironment?.port === port) {
      throw new Error('Switch to another instance before stopping the current one.');
    }
    await requireDataTier().stop(port);
    return dataTierSnapshot();
  });
  ipcMain.handle('instances:upgrade', async (_event, port: number) => {
    const { target, error } = await backendTarget();
    if (!target) throw new Error(error ?? 'No backend update is available.');
    const selected = environmentManager.currentEnvironment;
    const resume = selected?.port === port ? instanceMonitor?.suspend(selected.mcpUrl) : undefined;
    try { await requireDataTier().upgrade(port, target); }
    finally { resume?.(); }
    return dataTierSnapshot();
  });
  ipcMain.handle('instances:set-channel', async (_event, channel: unknown) => {
    if (!isUpdateChannel(channel)) throw new Error('Unknown update channel.');
    await saveUpdateSettings({ backendChannel: channel });
    backendTargetCache = null;
    return dataTierSnapshot();
  });
  ipcMain.handle('updates:get', () => requireDesktopUpdater().state);
  ipcMain.handle('updates:set-channel', (_event, channel: unknown) => {
    if (!isUpdateChannel(channel)) throw new Error('Unknown update channel.');
    return requireDesktopUpdater().setChannel(channel);
  });
  ipcMain.handle('updates:check', () => requireDesktopUpdater().check());
  ipcMain.handle('updates:download', () => requireDesktopUpdater().download());
  ipcMain.handle('updates:install', () => requireDesktopUpdater().install());
  ipcMain.handle('instances:rename', async (_event, port: number, name: string) => {
    await requireDataTier().rename(port, String(name ?? ''));
    return dataTierSnapshot();
  });
  ipcMain.handle('instances:backup', async (event, port: number) => {
    const manager = requireDataTier();
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options: Electron.OpenDialogOptions = {
      title: 'Back up Working Memory database',
      buttonLabel: 'Back Up Here',
      defaultPath: app.getPath('desktop'),
      properties: ['openDirectory', 'createDirectory'],
    };
    const selection = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
    const directory = selection.filePaths[0];
    if (selection.canceled || !directory) return null;
    return manager.backup(port, directory, id =>
      identity.createDatabaseBackup(`http://127.0.0.1:${port}/mcp`, id));
  });
  ipcMain.handle('backend:health', async () => {
    const environment = environmentManager.currentEnvironment;
    if (!environment) throw new Error('No Working Memory environment is selected.');
    const endpoint = new URL(environment.mcpUrl).origin;
    const observedAt = Date.now();
    try {
      const response = await fetch(`${endpoint}/health`, { signal: AbortSignal.timeout(5_000) });
      const body = await response.json() as { ok?: boolean; version?: string };
      if (!response.ok || body.ok !== true) {
        throw new Error(`Health check returned HTTP ${response.status}.`);
      }

      return {
        state: 'healthy' as const,
        endpoint,
        result: `Working Memory ${body.version ?? 'unknown version'}`,
        observedAt,
        source: environment.source,
      };
    } catch (error) {
      return {
        state: 'unreachable' as const,
        endpoint,
        result: error instanceof Error ? error.message : String(error),
        observedAt,
        source: environment.source,
      };
    }
  });
  ipcMain.handle('active:get', () => loadActivePanelData(controlPlane()));
  ipcMain.handle('active:reorder', (_event, updates) => persistWorkstreamReorder(controlPlane(), updates));
  ipcMain.handle('config:get', async () => publicConfig(
    credentialMigrationError
      ? { ...(await readStoredConfig(configFile)), encryptedApiKey: undefined }
      : await readStoredConfig(configFile),
    credentialVault?.mode() ?? 'unavailable',
  ));
  ipcMain.handle('config:health', async () => (
    checkConfiguredModel(resolveModelProfile(await readStoredConfig(configFile), 'medium', 'complex'), testConfiguredModel)
  ));
  ipcMain.handle('config:copilot-models', () => copilotProvider.listModels());
  ipcMain.handle('config:save', async (_event, input: SaveConfigInput) => publicConfig(
    await saveConfig(input),
    credentialVault?.mode() ?? 'unavailable',
  ));
  ipcMain.handle('config:test', async (_event, input: SaveConfigInput) => {
    try {
      const config = await saveConfig(input);
      return checkConfiguredModel(config, testConfiguredModel);
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  });
  ipcMain.handle('config:test-profile', async (_event, input: EditableModelProfile) => {
    try {
      return checkConfiguredModel(await configForProfileTest(input), testConfiguredModel);
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  });
  ipcMain.handle('chat:send', async (
    event,
    message: string,
    context?: ChatContext,
    images: ChatPromptImage[] = [],
  ) => {
    try {
      const config = await readStoredConfig(configFile);
      let hostTaskTools: ReturnType<typeof createHostScriptChatTools> | undefined;
      if (context?.routeKind === 'host-task') {
        if (!flowPlatform) throw new Error('Runner execution is unavailable.');
        hostTaskTools = flowPlatform.chatTools(event, context.identifier, context.hostTaskVersion);
      }
      if (resolveModelProfile(config, 'medium', 'complex').model.trim()) return await callConfiguredModel(message, config, context, images, hostTaskTools);
      const query = localWorkstreamQuery(message);
      return query
        ? await openWorkstream(query)
        : { message: 'Configure a model in Settings, or ask me to open a workstream.', status: 'failed' };
    } catch (error) {
      return { message: `Unable to complete that request: ${error instanceof Error ? error.message : String(error)}`, status: 'failed' };
    }
  });
  ipcMain.handle('topic:autocomplete', (_event, input: TopicAutocompleteInput) =>
    autocompleteTopic(input));
  const requireSearchFeature = async (signal?: AbortSignal) => {
    const generation = containerEnvironmentGeneration;
    const environment = environmentManager.currentEnvironment;
    if (!environment) throw new Error('Select a Working Memory environment first.');
    const features = await identity.features(environment.mcpUrl, signal);
    if (generation !== containerEnvironmentGeneration) throw new Error('The selected environment changed. Search again.');
    if (!features.search) throw new Error('Search is turned off. Enable it in Settings > Features.');
  };
  ipcMain.handle('search:cancel', (event, requestId: string) => {
    assertHostTaskSender(event, mainWindow, rendererUrl);
    const search = searches.get(requestId);
    if (search && search.owner !== event.sender.id) throw new Error('This search belongs to another window.');
    search?.controller.abort(new Error('Search cancelled.'));
  });
  ipcMain.handle('search:documents', async (event, query: string, options?: unknown) => {
    assertHostTaskSender(event, mainWindow, rendererUrl);
    if (typeof query !== 'string' || !query.trim() || query.length > 2000) throw new Error('Enter a search request of 1 to 2000 characters.');
    const { requestId, context } = searchOptionsSchema.parse(options ?? { requestId: crypto.randomUUID() });
    if (searches.has(requestId) || [...searches.values()].some(search => search.owner === event.sender.id)) {
      throw new Error('Cancel the current search before starting another.');
    }
    const controller = new AbortController();
    searches.set(requestId, { owner: event.sender.id, controller });
    const timer = setTimeout(() => controller.abort(new Error('Search timed out after 90 seconds. Narrow the request and try again.')), SEARCH_TIMEOUT_MS);
    const generation = containerEnvironmentGeneration;
    const assertCurrent = () => {
      controller.signal.throwIfAborted();
      if (generation !== containerEnvironmentGeneration) throw new Error('The selected environment changed. Search again.');
    };
    try {
      await requireSearchFeature(controller.signal);
      assertCurrent();
      const client = controlPlane();
      await requireSemanticSearchReady(client, controller.signal);
      assertCurrent();
      let refinement: { profile: ReturnType<typeof resolveModelProfile>; request: ReturnType<typeof configuredRequest> } | undefined;
      const response = await searchWithMatches(query, {
        prepareConversation: async () => {
          const config = await readStoredConfig(configFile);
          const profile = resolveModelProfile(config, 'medium', 'complex');
          if (!profile.model.trim()) throw new Error('Configure a model for Medium / Complex search in Settings.');
          const request = configuredRequest(profile);
          const tools = readOnlySearchTools(await client.listTools(controller.signal));
          assertCurrent();
          refinement = { profile, request };
          return createModelConversation({ mode: request.mode, model: profile.model, tools, systemPrompt: searchInstructions(context), userMessage: query });
        },
        signal: controller.signal,
        assertEnabled: async () => {
          await requireSearchFeature(controller.signal);
          await requireSemanticSearchReady(client, controller.signal);
          assertCurrent();
        },
        turn: async (conversation, signal) => {
          assertCurrent();
          if (!refinement) throw new Error('AI refinement has not been initialized.');
          const { profile, request } = refinement;
          return profile.provider === 'copilot'
            ? copilotProvider.turn(conversation, DESKTOP_MODEL_REQUEST_TIMEOUT_MS, signal)
            : parseModelTurn(request.mode, await requestModel({ ...request, body: modelTurnRequest(conversation), timeoutMs: DESKTOP_MODEL_REQUEST_TIMEOUT_MS }, signal));
        },
        callTool: async (name, args) => {
          assertCurrent();
          const result = await client.callTool(name, args, controller.signal);
          assertCurrent();
          return result;
        },
        onTrace: trace => {
          if (!event.sender.isDestroyed()) event.sender.send('search:trace', { requestId, trace });
        },
        onResults: response => {
          assertCurrent();
          if (!event.sender.isDestroyed()) event.sender.send('search:results', { requestId, response });
        },
      });
      assertCurrent();
      return response;
    } finally {
      clearTimeout(timer);
      searches.delete(requestId);
    }
  });
  ipcMain.handle('search:workstreams', async event => {
    assertHostTaskSender(event, mainWindow, rendererUrl);
    await requireSearchFeature();
    return openSearchWorkstreams(controlPlane());
  });
  ipcMain.handle('search:add-topic', async (event, topicId: string, workstreamId: string) => {
    assertHostTaskSender(event, mainWindow, rendererUrl);
    const generation = containerEnvironmentGeneration;
    await requireSearchFeature();
    return addSearchTopicToWorkstream(controlPlane(), topicId, workstreamId, async () => {
      if (generation !== containerEnvironmentGeneration) throw new Error('The selected environment changed.');
      await requireSearchFeature();
      if (generation !== containerEnvironmentGeneration) throw new Error('The selected environment changed.');
    });
  });
  ipcMain.handle('chat:confirm', async (event, id: string, confirmed: boolean, context?: ChatContext) => {
    try {
      assertHostTaskSender(event, mainWindow, rendererUrl);
      return await presentAgentResult(await chatAgent.resolveConfirmation(id, confirmed), context);
    } catch (error) {
      return { message: `Unable to resolve that action: ${error instanceof Error ? error.message : String(error)}`, status: 'failed' };
    }
  });
  ipcMain.handle('chat:history', (_event, input: CommandJournalHistoryInput = {}) =>
    controlPlane().commandJournalRead(input));
  ipcMain.handle('chat:recover', async (event, input: unknown) => {
    assertHostTaskSender(event, mainWindow, rendererUrl);
    const generation = containerEnvironmentGeneration;
    const client = controlPlane();
    const owner = BrowserWindow.fromWebContents(event.sender);
    return recoverChatRun(input, {
      client, agent: chatAgent,
      ensureCurrent: () => {
        if (generation !== containerEnvironmentGeneration) throw new Error('The selected environment changed. Reopen this request in its original environment.');
      },
      confirm: options => owner ? dialog.showMessageBox(owner, options) : dialog.showMessageBox(options),
    });
  });
  ipcMain.handle('chat:journal', (_event, id: string) => {
    if (!id.trim()) throw new Error('A command journal id is required.');
    return controlPlane().commandJournalRead({ id });
  });
  ipcMain.handle('workstream:open', async (_event, query: string) => {
    try {
      return await openWorkstream(query);
    } catch (error) {
      return { message: `Control plane disconnected: ${error instanceof Error ? error.message : String(error)}`, status: 'failed' };
    }
  });
  ipcMain.handle('resource:open', (_event, kind: DesktopResourceKind, identifier: string) => {
    if (!['workstream', 'topic', 'document', 'alert', 'agent-message', 'topic-type'].includes(kind)) {
      throw new Error(`Unsupported Working Memory resource kind: ${String(kind)}`);
    }
    return loadResource(kind, identifier);
  });
  ipcMain.handle('resource:prepare-drag', (_event, openUri: string, label: string) =>
    prepareResourceDrag(openUri, label));
  ipcMain.on('resource:start-drag', (event, prepared: PreparedResourceDrag) => {
    try {
      if (!prepared || !isDragContextFile(prepared.filePath)) {
        throw new Error('Refusing native drag outside the context directory');
      }
      const icon = createDragIcon();
      if (icon.isEmpty()) {
        throw new Error('Unable to create the native drag icon');
      }
      event.sender.startDrag({ file: prepared.filePath, icon });
      event.reply('resource:drag-result', {
        filePath: prepared.filePath,
        status: 'started',
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[desktop] Unable to start native Working Memory drag:', error);
      event.reply('resource:drag-result', {
        filePath: prepared?.filePath ?? '',
        status: 'failed',
        error: message,
      });
    }
  });
  ipcMain.handle('workstream:create', async (_event, rawTitle: string) => {
    const title = rawTitle.trim();
    if (!title || title.length > 120) throw new Error('Enter a workstream title of 1 to 120 characters.');
    const created = await controlPlane().wsCreate({ title, status: 'progress' });
    if (!created.id) throw new Error('The created workstream did not return a id.');
    return { id: created.id, title: created.title };
  });
  ipcMain.handle('workstream:save', async (_event, identifier: string, patch: import('../shared/contracts').WorkstreamPatch) => {
    const current = await loadWorkstreamViewModel(controlPlane(), identifier);
    if (!current?.id) throw new Error('This workstream cannot be edited.');
    await controlPlane().wsUpdate({ id: current.id, ...patch });
    return loadResource('workstream', current.id);
  });
  ipcMain.handle('topic:save', async (_event, identifier: string, patch: TopicPatch) => {
    const current = await loadTopicViewModel(controlPlane(), identifier);
    if (!current?.id) throw new Error('This topic cannot be edited.');
    await controlPlane().topicUpdate({ id: current.id, ...patch });
    return loadResource('topic', current.id);
  });
  ipcMain.handle('topic:list-types', async () => (await controlPlane().topicTypeRead())
    .filter((topicType) => topicType.id)
    .map((topicType) => ({
      id: topicType.id,
      label: topicType.label,
      icon: topicType.icon,
      description: topicType.description,
    })));
  ipcMain.handle('topic:create', async (_event, input: {
    title: string;
    body: string;
    topicType: string;
    workstream: string;
    parent?: string;
  }) => {
    const title = input.title.trim();
    const topicType = input.topicType.trim();
    const workstream = input.workstream.trim();
    if (!title) throw new Error('A topic title is required.');
    if (!topicType) throw new Error('A topic type is required.');
    if (!workstream) throw new Error('A workstream is required.');
    const created = await controlPlane().topicCreate({
      title,
      body: input.body,
      topicType,
      parents: input.parent ? [input.parent] : [],
      workstreams: [workstream],
    });
    return loadResource('topic', created.id);
  });
  ipcMain.handle('topic:reparent', async (_event, id: string, parent: string | null) => {
    await controlPlane().topicUpdate({ id, parents: parent ? [parent] : [] });
  });
  ipcMain.handle('attachment:upload', async (_event, file: {
    name: string;
    type: string;
    data: ArrayBuffer;
  }) => {
    const environment = environmentManager.currentEnvironment;
    if (!environment) throw new Error('No healthy Working Memory environment is selected.');
    const baseUrl = new URL(environment.mcpUrl).origin;
    const response = await controlPlane().fetch(`${baseUrl}/attachments`, {
      method: 'POST',
      headers: {
        'content-type': file.type,
        'x-file-name': encodeURIComponent(file.name),
      },
      body: Buffer.from(file.data),
    });
    const payload = await response.json() as {
      id?: string;
      filename?: string;
      mimeType?: string;
      error?: string;
    };
    if (!response.ok || !payload.id || !payload.filename || !payload.mimeType) {
      throw new Error(payload.error ?? `Attachment upload failed (${response.status}).`);
    }
    return { id: payload.id, filename: payload.filename, mimeType: payload.mimeType };
  });
  ipcMain.handle('topic:toggle-pin', async (_event, workstream: string, topic: string) => {
    const [current] = await controlPlane().topicRead({ id: topic });
    if (!current?.id) throw new Error(`Topic "${topic}" was not found.`);
    if (current.focusedWorkstreams.includes(workstream)) {
      await controlPlane().topicClearFocus({ id: current.id, workstream });
    } else {
      await controlPlane().topicSetFocus({ id: current.id, workstream });
    }
    return loadResource('workstream', workstream);
  });
  ipcMain.handle('agent-message:list', (_event, input) => listAgentMessages(controlPlane(), input));
  ipcMain.handle('agent-message:record-decision', (_event, id, decision) =>
    recordAgentMessageDecision(controlPlane(), id, decision));
  ipcMain.handle('agent-message:set-status', async (_event, id, status) => {
    await updateAgentMessageStatus(controlPlane(), id, status);
  });
  ipcMain.handle('agent-message:snooze', (_event, id, dueAt) => snoozeAgentMessage(controlPlane(), id, dueAt));
  ipcMain.handle('action:invoke', (_event, workstream, command, args) => invokeAction(workstream, command, args));
  ipcMain.handle('container:list', () => readContainerAppDefinitions());
  const requireSurfaceSender = (event: Electron.IpcMainInvokeEvent) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) {
      throw new Error('Container App surfaces can only be opened by the Working Memory window.');
    }
    return mainWindow;
  };
  ipcMain.handle('container:mount-surface', async (event, rawId: string, rawSurfaceId: unknown, rawBounds: unknown) => {
    const parent = requireSurfaceSender(event);
    const surfaceId = z.string().uuid().parse(rawSurfaceId);
    const bounds = surfaceBoundsSchema.parse(rawBounds);
    const scope = beginContainerOperation();
    try {
      const mcpUrl = environmentManager.currentEnvironment!.mcpUrl;
      await observabilitySurface.open(surfaceId, parent, bounds, async () => {
        const { status, credentials } = await observabilityTarget(mcpUrl, () => scope.signal.throwIfAborted(), rawId);
        return { url: status.url, credentials };
      });
    } finally { scope.end(); }
  });
  ipcMain.handle('container:resize-surface', (event, surfaceId: string, rawBounds: unknown) => {
    requireSurfaceSender(event);
    observabilitySurface.resize(surfaceId, surfaceBoundsSchema.parse(rawBounds));
  });
  ipcMain.handle('container:close-surface', (event, surfaceId: string) => {
    requireSurfaceSender(event);
    observabilitySurface.close(surfaceId);
  });
  ipcMain.handle('container:surface-visible', (event, surfaceId: string, visible: unknown) => {
    requireSurfaceSender(event);
    observabilitySurface.setVisible(surfaceId, z.boolean().parse(visible));
  });
  ipcMain.handle('container:run', async (_event, rawId: string) => {
    const scope = beginContainerOperation();
    try {
      const claim = await containerAppClaim(scope.client, rawId);
      if (isObservabilityClaim(claim)) {
        const mcpUrl = environmentManager.currentEnvironment!.mcpUrl;
        await changeFeatures(mcpUrl, { observability: true }, () => scope.signal.throwIfAborted());
        const updated = await containerAppClaim(scope.client, rawId);
        const status = await dockerContainers.inspect(updated, scope.signal);
        if (!status.ready) throw new Error('OpenObserve became unavailable after setup.');
        return { status: 'ready', url: status.url, claim: updated, action: 'reused' };
      }
      return await dockerContainers.launch(
        claim,
        scope.signal,
      );
    } finally {
      scope.end();
    }
  });
  ipcMain.handle('container:inspect', async (_event, rawId: string) => {
    const scope = beginContainerOperation();
    try {
      return await dockerContainers.inspect(
        await containerAppClaim(scope.client, rawId),
        scope.signal,
      );
    } finally {
      scope.end();
    }
  });
  ipcMain.handle('container:recover', async (_event, rawId: string) => {
    if (containerOperations.size) throw new Error('Wait for container operations to finish before recovering ownership.');
    const scope = beginContainerOperation();
    try {
      const claim = await containerAppClaim(scope.client, rawId);
      await dockerContainers.recover(claim, async preview => {
        const approved = await confirmContainerRecovery(preview);
        scope.signal.throwIfAborted();
        const current = await containerAppClaim(scope.client, rawId);
        if (JSON.stringify(current) !== JSON.stringify(claim)) throw new Error('The Container App registration changed. Search again.');
        return approved;
      }, scope.signal);
      return await dockerContainers.inspect(claim, scope.signal);
    } finally {
      scope.end();
    }
  });
  ipcMain.handle('container:stop', async (_event, rawId: string) => {
    const scope = beginContainerOperation();
    try {
      const claim = await containerAppClaim(scope.client, rawId);
      if (isObservabilityClaim(claim)) await changeFeatures(environmentManager.currentEnvironment!.mcpUrl,
        { observability: false }, () => scope.signal.throwIfAborted());
      const result = await dockerContainers.stop(
        claim,
        scope.signal,
      );
      await appMcp.disconnect(rawId);
      return result;
    } finally {
      scope.end();
    }
  });
  ipcMain.handle('container:open', async (_event, rawId: string) => {
    const scope = beginContainerOperation();
    try {
      const claim = await containerAppClaim(scope.client, rawId);
      if (isObservabilityClaim(claim)) {
        await openObservability(environmentManager.currentEnvironment!.mcpUrl, () => scope.signal.throwIfAborted());
        return await dockerContainers.inspect(claim, scope.signal);
      }
      const status = await dockerContainers.inspect(claim, scope.signal);
      if (!status.ready) throw new Error(`${claim.title} is not healthy.`);
      const url = new URL(status.url);
      if (url.protocol !== 'http:' || url.hostname !== 'localhost') {
        throw new Error('Container app URLs must use localhost HTTP.');
      }
      await shell.openExternal(url.toString());
      return status;
    } finally {
      scope.end();
    }
  });
  ipcMain.handle('app-mcp:status', async (_event, rawId: string) => {
    const claim = await liveClaim(rawId);
    return appMcp.status(rawId, claim.mcp);
  });
  ipcMain.handle('app-mcp:connect', async (_event, rawId: string) => {
    const id = await requireContainerAppId(rawId);
    const claim = await ensureConnectedClaim(id);
    return appMcp.status(id, claim.mcp);
  });
  ipcMain.handle('app-mcp:disconnect', async (_event, rawId: string) =>
    appMcp.disconnect(await requireContainerAppId(rawId)));
  ipcMain.handle('app-mcp:list-tools', async (_event, rawId: string) => {
    const id = await requireContainerAppId(rawId);
    await ensureConnectedClaim(id);
    return appMcp.listTools(id);
  });
  ipcMain.handle('app-mcp:call-tool', async (
    _event,
    rawId: string,
    name: string,
    args: Record<string, unknown>,
  ) => {
    const id = await requireContainerAppId(rawId);
    await ensureConnectedClaim(id);
    return appMcp.callTool(id, name, args);
  });
  ipcMain.handle('app-mcp:contract', async (_event, rawId: string) => {
    const id = await requireContainerAppId(rawId);
    const claim = await ensureConnectedClaim(id);
    if (!claim.application) throw new Error(`Container App @${id} has no application contract metadata.`);
    const result = await appMcp.callTool(id, claim.application.discovery.toolName, {});
    const contract = parseAppResourceContract(result);
    if (contract.application.id !== claim.application.id) {
      throw new Error(
        `Application contract identity mismatch: expected "${claim.application.id}", received "${contract.application.id}".`,
      );
    }
    return contract;
  });
  ipcMain.handle('external:open', async (_event, rawUrl: string) => {
    const url = new URL(rawUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('Only HTTP and HTTPS links can be opened externally.');
    }
    await shell.openExternal(url.toString());
  });
  ipcMain.handle('image:open', async (event, source: string) => {
    if (event.sender !== mainWindow?.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) {
      throw new Error('Only the desktop document view can open images.');
    }
    await imageViewer.open(source);
  });
}

function followDesktopResourceLink(rawUrl: string): boolean {
  const target = parseDesktopResourceLink(rawUrl);
  if (!target) return false;
  void openDeepLink(target).catch(error => {
    console.error('[desktop] Container app resource link failed:', error);
    dialog.showErrorBox('Unable to open Working Memory resource', error instanceof Error ? error.message : String(error));
  });
  return true;
}

async function createWindow(): Promise<BrowserWindow> {
  const primaryDisplayId = screen.getPrimaryDisplay().id;
  const displays = screen.getAllDisplays().map((display) => ({
    workArea: display.workArea,
    primary: display.id === primaryDisplayId,
  }));
  const savedBounds = await readWindowBounds(windowStateFile);
  const bounds = resolveWindowBounds(savedBounds, displays, WINDOW_DEFAULTS);
  const window = new BrowserWindow({
    ...(bounds ?? { width: WINDOW_DEFAULTS.defaultWidth, height: WINDOW_DEFAULTS.defaultHeight }),
    minWidth: WINDOW_DEFAULTS.minWidth,
    minHeight: WINDOW_DEFAULTS.minHeight,
    title: 'Working Memory',
    backgroundColor: '#f3f1ea',
    webPreferences: {
      preload: join(bundleDirectory, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
    },
  });
  watchSpellingDictionaryFailures(window.webContents, languageCode => {
    console.error(`[desktop] Unable to download the ${languageCode} spelling dictionary. Check the network connection.`);
  });
  window.webContents.on('context-menu', (_event, params) => {
    if (params.frame !== window.webContents.mainFrame) return;
    const spellingItems = spellingMenuItems(params, window.webContents);
    if (spellingItems.length && params.mediaType !== 'image') {
      Menu.buildFromTemplate(spellingItems).popup({ window });
      return;
    }
    if (params.mediaType !== 'image') return;
    Menu.buildFromTemplate([{
      label: 'Open Image in Default Viewer',
      enabled: params.hasImageContents,
      click: () => {
        void imageViewer.open(params.srcURL).catch(error => {
          console.error('[desktop] Unable to open image:', error);
          dialog.showErrorBox('Unable to open image', error instanceof Error ? error.message : String(error));
        });
      },
    }]).popup({ window });
  });
  window.webContents.on('will-frame-navigate', (event) => {
    if (event.isMainFrame) return;
    const currentUrl = event.frame?.url;
    const sameRegisteredApp = isRegisteredContainerAppUiUrl(event.url, registeredContainerApps)
      && (!currentUrl || new URL(currentUrl).origin === new URL(event.url).origin);
    if (sameRegisteredApp) return;
    event.preventDefault();
    if (followDesktopResourceLink(event.url)) return;
    try {
      const target = new URL(event.url);
      if (target.protocol === 'http:' || target.protocol === 'https:') {
        void shell.openExternal(target.toString());
      }
    } catch {
      // The denied navigation is intentionally ignored.
    }
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (followDesktopResourceLink(url)) return { action: 'deny' };
    try {
      const target = new URL(url);
      if (target.protocol === 'http:' || target.protocol === 'https:') {
        void shell.openExternal(target.toString());
      }
    } catch {
      // The denied popup is intentionally ignored.
    }
    return { action: 'deny' };
  });
  mainWindow = window;
  saveWindowStateImmediately = trackWindowState(window, windowStateFile);
  if (savedBounds?.maximized) window.maximize();
  window.on('closed', () => {
    if (mainWindow === window) {
      documentChangeController?.abort();
      mainWindow = null;
      saveWindowStateImmediately = undefined;
    }
  });
  if (process.env.ELECTRON_RENDERER_URL) {
    void window.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void window.loadFile(join(bundleDirectory, '../renderer/index.html'));
  }
  return window;
}

function ensureWindow(): Promise<BrowserWindow> {
  if (mainWindow && !mainWindow.isDestroyed()) return Promise.resolve(mainWindow);
  if (mainWindowCreation) return mainWindowCreation;
  mainWindowCreation = createWindow().finally(() => {
    mainWindowCreation = null;
  });
  return mainWindowCreation;
}

function focusWindow(window: BrowserWindow): void {
  if (window.isMinimized()) window.restore();
  window.show();
  if (process.platform === 'darwin') app.focus({ steal: true });
  window.focus();
}

function sendDeepLink(window: BrowserWindow, target: DesktopDeepLinkTarget): void {
  window.webContents.send('resource:open-deep-link', target.kind, target.identifier);
}

async function activateDesktopWindow(): Promise<void> {
  const window = await ensureWindow();
  focusWindow(window);
}

async function openDeepLink(target: DesktopDeepLinkTarget): Promise<void> {
  pendingDeepLink = target;
  if (!app.isReady()) return;
  const window = await ensureWindow();
  focusWindow(window);
  await new Promise<void>((resolve) => {
    const deliver = (): void => {
      const current = pendingDeepLink;
      pendingDeepLink = null;
      if (current) sendDeepLink(window, current);
      resolve();
    };
    if (window.webContents.isLoadingMainFrame()) {
      window.webContents.once('did-finish-load', deliver);
    } else {
      deliver();
    }
  });
}

function deepLinkFromArgs(argv: string[]): DesktopDeepLinkTarget | null {
  for (const arg of argv) {
    const target = parseDesktopDeepLink(arg);
    if (target) return target;
  }
  return null;
}

function registerDesktopProtocol(): void {
  const registered = process.defaultApp && process.argv[1]
    ? app.setAsDefaultProtocolClient(
        WORKING_MEMORY_PROTOCOL,
        process.execPath,
        [resolve(process.argv[1])],
      )
    : app.setAsDefaultProtocolClient(WORKING_MEMORY_PROTOCOL);
  if (!registered) {
    console.error(`[desktop] Unable to register ${WORKING_MEMORY_PROTOCOL}:// links`);
  }
}

// Share the native storage identity without merging development and installed UI profiles.
const originalUserData = app.getPath('userData');
app.setName('Working Memory');
app.setPath('userData', originalUserData);

const connectorIndex = process.argv.indexOf('--mcp-stdio');
if (process.platform === 'darwin' && (process.argv.includes('--embedding-service') || connectorIndex !== -1)) {
  registerHeadlessDesktopActivation(app,
    url => launchDesktopApplication(dirname(dirname(dirname(process.execPath))), app.getAppPath(), url),
    error => {
      console.error('[desktop] Unable to open the desktop from a background process:', error);
      dialog.showErrorBox('Working Memory could not open',
        `Unable to start the desktop app. ${error instanceof Error ? error.message : String(error)}`);
    });
}
if (process.argv.includes('--embedding-service')) {
  app.dock?.hide();
  const homeIndex = process.argv.indexOf('--embedding-service-home');
  const home = homeIndex === -1 ? undefined : process.argv[homeIndex + 1];
  void app.whenReady().then(async () => {
    if (!home) throw new Error('Pass --embedding-service-home with the installed service data directory.');
    const name = process.platform === 'win32' ? 'wm-embeddings.exe' : 'wm-embeddings';
    const packagedHelper = join(process.resourcesPath, 'embeddings', name);
    const helper = existsSync(packagedHelper) ? packagedHelper
      : join(app.getAppPath(), 'build', 'embeddings', 'wm-embeddings', name);
    const service = await startEmbeddingHostService(home, helper, `${desktopVersion()}@${__WM_BUILD_TIMESTAMP__}`);
    const stop = () => { void service.close().finally(() => app.exit(0)); };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  }).catch(error => {
    console.error('[embeddings] Host inference service startup failed:', error);
    if (home) {
      try { appendEmbeddingServiceLog(home, `Host service startup failed: ${error instanceof Error ? error.message : String(error)}`); }
      catch (logError) { console.error('[embeddings] Startup error could not be logged:', logError); }
    }
    app.exit(1);
  });
} else if (connectorIndex !== -1) {
  console.log = (...args: unknown[]) => console.error(...args);
  app.dock?.hide();
  void app.whenReady().then(async () => {
    const mcpUrl = process.argv[connectorIndex + 1];
    if (!mcpUrl) throw new Error('Pass the loopback instance /mcp URL after --mcp-stdio.');
    const connector = new InstanceMcpConnector({
      mcpUrl,
      credentials: new NativeInstanceCredentialVault(safeStorage, process.platform, join(
        process.platform === 'win32' ? app.getPath('userData') : join(app.getPath('appData'), 'Working Memory'),
        'mcp-client-sign-in',
      )),
    });
    process.stdin.once('end', () => { void connector.close().finally(() => app.exit(0)); });
    process.once('SIGTERM', () => { void connector.close().finally(() => app.exit(0)); });
    await connector.start();
  }).catch(error => {
    console.error('[working-memory-connector]', error instanceof Error ? error.message : 'Startup failed.');
    app.exit(1);
  });
} else {
try {
  const migrated = migrateLegacyUserData(
    app.getPath('userData'),
    join(app.getPath('appData'), LEGACY_USER_DATA_NAME),
  );
  if (migrated.length) console.log(`[desktop] Migrated legacy settings: ${migrated.join(', ')}`);
} catch (error) {
  console.error('[desktop] Legacy settings migration failed:', error);
}

const ownsSingleInstanceLock = app.requestSingleInstanceLock({ refreshDesktop: true });

if (!ownsSingleInstanceLock) {
  app.exit(0);
} else {
  app.on('open-url', (event, rawUrl) => {
    event.preventDefault();
    const target = parseDesktopDeepLink(rawUrl);
    if (target) void openDeepLink(target).catch((error) => {
      console.error('[desktop] Unable to open protocol link:', error);
    });
  });

  app.on('second-instance', (_event, argv) => {
    if (argv.includes('--refresh-desktop')) {
      restartInstalledDesktop();
      return;
    }
    const target = deepLinkFromArgs(argv);
    if (target) {
      void openDeepLink(target).catch((error) => {
        console.error('[desktop] Unable to open second-instance link:', error);
      });
      return;
    }
    const existingWindow = mainWindow ?? BrowserWindow.getAllWindows()[0];
    if (existingWindow) {
      focusWindow(existingWindow);
    } else if (app.isReady()) {
      void ensureWindow().then(focusWindow);
    }
  });

  desktopStartup = app.whenReady().then(async () => {
    registerDesktopProtocol();
    configFile = join(app.getPath('userData'), 'config.json');
    credentialVault = new DesktopCredentialVault(
      safeStorage,
      process.platform,
      join(app.getPath('userData'), 'credential-vault.key'),
    );
    publicFeedbackConfig = new PublicFeedbackConfigStore(join(app.getPath('userData'), 'public-feedback.json'), credentialVault);
    feedbackSender = new FeedbackSender(async (id) => {
      const sessionReport = sessionBugReports.feedbackSource(id);
      if (sessionReport) return sessionReport;
      const backendReport = backendBugReports.feedbackSource(id);
      if (backendReport) return backendReport;
      const client = controlPlane();
      const environment = environmentManager.currentEnvironment;
      if (!environment) throw new Error('No Working Memory environment is selected.');
      const sourceUrl = environment.mcpUrl;
      const [[topic], ping] = await Promise.all([client.topicRead({ id }), client.callTool('wm-ping', {})]);
      if (!topic) throw new Error('The feedback topic was not found.');
      if (!ping.ok) throw new Error(`Unable to read the selected backend version: ${ping.error ?? 'Backend unavailable.'}`);
      const result = ping.result;
      if (!result || typeof result !== 'object' || !('version' in result)
        || typeof result.version !== 'string' || !result.version.trim()) {
        throw new Error('The selected backend did not report its version.');
      }
      return {
        topic, sourceUrl, fetcher: client.fetch.bind(client),
        context: { desktop: { version: desktopVersion(), build: __WM_BUILD_TIMESTAMP__ }, backend: { version: result.version } },
      };
    }, operation => {
      if (!publicFeedbackConfig) throw new Error('Feedback is not initialized.');
      return operation === 'prepare' ? publicFeedbackConfig.readForNewReport() : publicFeedbackConfig.read();
    });
    try {
      const storedConfig = await readStoredConfig(configFile);
      const migratedConfig = credentialVault.migrate(storedConfig);
      if (migratedConfig !== storedConfig) {
        await writeStoredConfig(configFile, migratedConfig);
      }
    } catch (error) {
      credentialMigrationError = `The existing API key could not be migrated. Re-enter it in Settings. ${
        error instanceof Error ? error.message : String(error)
      }`;
      console.error('[desktop] Credential migration failed:', error);
    }
    environmentFile = join(app.getPath('userData'), 'environment.json');
    windowStateFile = join(app.getPath('userData'), 'window-state.json');
    await environmentManager.initialize();
    await initializeUpdates();
    containerProvider = await readContainerProvider(join(app.getPath('userData'), 'container-provider.json'));
    dockerContainers = createContainerService();
    dataTier = createDataTierManager();
    dataTierLaunch = startDataTierOnLaunch();
    desktopLinkBridge = new DesktopLinkBridge(
      openDeepLink,
      undefined,
      activateDesktopWindow,
    );
    try {
      await desktopLinkBridge.start();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[desktop] Unable to start Agent Window link bridge:', error);
      dialog.showErrorBox(
        'Working Memory link bridge unavailable',
        `Links from the VS Code Agents window will not open: ${message}`,
      );
    }
    registerIpc();
    protocol.handle('working-memory-attachment', async request => {
      const environment = environmentManager.currentEnvironment;
      if (!environment) return new Response('Select a Working Memory instance first.', { status: 401 });
      return serveInstanceAttachment(request, environment, controlPlane());
    });
    await ensureWindow();
    const initialDeepLink = deepLinkFromArgs(process.argv);
    if (initialDeepLink) {
      void openDeepLink(initialDeepLink).catch((error) => {
        console.error('[desktop] Unable to open initial link:', error);
      });
    }
    app.on('activate', () => {
      const existingWindow = mainWindow ?? BrowserWindow.getAllWindows()[0];
      if (existingWindow) focusWindow(existingWindow);
      else void ensureWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', (event) => {
    instanceMonitor?.stop();
    saveWindowStateImmediately?.();
    void gracefulShutdown(event);
  });
}
}