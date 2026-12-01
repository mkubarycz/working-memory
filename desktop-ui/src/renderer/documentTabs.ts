import type { DocumentVM, HostTaskVM, HostTaskCreateVM, SettingsVM } from './documents/types';
import type { PanelData } from '../../../shared/panelData';
import { topicBacklogDocument } from './topicBacklog';
import { normalizeScopeKind } from './scopeIdentity';
import { desktopDeepLink } from '../shared/deepLink';

export interface DocumentTabsState {
  tabs: DocumentVM[];
  selectedKey: string | null;
  previewKey?: string | null;
  pinnedKeys?: string[];
  /** Session-only, least to most recently viewed; each open key appears at most once. */
  selectionHistory?: string[];
}

export interface PersistedDocumentTabs {
  version: 1;
  tabs: Array<{ kind: string; identifier: string; pinned?: boolean }>;
  selectedKey: string | null;
}

const MAX_PERSISTED_TABS = 50;
const PERMANENT_TAB_KINDS = new Set(['settings', 'search', 'topic-backlog', 'container-app', 'host-task', 'host-task-create', 'flow', 'connection']);

export function searchDocument(): DocumentVM {
  return { kind: 'search', id: 'document-search', title: 'Search' };
}

export function settingsDocument(): SettingsVM {
  return { kind: 'settings', id: 'desktop-settings', title: 'Settings' };
}

export function restoreLocalDocumentTab(
  reference: PersistedDocumentTabs['tabs'][number],
  panel: PanelData | null,
  hostTasksEnabled: boolean,
  searchEnabled = false,
): DocumentVM | null {
  if (reference.kind === 'settings' && reference.identifier === 'desktop-settings') return settingsDocument();
  if (reference.kind === 'search' && reference.identifier === 'document-search' && searchEnabled) return searchDocument();
  if (reference.kind === 'topic-backlog' && reference.identifier === 'open-topic-backlog') return topicBacklogDocument(panel);
  if (reference.kind === 'host-task-create' && reference.identifier === 'new-host-task' && hostTasksEnabled) {
    return newHostTaskDocument();
  }
  return null;
}

export function hostTaskDocument(task: { id: string; name: string; draftName?: string }): HostTaskVM {
  return { kind: 'host-task', id: task.id, title: task.draftName ?? task.name };
}

export function newHostTaskDocument(): HostTaskCreateVM {
  return { kind: 'host-task-create', id: 'new-host-task', title: 'Add host task' };
}

export function documentTabTooltip(document: DocumentVM, preview = false): string {
  const title = preview
    ? `${document.title} — Preview (double-click to keep open)`
    : document.title;
  return document.kind === 'topic' && document.id
    ? `${title}\n${desktopDeepLink('topic', document.id)}`
    : title;
}

export function documentTabIcon(document: DocumentVM): string {
  switch (document.kind) {
    case 'workstream': return 'briefcase';
    case 'topic': return ('typeMeta' in document ? document.typeMeta?.icon : undefined) ?? 'symbol-misc';
    case 'topic-create': return 'add';
    case 'topic-backlog': return 'inbox';
    case 'container-app': return 'server-environment';
    case 'settings': return 'gear';
    case 'search': return 'search';
    case 'host-task': return 'checklist';
    case 'flow': return 'type-hierarchy';
    case 'connection': return 'plug';
    case 'host-task-create': return 'add';
    default: return 'file';
  }
}

export function createDocumentOpenGuard() {
  let revision = 0;
  return {
    invalidate() { revision++; },
    capture() {
      const current = revision;
      return () => current === revision;
    },
  };
}

function documentRouteKind(kind: string): string {
  const normalized = normalizeScopeKind(kind);
  if (normalized === 'agentmessage') return 'agent-message';
  if (normalized === 'flow' || normalized === 'connection') return normalized;
  return normalized === 'runner' ? 'host-task' : kind;
}

function canonicalSelectedKey(key: string | null): string | null {
  if (!key) return key;
  const separator = key.indexOf(':');
  return separator < 0 ? key : `${documentRouteKind(key.slice(0, separator))}${key.slice(separator)}`;
}

export function selectedTabScrollLeft(
  scrollLeft: number,
  viewportWidth: number,
  tabLeft: number,
  tabWidth: number,
): number {
  if (tabLeft < scrollLeft) return tabLeft;
  if (tabLeft + tabWidth > scrollLeft + viewportWidth) {
    return Math.max(0, tabLeft + tabWidth - viewportWidth);
  }
  return scrollLeft;
}

