import { contextBridge, ipcRenderer } from 'electron';
import type { DesktopApi, SaveConfigInput } from '../shared/contracts';
import { toIpcPayload } from './ipcPayload';

function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  return ipcRenderer.invoke(channel, ...args.map(toIpcPayload)) as Promise<T>;
}

const api: DesktopApi = {
  flowOperation: operation => invoke('flows:operation', operation),
  deleteFlow: (id, revision) => invoke('flows:delete', id, revision),
  stageRunner: (id, version) => invoke('flows:stage', id, version),
  buildAndPublishRunner: (id, version) => invoke('flows:build-publish', id, version),
  testRunner: (id, version, input) => invoke('flows:test', id, version, input),
  flowRuntime: () => invoke('flows:runtime'),
  processFlowStage: (flowId, stageId) => invoke('flows:process', flowId, stageId),
  listFlowConnections: () => invoke('flows:connections'),
  listRunnerConnections: () => invoke('flows:runner-connections'),
  readConnectionSettings: id => invoke('flows:connection-settings', id),
  provisionWorkingMemoryConnection: renew => invoke('flows:provision-working-memory', renew ?? false),
  saveWorkingMemoryConnection: input => invoke('flows:save-working-memory', input),
  connectFlowAccount: setup => invoke('flows:connect', setup),
  disconnectFlowAccount: id => invoke('flows:disconnect', id),
  createFlowConnection: () => invoke('flows:create-connection'),
  saveFlowConnection: input => invoke('flows:save-connection', input),
  importGoogleFlowClient: id => invoke('flows:import-google-client', id),
  getEmbeddingDashboard: () => invoke('embeddings:dashboard'),
  getEmbeddingDiagnostics: () => invoke('embeddings:diagnostics'),
  setEmbeddingAction: action => invoke('embeddings:action', action),
  setEmbeddingRetention: minutes => invoke('embeddings:retention', minutes),
  getRelatedTopics: id => invoke('embeddings:related', id),
  suggestTopicPlacement: id => invoke('topic:suggest-placement', id),
  refreshPlacementCard: (id, version, choice) => invoke('topic:refresh-placement-card', id, version, choice),
  applyTopicPlacement: input => invoke('topic:apply-placement', input),
  getDesktopBuildInfo: () => invoke('desktop:build-info'),
  getInstanceIdentity: () => invoke('instance:identity'),
  signInInstance: (input) => invoke('instance:sign-in', input),
  signOutInstance: () => invoke('instance:sign-out'),
  getInstanceAccess: () => invoke('instance:access'),
  reviewInstanceAccess: (input) => invoke('instance:review-access', input),
  getSessionDiagnostics: (before) => invoke('instance:sessions', before),
  getInstanceDiagnostics: () => invoke('instance:diagnostics'),
  getToolQueue: () => invoke('instance:tool-queue'),
  updateToolQueueSettings: (update, mcpUrl) => invoke('instance:queue-settings', { update, mcpUrl }),
  inspectQueuedRequest: (requestId, mcpUrl) => invoke('instance:queued-request', { requestId, mcpUrl }),
  recoverInstanceHeap: (mcpUrl) => invoke('instance:recover-heap', { mcpUrl }),
  updateSessionPolicy: (policy, mcpUrl) => invoke('instance:session-policy', { policy, mcpUrl }),
  onInstanceAuthenticationChanged: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, event: Parameters<typeof listener>[0]) => listener(event);
    ipcRenderer.on('instance:authentication-changed', handler);
    return () => ipcRenderer.removeListener('instance:authentication-changed', handler);
  },
  getInstanceFeatures: () => invoke('instance:features'),
  getObservability: () => invoke('instance:observability'),
  openObservability: (source) => invoke('instance:open-observability', source),
  setInstanceFeatures: (input) => invoke('instance:set-features', input),
  signInHostScripts: (input) => invoke('host-scripts:sign-in', input),
  setInstancePasswordHint: (hint) => invoke('host-scripts:password-hint', hint),
  signOutHostScripts: () => invoke('host-scripts:sign-out'),
  getHostScripts: () => invoke('host-scripts:get'),
  getHostScript: (id) => invoke('host-scripts:detail', id),
  saveHostScriptVersion: (id, definition) => invoke('host-scripts:save-version', id, definition),
  publishHostScriptVersion: (id, version, expectedPublishedHash) => invoke('host-scripts:publish', id, version, expectedPublishedHash),
  registerHostScript: (input) => invoke('host-scripts:register', input),
  createHostScript: () => invoke('host-scripts:create'),
  grantHostScript: (input) => invoke('host-scripts:grant', input),
  revokeHostScript: (id, grant) => invoke('host-scripts:revoke', id, grant),
  testHostScript: (id, version, parameters) => invoke('host-scripts:test', id, version, parameters),
  getHostScriptJob: (id) => invoke('host-scripts:job', id),
  processNextHostScript: () => invoke('host-scripts:next'),
  stopHostScript: () => invoke('host-scripts:stop'),
  getHostTasks: () => invoke('host-tasks:get'),
  provisionHostTaskAdmin: () => invoke('host-tasks:provision-admin'),
  exportHostTaskApp: (input) => invoke('host-tasks:export-app', input),
  revokeHostTaskApp: (id) => invoke('host-tasks:revoke-app', id),
  approveHostTaskGrant: (input) => invoke('host-tasks:approve', input),
  revokeHostTaskGrant: (id) => invoke('host-tasks:revoke', id),
  denyHostTaskJob: (id) => invoke('host-tasks:deny', id),
  prepareFeedback: (id, requestId) => invoke('feedback:prepare', id, requestId),
  sendFeedback: (id, requestId) => invoke('feedback:send', id, requestId),
  getPublicFeedbackSettings: () => invoke('feedback:public-settings'),
  connectPublicFeedback: () => invoke('feedback:public-connect'),
  clearPublicFeedbackSettings: () => invoke('feedback:public-clear'),
  createChatBugReport: (input) => invoke('chat:report-bug', input),
  createSearchBugReport: (input) => invoke('search:report-bug', input),
  createFeatureBugReport: (input) => invoke('features:report-bug', input),
  createBackendBugReport: (input) => invoke('backend:report-bug', input),
  captureSessionBugReport: (input) => invoke('session:report-bug-capture', input),
  describeSessionBugReport: (id, description) => invoke('session:report-bug-describe', id, description),
  startDocumentChanges: () => invoke('documents:watch'),
  onDocumentChanges: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, event: Parameters<typeof listener>[0]) => listener(event);
    ipcRenderer.on('documents:changed', handler);
    return () => ipcRenderer.removeListener('documents:changed', handler);
  },
  listContainerApps: () => invoke('container:list'),
  mountContainerAppSurface: (id, surfaceId, bounds) => invoke('container:mount-surface', id, surfaceId, bounds),
  resizeContainerAppSurface: (surfaceId, bounds) => invoke('container:resize-surface', surfaceId, bounds),
  setContainerAppSurfaceVisible: (surfaceId, visible) => invoke('container:surface-visible', surfaceId, visible),
  closeContainerAppSurface: (surfaceId) => invoke('container:close-surface', surfaceId),
  discoverEnvironments: () => invoke('environment:discover'),
  switchEnvironment: (mcpUrl) => invoke('environment:switch', mcpUrl),
  listInstances: () => invoke('instances:list'),
  recoverInstances: () => invoke('instances:recover'),
  getContainerProvider: () => invoke('container-provider:get'),
  setContainerProvider: (provider) => invoke('container-provider:set', provider),
  createInstance: (name) => invoke('instances:create', name),
  startInstance: (port) => invoke('instances:start', port),
  stopInstance: (port) => invoke('instances:stop', port),
  upgradeInstance: (port) => invoke('instances:upgrade', port),
  setBackendUpdateChannel: (channel) => invoke('instances:set-channel', channel),
  getDesktopUpdate: () => invoke('updates:get'),
  setDesktopUpdateChannel: (channel) => invoke('updates:set-channel', channel),
  checkDesktopUpdate: () => invoke('updates:check'),
  downloadDesktopUpdate: () => invoke('updates:download'),
  installDesktopUpdate: () => invoke('updates:install'),
  onDesktopUpdate: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, state: Parameters<typeof listener>[0]) => listener(state);
    ipcRenderer.on('updates:state', handler);
    return () => ipcRenderer.removeListener('updates:state', handler);
  },
  renameInstance: (port, name) => invoke('instances:rename', port, name),
  backupInstance: (port) => invoke('instances:backup', port),
  getActivePanel: () => invoke('active:get'),
  reorderWorkstreams: (updates) => invoke('active:reorder', updates),
  getConfig: () => invoke('config:get'),
  getBackendHealth: () => invoke('backend:health'),
  getOpenAiHealth: () => invoke('config:health'),
  saveConfig: (input: SaveConfigInput) => invoke('config:save', input),
  testConnection: (input: SaveConfigInput) => invoke('config:test', input),
  testModelProfile: (input) => invoke('config:test-profile', input),
  listCopilotModels: () => invoke('config:copilot-models'),
  sendChat: (message, context, images) => invoke('chat:send', message, context, images),
  autocompleteTopic: (input) => invoke('topic:autocomplete', input),
  searchDocuments: (query, options) => invoke('search:documents', query, options),
  cancelDocumentSearch: requestId => invoke('search:cancel', requestId),
  onDocumentSearchTrace: listener => {
    const handler = (_event: Electron.IpcRendererEvent, event: Parameters<typeof listener>[0]) => listener(event);
    ipcRenderer.on('search:trace', handler);
    return () => ipcRenderer.removeListener('search:trace', handler);
  },
  onDocumentSearchResults: listener => {
    const handler = (_event: Electron.IpcRendererEvent, event: Parameters<typeof listener>[0]) => listener(event);
    ipcRenderer.on('search:results', handler);
    return () => ipcRenderer.removeListener('search:results', handler);
  },
  listSearchWorkstreams: () => invoke('search:workstreams'),
  addSearchTopicToWorkstream: (topicId, workstreamId) => invoke('search:add-topic', topicId, workstreamId),
  resolveChatConfirmation: (id, confirmed, context) => invoke('chat:confirm', id, confirmed, context),
  getChatHistory: (input = {}) => invoke('chat:history', input),
  getChatJournal: (id) => invoke('chat:journal', id),
  recoverChatRun: (id, action) => invoke('chat:recover', { id, action }),
  openWorkstream: (query: string) => invoke('workstream:open', query),
  openResource: (kind, identifier) => invoke('resource:open', kind, identifier),
  onOpenResource: (listener) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      kind: Parameters<typeof listener>[0],
      identifier: string,
    ) => listener(kind, identifier);
    ipcRenderer.on('resource:open-deep-link', handler);
    return () => ipcRenderer.removeListener('resource:open-deep-link', handler);
  },
  prepareResourceDrag: (openUri, label) => invoke('resource:prepare-drag', openUri, label),
  startResourceDrag: (prepared) => ipcRenderer.send('resource:start-drag', toIpcPayload(prepared)),
  onResourceDragResult: (listener) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      result: Parameters<typeof listener>[0],
    ) => listener(result);
    ipcRenderer.on('resource:drag-result', handler);
    return () => ipcRenderer.removeListener('resource:drag-result', handler);
  },
  saveWorkstream: (identifier, patch) => invoke('workstream:save', identifier, patch),
  saveTopic: (identifier, patch) => invoke('topic:save', identifier, patch),
  listTopicTypes: () => invoke('topic:list-types'),
  createWorkstream: (title) => invoke('workstream:create', title),
  createTopic: (input) => invoke('topic:create', input),
  reparentTopic: (id, parent) => invoke('topic:reparent', id, parent),
  uploadAttachment: (file) => invoke('attachment:upload', file),
  togglePin: (workstream, topic) => invoke('topic:toggle-pin', workstream, topic),
  getAgentMessages: (input) => invoke('agent-message:list', input),
  recordAgentMessageDecision: (id, decision) => invoke('agent-message:record-decision', id, decision),
  setAgentMessageStatus: (id, status) => invoke('agent-message:set-status', id, status),
  snoozeAgentMessage: (id, dueAt) => invoke('agent-message:snooze', id, dueAt),
  invokeAction: (workstream, command, args) => invoke('action:invoke', workstream, command, args),
  runContainerApp: (id) => invoke('container:run', id),
  inspectContainerApp: (id) => invoke('container:inspect', id),
  recoverContainerApp: (id) => invoke('container:recover', id),
  stopContainerApp: (id) => invoke('container:stop', id),
  openContainerApp: (id) => invoke('container:open', id),
  getAppMcpStatus: (id) => invoke('app-mcp:status', id),
  connectAppMcp: (id) => invoke('app-mcp:connect', id),
  disconnectAppMcp: (id) => invoke('app-mcp:disconnect', id),
  listAppMcpTools: (id) => invoke('app-mcp:list-tools', id),
  callAppMcpTool: (id, name, args) => invoke('app-mcp:call-tool', id, name, args),
  getAppResourceContract: (id) => invoke('app-mcp:contract', id),
  restartDesktop: () => ipcRenderer.send('app:restart'),
  openExternal: (url) => invoke('external:open', url),
  openImage: (source) => invoke('image:open', source),
};

contextBridge.exposeInMainWorld('workingMemory', api);