export function keepSelectedTabVisible(node: HTMLElement, selected: boolean) {
  let frame = 0;
  const reveal = () => {
    cancelAnimationFrame(frame);
    if (!selected) return;
    frame = requestAnimationFrame(() => {
      const strip = node.parentElement;
      if (!selected || !strip) return;
      const tabLeft = node.getBoundingClientRect().left
        - strip.getBoundingClientRect().left + strip.scrollLeft;
      strip.scrollLeft = selectedTabScrollLeft(
        strip.scrollLeft, strip.clientWidth, tabLeft, node.offsetWidth,
      );
    });
  };
  const observer = new ResizeObserver(reveal);
  const mutations = new MutationObserver(reveal);
  observer.observe(node);
  if (node.parentElement) {
    observer.observe(node.parentElement);
    mutations.observe(node.parentElement, { childList: true });
  }
  reveal();
  return {
    update(value: boolean) {
      selected = value;
      reveal();
    },
    destroy() {
      observer.disconnect();
      mutations.disconnect();
      cancelAnimationFrame(frame);
    },
  };
}

export function documentTabKey(document: DocumentVM): string {
  const identifier = document.id ?? ('id' in document ? document.id : undefined) ?? document.title;
  return `${documentRouteKind(document.kind)}:${identifier}`;
}

export function documentTabResourceUri(document: DocumentVM): string | null {
  if (!document.id) return null;
  const kind = normalizeScopeKind(document.kind);
  const route = kind === 'topic' || kind === 'workstream' || kind === 'document' ? kind
    : kind === 'agentmessage' ? 'agent-message'
      : kind === 'topictype' ? 'topic-type'
        : 'spec' in document ? 'document' : null;
  return route ? `working-memory:/${route}/${encodeURIComponent(document.id)}.working-memory` : null;
}

export function documentTabDropIndex(
  bounds: Array<{ left: number; width: number }>,
  pointerX: number,
): number {
  const index = bounds.findIndex(({ left, width }) => pointerX < left + width / 2);
  return index < 0 ? bounds.length : index;
}

export function reorderDocumentTab(state: DocumentTabsState, key: string, targetIndex: number): DocumentTabsState {
  const sourceIndex = state.tabs.findIndex(document => documentTabKey(document) === key);
  if (sourceIndex < 0 || !Number.isInteger(targetIndex)) return state;
  const boundary = documentTabReorderBoundary(state, key, targetIndex);
  const insertionIndex = sourceIndex < boundary ? boundary - 1 : boundary;
  if (sourceIndex === insertionIndex) return state;
  const tabs = [...state.tabs];
  const [document] = tabs.splice(sourceIndex, 1);
  tabs.splice(insertionIndex, 0, document);
  return { ...state, tabs };
}

export function documentTabReorderBoundary(state: DocumentTabsState, key: string, targetIndex: number): number {
  const pinned = new Set(state.pinnedKeys);
  const count = state.tabs.filter(tab => pinned.has(documentTabKey(tab))).length;
  return pinned.has(key)
    ? Math.max(0, Math.min(targetIndex, count))
    : Math.max(count, Math.min(targetIndex, state.tabs.length));
}

export function setDocumentTabPinned(state: DocumentTabsState, key: string, pinned: boolean): DocumentTabsState {
  const document = state.tabs.find(tab => documentTabKey(tab) === key);
  if (!document || !!state.pinnedKeys?.includes(key) === pinned) return state;
  const pinnedKeys = (state.pinnedKeys ?? []).filter(candidate => candidate !== key);
  const tabs = state.tabs.filter(tab => documentTabKey(tab) !== key);
  const boundary = tabs.filter(tab => pinnedKeys.includes(documentTabKey(tab))).length;
  tabs.splice(boundary, 0, document);
  if (pinned) pinnedKeys.push(key);
  return { ...state, tabs, pinnedKeys, previewKey: pinned && state.previewKey === key ? null : state.previewKey };
}

export function serializeDocumentTabs(state: DocumentTabsState): string {
  const tabs = state.tabs.filter((document) => documentTabKey(document) !== state.previewKey)
    .slice(0, MAX_PERSISTED_TABS);
  return JSON.stringify({
    version: 1,
    tabs: tabs.map((document) => ({
      kind: documentRouteKind(document.kind),
      identifier: document.id ?? ('id' in document ? document.id : undefined) ?? document.title,
      ...(state.pinnedKeys?.includes(documentTabKey(document)) ? { pinned: true } : {}),
    })),
    selectedKey: tabs.some((document) => documentTabKey(document) === canonicalSelectedKey(state.selectedKey))
      ? canonicalSelectedKey(state.selectedKey) : tabs[0] ? documentTabKey(tabs[0]) : null,
  } satisfies PersistedDocumentTabs);
}

export function parseDocumentTabs(value: string | null): PersistedDocumentTabs | null {
  if (!value) return null;
  try {
    const candidate = JSON.parse(value) as Partial<PersistedDocumentTabs>;
    if (
      candidate.version !== 1
      || !Array.isArray(candidate.tabs)
      || candidate.tabs.length > MAX_PERSISTED_TABS
      || (candidate.selectedKey !== null && typeof candidate.selectedKey !== 'string')
    ) return null;
    const tabs: PersistedDocumentTabs['tabs'] = [];
    for (const tab of candidate.tabs) {
      if (
        !tab
        || typeof tab !== 'object'
        || typeof tab.kind !== 'string'
        || !tab.kind.trim()
        || typeof tab.identifier !== 'string'
        || !tab.identifier.trim()
        || (tab.pinned !== undefined && typeof tab.pinned !== 'boolean')
      ) return null;
      tabs.push({
        kind: documentRouteKind(tab.kind), identifier: tab.identifier,
        ...(tab.pinned ? { pinned: true } : {}),
      });
    }
    return { version: 1, tabs, selectedKey: canonicalSelectedKey(candidate.selectedKey) };
  } catch {
    return null;
  }
}

export function promoteDocumentTab(state: DocumentTabsState, key: string | null): DocumentTabsState {
  return key && state.previewKey === key ? { ...state, previewKey: null } : state;
}

function selectionHistory(state: DocumentTabsState): string[] {
  const openKeys = new Set(state.tabs.map(documentTabKey));
  const history = [...(state.selectionHistory ?? []), ...(state.selectedKey ? [state.selectedKey] : [])];
  return history.filter((key, index) => openKeys.has(key) && history.lastIndexOf(key) === index);
}

export function selectDocumentTab(state: DocumentTabsState, key: string): DocumentTabsState {
  if (!state.tabs.some(tab => documentTabKey(tab) === key)) return state;
  return {
    ...state,
    selectedKey: key,
    selectionHistory: [...selectionHistory(state).filter(candidate => candidate !== key), key],
  };
}

function selectedState(state: DocumentTabsState, next: DocumentTabsState): DocumentTabsState {
  if (next.pinnedKeys) {
    const pinned = new Set(next.pinnedKeys);
    const pinnedTabs = next.tabs.filter(tab => pinned.has(documentTabKey(tab)));
    next = {
      ...next,
      tabs: [...pinnedTabs, ...next.tabs.filter(tab => !pinned.has(documentTabKey(tab)))],
      pinnedKeys: pinnedTabs.map(documentTabKey),
      previewKey: next.previewKey && pinned.has(next.previewKey) ? null : next.previewKey,
    };
  }
  const withHistory = { ...next, selectionHistory: selectionHistory(state) };
  return next.selectedKey
    ? selectDocumentTab(withHistory, next.selectedKey)
    : { ...withHistory, selectionHistory: [] };
}

export function promoteOnDocumentInput(node: HTMLElement, promote: () => void) {
  const events = ['beforeinput', 'input', 'change'];
  for (const event of events) node.addEventListener(event, promote, true);
  return {
    destroy() {
      for (const event of events) node.removeEventListener(event, promote, true);
    },
  };
}

export function openDocumentTab(
  state: DocumentTabsState,
  document: DocumentVM,
  preview = true,
): DocumentTabsState {
  if (PERMANENT_TAB_KINDS.has(document.kind)) preview = false;
  const key = documentTabKey(document);
  const index = state.tabs.findIndex((tab) => documentTabKey(tab) === key);
  if (index >= 0) {
    return selectedState(state, {
      ...state,
      tabs: state.tabs.map((tab, candidate) => candidate === index ? document : tab),
      selectedKey: key,
      previewKey: !preview && state.previewKey === key ? null : state.previewKey,
    });
  }
  const previewIndex = state.tabs.findIndex((tab) => documentTabKey(tab) === state.previewKey);
  const boundary = state.tabs.filter(tab => state.pinnedKeys?.includes(documentTabKey(tab))).length;
  const selectedIndex = state.tabs.findIndex(tab => documentTabKey(tab) === state.selectedKey);
  const insertionIndex = Math.max(boundary, selectedIndex + 1);
  return selectedState(state, {
    ...state,
    tabs: preview && previewIndex >= 0
      ? state.tabs.map((tab, candidate) => candidate === previewIndex ? document : tab)
      : [...state.tabs.slice(0, insertionIndex), document, ...state.tabs.slice(insertionIndex)],
    selectedKey: key,
    previewKey: preview ? key : state.previewKey,
  });
}

export function replaceSelectedTab(state: DocumentTabsState, document: DocumentVM): DocumentTabsState {
  if (!state.selectedKey) return openDocumentTab(state, document);
  const index = state.tabs.findIndex((tab) => documentTabKey(tab) === state.selectedKey);
  if (index < 0) return openDocumentTab(state, document);
  return updateDocumentTab(state, state.selectedKey, document);
}

export function updateDocumentTab(
  state: DocumentTabsState,
  key: string,
  document: DocumentVM,
): DocumentTabsState {
  const index = state.tabs.findIndex((tab) => documentTabKey(tab) === key);
  if (index < 0) return state;
  const nextKey = documentTabKey(document);
  const replacementKey = state.pinnedKeys?.includes(nextKey) ? nextKey : key;
  const next = {
    ...state,
    tabs: state.tabs
      .filter(tab => documentTabKey(tab) === replacementKey
        || (documentTabKey(tab) !== key && documentTabKey(tab) !== nextKey))
      .map(tab => documentTabKey(tab) === replacementKey ? document : tab),
    selectedKey: state.selectedKey === key ? nextKey : state.selectedKey,
    selectionHistory: selectionHistory(state).map(candidate => candidate === key ? nextKey : candidate),
    ...(state.pinnedKeys ? {
      pinnedKeys: state.pinnedKeys.map(candidate => candidate === key ? nextKey : candidate),
    } : {}),
    previewKey: state.previewKey === key
      ? state.tabs.some((tab, candidate) => candidate !== index && documentTabKey(tab) === nextKey)
        ? null : nextKey
      : state.previewKey === nextKey ? null : state.previewKey,
  };
  return selectedState(next, next);
}

export function closeDocumentTab(state: DocumentTabsState, key: string): DocumentTabsState {
  const index = state.tabs.findIndex((tab) => documentTabKey(tab) === key);
  if (index < 0) return state;
  const tabs = state.tabs.filter((tab) => documentTabKey(tab) !== key);
  const previewKey = state.previewKey === key ? null : state.previewKey;
  const history = selectionHistory(state).filter(candidate => candidate !== key);
  if (state.selectedKey !== key) return selectedState(state, { ...state, tabs, previewKey });
  const fallback = tabs[Math.min(index, tabs.length - 1)];
  return selectedState(state, {
    ...state, tabs, selectedKey: history.at(-1) ?? (fallback ? documentTabKey(fallback) : null), previewKey,
  });
}

export function closeOtherDocumentTabs(state: DocumentTabsState, key: string): DocumentTabsState {
  const tab = state.tabs.find((candidate) => documentTabKey(candidate) === key);
  if (!tab) return state;
  return selectedState(state, { ...state, tabs: [tab], selectedKey: key, previewKey: state.previewKey === key ? key : null });
}

export function closeDocumentTabsToRight(state: DocumentTabsState, key: string): DocumentTabsState {
  const index = state.tabs.findIndex((tab) => documentTabKey(tab) === key);
  if (index < 0 || index === state.tabs.length - 1) return state;
  const tabs = state.tabs.slice(0, index + 1);
  const selectedKey = tabs.some((tab) => documentTabKey(tab) === state.selectedKey)
    ? state.selectedKey
    : key;
  return selectedState(state, {
    ...state, tabs, selectedKey,
    previewKey: tabs.some((tab) => documentTabKey(tab) === state.previewKey) ? state.previewKey : null,
  });
}