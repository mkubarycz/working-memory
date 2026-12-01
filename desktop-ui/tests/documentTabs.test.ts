import { describe, expect, it, vi } from 'vitest';
import type { DocumentVM, TopicVM } from '../src/renderer/documents/types';
import {
  closeDocumentTab,
  closeDocumentTabsToRight,
  closeOtherDocumentTabs,
  createDocumentOpenGuard,
  documentTabKey,
  documentTabDropIndex,
  documentTabIcon,
  documentTabTooltip,
  documentTabResourceUri,
  hostTaskDocument,
  newHostTaskDocument,
  keepSelectedTabVisible,
  openDocumentTab,
  parseDocumentTabs,
  promoteDocumentTab,
  promoteOnDocumentInput,
  replaceSelectedTab,
  reorderDocumentTab,
  serializeDocumentTabs,
  restoreLocalDocumentTab,
  settingsDocument,
  selectedTabScrollLeft,
  selectDocumentTab,
  setDocumentTabPinned,
  updateDocumentTab,
} from '../src/renderer/documentTabs';
import { containerAppDocument } from '../src/renderer/containerApps';
import { topicBacklogDocument } from '../src/renderer/topicBacklog';

function topic(id: string, title = id): TopicVM {
  return {
    kind: 'topic', title, id, status: 'open', topicType: 'feature', typeMeta: null,
    body: '', createdAt: 1, updatedAt: 1, resourceVersion: 1, editable: true,
    parents: [], children: [], workstreams: [], focusedWorkstreams: [], agentMessages: [],
  };
}

describe('document tabs', () => {
  it('repairs persisted generic platform identities without losing selection or pins', () => {
    expect(parseDocumentTabs(JSON.stringify({
      version: 1,
      tabs: [{ kind: 'Flow', identifier: 'flow', pinned: true },
        { kind: 'Runner', identifier: 'runner' }, { kind: 'Connection', identifier: 'connection' }],
      selectedKey: 'Flow:flow',
    }))).toEqual({
      version: 1,
      tabs: [{ kind: 'flow', identifier: 'flow', pinned: true },
        { kind: 'host-task', identifier: 'runner' }, { kind: 'connection', identifier: 'connection' }],
      selectedKey: 'flow:flow',
    });
  });

  it('pins previews permanently in stable left order without changing selection or MRU', () => {
    let state = openDocumentTab({ tabs: [], selectedKey: null }, topic('first'), false);
    state = openDocumentTab(state, topic('second'));
    const history = state.selectionHistory;
    state = setDocumentTabPinned(state, 'topic:second', true);
    state = setDocumentTabPinned(state, 'topic:first', true);
    expect(state.tabs.map(documentTabKey)).toEqual(['topic:second', 'topic:first']);
    expect(state.previewKey).toBeNull();
    expect(state.selectedKey).toBe('topic:second');
    expect(state.selectionHistory).toEqual(history);
    expect(setDocumentTabPinned(state, 'missing', true)).toBe(state);
    expect(setDocumentTabPinned(state, 'topic:first', true)).toBe(state);
    state = openDocumentTab(state, topic('preview'));
    state = openDocumentTab(state, settingsDocument());
    state = openDocumentTab(state, topic('replacement'));
    expect(state.tabs.map(documentTabKey)).toEqual([
      'topic:second', 'topic:first', 'topic:replacement', 'settings:desktop-settings',
    ]);
    state = setDocumentTabPinned(state, 'topic:second', false);
    expect(state.tabs.map(documentTabKey)).toEqual([
      'topic:first', 'topic:second', 'topic:replacement', 'settings:desktop-settings',
    ]);
    expect(state.previewKey).toBe('topic:replacement');
    state = closeDocumentTab(state, 'topic:replacement');
    expect(state.selectedKey).toBe('settings:desktop-settings');
    expect(state.tabs.map(documentTabKey)).toContain('topic:second');
  });

  it('clamps dragging to pin-group boundaries while allowing stable reordering within each group', () => {
    let state = {
      tabs: [topic('first'), topic('second'), topic('third'), topic('fourth')],
      selectedKey: 'topic:third', previewKey: 'topic:fourth', pinnedKeys: ['topic:first', 'topic:second'],
    };
    const right = reorderDocumentTab(state, 'topic:first', 4);
    expect(right.tabs.map(documentTabKey)).toEqual(['topic:second', 'topic:first', 'topic:third', 'topic:fourth']);
    const left = reorderDocumentTab(right, 'topic:fourth', 0);
    expect(left.tabs.map(documentTabKey)).toEqual(['topic:second', 'topic:first', 'topic:fourth', 'topic:third']);
    expect(left.selectedKey).toBe(state.selectedKey);
    expect(left.previewKey).toBe(state.previewKey);
    expect(reorderDocumentTab(left, 'topic:first', 0).tabs.map(documentTabKey))
      .toEqual(['topic:first', 'topic:second', 'topic:fourth', 'topic:third']);
  });

  it('retains pins through identity replacement and prunes them on individual and bulk closes', () => {
    let state = openDocumentTab({ tabs: [], selectedKey: null }, topic('existing'), false);
    state = setDocumentTabPinned(state, 'topic:existing', true);
    state = openDocumentTab(state, topic('draft'), false);
    state = updateDocumentTab(state, 'topic:existing', topic('saved'));
    expect(state.pinnedKeys).toEqual(['topic:saved']);
    state = updateDocumentTab(state, 'topic:draft', topic('saved'));
    expect(state.tabs.map(documentTabKey)).toEqual(['topic:saved']);
    expect(state.pinnedKeys).toEqual(['topic:saved']);
    state = openDocumentTab(state, topic('other'), false);
    state = setDocumentTabPinned(state, 'topic:other', true);
    expect(closeOtherDocumentTabs(state, 'topic:saved').pinnedKeys).toEqual(['topic:saved']);
    expect(closeDocumentTabsToRight(state, 'topic:saved').pinnedKeys).toEqual(['topic:saved']);
    expect(closeDocumentTab(state, 'topic:saved').pinnedKeys).toEqual(['topic:other']);
    expect(closeDocumentTab(state, 'topic:other').selectedKey).toBe('topic:saved');
    state = closeDocumentTab(state, 'topic:saved');
    expect(openDocumentTab(state, topic('saved')).pinnedKeys).toEqual(['topic:other']);

    let collision = openDocumentTab({ tabs: [], selectedKey: null }, topic('first'), false);
    collision = setDocumentTabPinned(collision, 'topic:first', true);
    collision = openDocumentTab(collision, topic('second'), false);
    collision = setDocumentTabPinned(collision, 'topic:second', true);
    collision = openDocumentTab(collision, topic('draft'));
    collision = updateDocumentTab(collision, 'topic:draft', topic('first', 'Saved'));
    expect(collision.tabs.map(documentTabKey)).toEqual(['topic:first', 'topic:second']);
    expect(collision.tabs[0].title).toBe('Saved');
    expect(collision.previewKey).toBeNull();
  });

  it('round-trips optional pin metadata with legacy compatibility and the 50-tab bound', () => {
    let state = { tabs: Array.from({ length: 55 }, (_, index) => topic(String(index))), selectedKey: 'topic:54' };
    const pinned = setDocumentTabPinned(state, 'topic:54', true);
    const persisted = parseDocumentTabs(serializeDocumentTabs(pinned))!;
    expect(persisted.tabs).toHaveLength(50);
    expect(persisted.tabs[0]).toEqual({ kind: 'topic', identifier: '54', pinned: true });
    expect(persisted.selectedKey).toBe('topic:54');
    expect(persisted.tabs.slice(1).every(tab => tab.pinned === undefined)).toBe(true);
    const restored = persisted.tabs.reduce((tabs, reference) =>
      reference.pinned ? setDocumentTabPinned(tabs, `topic:${reference.identifier}`, true) : tabs,
    { tabs: persisted.tabs.map(tab => topic(tab.identifier)), selectedKey: persisted.selectedKey });
    expect(restored.pinnedKeys).toEqual(['topic:54']);
    expect(openDocumentTab(restored, topic('new')).tabs.slice(0, 2).map(documentTabKey))
      .toEqual(['topic:54', 'topic:new']);
    expect(parseDocumentTabs(JSON.stringify({
      version: 1, tabs: [{ kind: 'topic', identifier: 'legacy' }], selectedKey: 'topic:legacy',
    }))?.tabs).toEqual([{ kind: 'topic', identifier: 'legacy' }]);
    expect(parseDocumentTabs(JSON.stringify({
      version: 1, tabs: [{ kind: 'topic', identifier: 'invalid', pinned: 'yes' }], selectedKey: null,
    }))).toBeNull();
  });

  it('exports persisted resource tabs with canonical IDs, not local-only tabs or drafts', () => {
    expect(documentTabResourceUri(topic('id/with spaces'))).toBe('working-memory:/topic/id%2Fwith%20spaces.working-memory');
    const generic = { id: 'resource', title: 'Resource', createdAt: 1, updatedAt: 1, resourceVersion: 1, spec: [] };
    expect(documentTabResourceUri({ ...generic, kind: 'AgentMessage' })).toBe('working-memory:/agent-message/resource.working-memory');
    expect(documentTabResourceUri({ ...generic, kind: 'TopicType' })).toBe('working-memory:/topic-type/resource.working-memory');
    expect(documentTabResourceUri({ ...generic, kind: 'CustomKind' })).toBe('working-memory:/document/resource.working-memory');
    expect(documentTabResourceUri(settingsDocument())).toBeNull();
    expect(documentTabResourceUri(newHostTaskDocument())).toBeNull();
    expect(documentTabResourceUri({ ...topic('draft'), kind: 'topic-create',
      topicTypes: [], workstream: '', workstreamTitle: '', parent: null, parentTitle: null })).toBeNull();
    expect(documentTabResourceUri({ ...topic(''), id: null })).toBeNull();
  });

  it('returns through viewed tabs, independent of strip order, and skips closed inactive tabs', () => {
    const state = { tabs: [topic('first'), topic('second'), topic('third'), topic('fourth')], selectedKey: 'topic:second' };
    let viewed = selectDocumentTab(state, 'topic:first');
    viewed = selectDocumentTab(viewed, 'topic:fourth');
    viewed = selectDocumentTab(viewed, 'topic:first');
    viewed = selectDocumentTab(viewed, 'topic:fourth');
    viewed = reorderDocumentTab(viewed, 'topic:first', 3);
    viewed = closeDocumentTab(viewed, 'topic:second');
    expect(viewed.selectedKey).toBe('topic:fourth');
    viewed = closeDocumentTab(viewed, 'topic:fourth');
    expect(viewed.selectedKey).toBe('topic:first');
    expect(viewed.selectionHistory).toEqual(['topic:first']);
    viewed = closeDocumentTab(viewed, 'topic:first');
    expect(viewed.selectedKey).toBe('topic:third');
    expect(closeDocumentTab(viewed, 'topic:third').selectionHistory).toEqual([]);
  });

  it('removes replaced previews from history and retains promoted previews', () => {
    let state = openDocumentTab({ tabs: [], selectedKey: null }, topic('kept'), false);
    state = openDocumentTab(state, topic('preview'));
    state = selectDocumentTab(state, 'topic:kept');
    state = openDocumentTab(state, topic('replacement'));
    expect(state.selectionHistory).toEqual(['topic:kept', 'topic:replacement']);
    state = promoteDocumentTab(state, 'topic:replacement');
    state = openDocumentTab(state, topic('next'));
    state = closeDocumentTab(state, 'topic:next');
    expect(state.selectedKey).toBe('topic:replacement');
    expect(closeDocumentTab(state, 'topic:replacement').selectedKey).toBe('topic:kept');
  });

  it('rekeys history and merges duplicates without treating background refreshes as visits', () => {
    let state = openDocumentTab({ tabs: [], selectedKey: null }, topic('existing'), false);
    state = openDocumentTab(state, topic('draft'), false);
    state = openDocumentTab(state, topic('current'), false);
    state = updateDocumentTab(state, 'topic:draft', topic('existing'));
    expect(state.selectionHistory).toEqual(['topic:existing', 'topic:current']);
    expect(state.selectedKey).toBe('topic:current');
    state = closeDocumentTab(state, 'topic:current');
    expect(state.selectedKey).toBe('topic:existing');
    state = updateDocumentTab(state, 'topic:existing', topic('saved'));
    expect(state.selectionHistory).toEqual(['topic:saved']);
    expect(closeDocumentTab(state, 'topic:saved').selectedKey).toBeNull();
  });

  it('prunes bulk closes and starts restored sessions with only the restored selection', () => {
    let state = selectDocumentTab({
      tabs: [topic('first'), topic('second'), topic('third'), topic('fourth')],
      selectedKey: 'topic:second',
    }, 'topic:first');
    state = selectDocumentTab(state, 'topic:fourth');
    const right = closeDocumentTabsToRight(state, 'topic:second');
    expect(right.selectedKey).toBe('topic:second');
    expect(right.selectionHistory).toEqual(['topic:first', 'topic:second']);
    expect(closeDocumentTab(right, 'topic:second').selectedKey).toBe('topic:first');
    expect(closeOtherDocumentTabs(state, 'topic:third').selectionHistory).toEqual(['topic:third']);
    const serialized = serializeDocumentTabs(state);
    expect(serialized).not.toContain('selectionHistory');
    const persisted = parseDocumentTabs(serialized)!;
    const restored = { tabs: persisted.tabs.map(tab => topic(tab.identifier)), selectedKey: persisted.selectedKey };
    expect(selectDocumentTab(restored, 'topic:third').selectionHistory).toEqual(['topic:fourth', 'topic:third']);
    expect(closeDocumentTab(restored, 'topic:fourth').selectedKey).toBe('topic:third');
  });

  it('finds drop boundaries from horizontal midpoints, including scrolled tabs and trailing space', () => {
    const bounds = [{ left: -60, width: 100 }, { left: 40, width: 180 }, { left: 220, width: 120 }];
    expect(documentTabDropIndex(bounds, -20)).toBe(0);
    expect(documentTabDropIndex(bounds, 0)).toBe(1);
    expect(documentTabDropIndex(bounds, 129)).toBe(1);
    expect(documentTabDropIndex(bounds, 130)).toBe(2);
    expect(documentTabDropIndex(bounds, 280)).toBe(3);
    expect(documentTabDropIndex(bounds, 800)).toBe(3);
    expect(documentTabDropIndex([], 0)).toBe(0);
  });

  it('moves tabs in both directions without changing selection, previews or document objects', () => {
    const tabs = [topic('first'), settingsDocument(), topic('preview'), topic('last')];
    const state = { tabs, selectedKey: 'settings:desktop-settings', previewKey: 'topic:preview' };
    const right = reorderDocumentTab(state, 'topic:first', 4);
    expect(right.tabs.map(documentTabKey)).toEqual([
      'settings:desktop-settings', 'topic:preview', 'topic:last', 'topic:first',
    ]);
    expect(right.selectedKey).toBe(state.selectedKey);
    expect(right.previewKey).toBe(state.previewKey);
    expect(right.tabs[3]).toBe(tabs[0]);
    expect(state.tabs).toBe(tabs);
    const left = reorderDocumentTab(right, 'topic:preview', 0);
    expect(left.tabs.map(documentTabKey)).toEqual([
      'topic:preview', 'settings:desktop-settings', 'topic:last', 'topic:first',
    ]);
    expect(left.selectedKey).toBe(state.selectedKey);
    expect(left.previewKey).toBe('topic:preview');
    expect(parseDocumentTabs(serializeDocumentTabs(left))).toEqual({
      version: 1, selectedKey: 'settings:desktop-settings',
      tabs: [
        { kind: 'settings', identifier: 'desktop-settings' },
        { kind: 'topic', identifier: 'last' },
        { kind: 'topic', identifier: 'first' },
      ],
    });
  });

  it('handles adjacent drops, closed sources, out-of-range boundaries and a single tab', () => {
    const state = { tabs: [topic('first'), topic('second'), topic('third')], selectedKey: 'topic:second' };
    expect(reorderDocumentTab(state, 'topic:second', 1)).toBe(state);
    expect(reorderDocumentTab(state, 'topic:second', 2)).toBe(state);
    expect(reorderDocumentTab(state, 'topic:closed', 0)).toBe(state);
    expect(reorderDocumentTab(state, 'topic:second', NaN)).toBe(state);
    expect(reorderDocumentTab(state, 'topic:second', -10).tabs.map(documentTabKey))
      .toEqual(['topic:second', 'topic:first', 'topic:third']);
    expect(reorderDocumentTab(state, 'topic:second', 100).tabs.map(documentTabKey))
      .toEqual(['topic:first', 'topic:third', 'topic:second']);
    const single = { tabs: [topic('only')], selectedKey: 'topic:only' };
    expect(reorderDocumentTab(single, 'topic:only', 1)).toBe(single);
  });

  it('keeps utility tabs permanent without replacing or persisting a document preview', () => {
    let state = openDocumentTab({ tabs: [], selectedKey: null }, topic('preview'));
    const backlog = topicBacklogDocument(null);
    state = openDocumentTab(state, backlog);
    state = openDocumentTab(state, settingsDocument());
    state = openDocumentTab(state, containerAppDocument({ id: 'app', displayName: 'App' }));
    expect(state.previewKey).toBe('topic:preview');
    expect(state.tabs.map(documentTabKey)).toEqual([
      'topic:preview', 'topic-backlog:open-topic-backlog', 'settings:desktop-settings', 'container-app:app',
    ]);
    expect(parseDocumentTabs(serializeDocumentTabs(state))).toEqual({
      version: 1,
      tabs: [
        { kind: 'topic-backlog', identifier: 'open-topic-backlog' },
        { kind: 'settings', identifier: 'desktop-settings' },
        { kind: 'container-app', identifier: 'app' },
      ],
      selectedKey: 'container-app:app',
    });
  });

  it.each(['settings', 'topic-backlog', 'host-task-create'])('restores a selected %s tab in its original position', kind => {
    const documents = [topicBacklogDocument(null), settingsDocument(), newHostTaskDocument()];
    const selected = documents.find(document => document.kind === kind)!;
    const persisted = parseDocumentTabs(serializeDocumentTabs({
      tabs: documents, selectedKey: documentTabKey(selected), previewKey: null,
    }))!;
    const restored = persisted.tabs.map(reference => restoreLocalDocumentTab(reference, null, true));
    expect(restored).toEqual(documents);
    expect(restored.map(document => documentTabKey(document!))).toContain(persisted.selectedKey);
    expect(restoreLocalDocumentTab({ kind: 'host-task-create', identifier: 'new-host-task' }, null, false)).toBeNull();
    expect(restoreLocalDocumentTab({ kind: 'topic', identifier: 'remote-topic' }, null, true)).toBeNull();
    expect(restoreLocalDocumentTab({ kind, identifier: 'invalid' }, null, true)).toBeNull();
  });

  it('keeps separate permanent task tabs and deduplicates each task and creation tab', () => {
    const first = hostTaskDocument({ id: 'first-task', name: 'Untitled task', draftName: 'Import messages' });
    const second = hostTaskDocument({ id: 'second-task', name: 'Back up notes' });
    let state = openDocumentTab({ tabs: [], selectedKey: null }, first, false);
    state = openDocumentTab(state, second, false);
    state = openDocumentTab(state, newHostTaskDocument(), false);
    state = openDocumentTab(state, newHostTaskDocument(), false);
    state = openDocumentTab(state, topic('preview'));
    state = openDocumentTab(state, first, false);
    expect(state.tabs.map(documentTabKey)).toEqual([
      'host-task:first-task', 'host-task:second-task', 'host-task-create:new-host-task', 'topic:preview',
    ]);
    expect(state.selectedKey).toBe('host-task:first-task');
    expect(documentTabIcon(first)).toBe('checklist');
    expect(documentTabTooltip(first)).toBe('Import messages');
    expect(documentTabIcon(newHostTaskDocument())).toBe('add');
    expect(parseDocumentTabs(serializeDocumentTabs(state))).toEqual({
      version: 1,
      tabs: [
        { kind: 'host-task', identifier: 'first-task' },
        { kind: 'host-task', identifier: 'second-task' },
        { kind: 'host-task-create', identifier: 'new-host-task' },
      ],
      selectedKey: 'host-task:first-task',
    });
    expect(closeDocumentTab(state, 'host-task:first-task').selectedKey).toBe('topic:preview');
  });

  it('shows topic locators in tab tooltips while retaining the title and preview hint', () => {
    const document = topic('topic-id', 'A readable title');
    expect(documentTabTooltip(document)).toBe('A readable title\nworking-memory://open/topic/topic-id');
    expect(documentTabTooltip(document, true)).toBe(
      'A readable title — Preview (double-click to keep open)\nworking-memory://open/topic/topic-id',
    );
    expect(documentTabTooltip(topic('old id/#'), false))
      .toBe('old id/#\nworking-memory://open/topic/old%20id%2F%23');
    expect(documentTabTooltip(topic('', 'No locator yet'))).toBe('No locator yet');
  });

  it('does not invent topic locators for other document kinds or unsaved drafts', () => {
    const settings: DocumentVM = { kind: 'settings', id: 'desktop-settings', title: 'Settings' };
    expect(documentTabTooltip(settings)).toBe('Settings');
    expect(documentTabTooltip(settings, true)).toBe('Settings — Preview (double-click to keep open)');
    const draft: DocumentVM = {
      kind: 'topic-create', id: 'draft-id', title: 'New topic', body: '', topicType: '',
      topicTypes: [], workstream: '', workstreamTitle: '', parent: null, parentTitle: null,
    };
    expect(documentTabTooltip(draft)).toBe('New topic');
  });

  it('shares topic type icons with message context links without changing tab fallbacks', () => {
    const document = topic('selected');
    expect(documentTabIcon(document)).toBe('symbol-misc');
    expect(documentTabIcon({ ...document, typeMeta: {
      id: 'feature', label: 'Feature', icon: 'rocket', description: '',
    } })).toBe('rocket');
    expect(documentTabIcon(containerAppDocument({ id: 'app', displayName: 'App', icon: 'server-environment' })))
      .toBe('server-environment');
  });

  it.each([
    ['topic:first', ['topic:first', 'topic:new', 'topic:second', 'topic:third']],
    ['topic:second', ['topic:first', 'topic:second', 'topic:new', 'topic:third']],
    ['topic:third', ['topic:first', 'topic:second', 'topic:third', 'topic:new']],
  ])('inserts a fresh document immediately to the right of %s', (selectedKey, expected) => {
    const state = { tabs: [topic('first'), topic('second'), topic('third')], selectedKey };
    const next = openDocumentTab(state, topic('new'));
    expect(next.tabs.map(documentTabKey)).toEqual(expected);
    expect(next.selectedKey).toBe('topic:new');
    expect(next.previewKey).toBe('topic:new');
  });

  it.each(['topic:first', 'topic:second'])('inserts after the whole pinned group when %s is selected', selectedKey => {
    const state = {
      tabs: [topic('first'), topic('second'), topic('ordinary')],
      selectedKey, pinnedKeys: ['topic:first', 'topic:second'],
    };
    const next = openDocumentTab(state, topic('new'), false);
    expect(next.tabs.map(documentTabKey)).toEqual(['topic:first', 'topic:second', 'topic:new', 'topic:ordinary']);
    expect(next.pinnedKeys).toEqual(state.pinnedKeys);
    expect(next.selectedKey).toBe('topic:new');
  });

  it('selects an existing tab without duplication or relocation', () => {
    let state = openDocumentTab({ tabs: [], selectedKey: null }, topic('first'), false);
    state = openDocumentTab(state, topic('second'));
    state = openDocumentTab(state, topic('first', 'First refreshed'));
    expect(state.tabs.map(documentTabKey)).toEqual(['topic:first', 'topic:second']);
    expect(state.tabs[0]?.title).toBe('First refreshed');
    expect(state.selectedKey).toBe('topic:first');
    expect(state.previewKey).toBe('topic:second');
  });

  it('uses one stable virtual tab identity for a registered container app', () => {
    const app = { id: 'sunset-chess', displayName: 'Sunset Chess', icon: 'server-environment' };
    let state = openDocumentTab({ tabs: [], selectedKey: null }, containerAppDocument(app));
    state = openDocumentTab(state, containerAppDocument({ ...app, displayName: 'Sunset Chess refreshed' }));
    expect(state.tabs.map(documentTabKey)).toEqual(['container-app:sunset-chess']);
    expect(state.tabs[0]?.title).toBe('Sunset Chess refreshed');
    expect(state.selectedKey).toBe('container-app:sunset-chess');
  });

  it('uses one stable tab identity for the open topic backlog', () => {
    const backlog: DocumentVM = {
      kind: 'topic-backlog',
      id: 'open-topic-backlog',

      title: 'Backlog',
      workstreams: [],
      topics: [],
    };
    let state = openDocumentTab({ tabs: [], selectedKey: null }, backlog);
    state = openDocumentTab(state, { ...backlog, topics: [{
      kind: 'topic-row',
      id: 'topics:topic:root:orphan',
      label: 'Orphan',
      description: 'Open topic',
      tooltip: 'Orphan',
      icon: 'symbol-key',
      openUri: 'working-memory:/topic/orphan.working-memory',
      status: 'open',
      recentEntryCount: 0,
    }] });
    expect(state.tabs.map(documentTabKey)).toEqual(['topic-backlog:open-topic-backlog']);
    expect(state.tabs[0]?.kind === 'topic-backlog' && state.tabs[0].topics).toHaveLength(1);
  });

  it('keeps one stable Settings tab while selecting topics independently', () => {
    const settings: DocumentVM = {
      kind: 'settings',
      id: 'desktop-settings',

      title: 'Settings',
    };
    let state = openDocumentTab({ tabs: [], selectedKey: null }, settings, false);
    state = openDocumentTab(state, topic('first'), false);
    state = openDocumentTab(state, settings);

    expect(state.tabs.map(documentTabKey)).toEqual(['settings:desktop-settings', 'topic:first']);
    expect(state.selectedKey).toBe('settings:desktop-settings');
    state = openDocumentTab(state, topic('first'));
    expect(state.selectedKey).toBe('topic:first');
    expect(state.tabs.map(documentTabKey)).toContain('settings:desktop-settings');
  });

  it('replaces the selected document in place and closes to the previously viewed tab', () => {
    let state = openDocumentTab({ tabs: [], selectedKey: null }, topic('first'), false);
    state = openDocumentTab(state, topic('second'));
    state = replaceSelectedTab(state, topic('second', 'Second saved'));
    expect(state.tabs.map((tab) => tab.title)).toEqual(['first', 'Second saved']);
    state = closeDocumentTab(state, 'topic:second');
    expect(state.selectedKey).toBe('topic:first');
    expect(closeDocumentTab(state, 'missing')).toBe(state);
  });

  it('updates a background tab without changing the current selection', () => {
    let state = openDocumentTab({ tabs: [], selectedKey: null }, topic('first'), false);
    state = openDocumentTab(state, topic('second'));
    state = updateDocumentTab(state, 'topic:first', topic('first', 'First saved'));
    expect(state.tabs[0]?.title).toBe('First saved');
    expect(state.selectedKey).toBe('topic:second');
  });

  it('closes every tab except the context target and selects it', () => {
    const state = {
      tabs: [topic('first'), topic('second'), topic('third')],
      selectedKey: 'topic:first',
    };
    expect(closeOtherDocumentTabs(state, 'topic:second')).toEqual({
      tabs: [state.tabs[1]],
      selectedKey: 'topic:second',
      previewKey: null,
      selectionHistory: ['topic:second'],
    });
    expect(closeOtherDocumentTabs(state, 'topic:missing')).toBe(state);
  });

  it('reveals the entire selected tab on either edge and after the stage narrows', () => {
    expect(selectedTabScrollLeft(300, 400, 100, 150)).toBe(100);
    expect(selectedTabScrollLeft(0, 400, 450, 150)).toBe(200);
    expect(selectedTabScrollLeft(100, 400, 150, 150)).toBe(100);
    expect(selectedTabScrollLeft(100, 200, 150, 180)).toBe(130);
    expect(selectedTabScrollLeft(200, 400, 0, 150)).toBe(0);
  });
  it('closes tabs to the right and falls back to the context target when selection is removed', () => {
    const state = {
      tabs: [topic('first'), topic('second'), topic('third')],
      selectedKey: 'topic:third',
    };
    expect(closeDocumentTabsToRight(state, 'topic:second')).toEqual({
      tabs: state.tabs.slice(0, 2),
      selectedKey: 'topic:second',
      previewKey: null,
      selectionHistory: ['topic:second'],
    });
    expect(closeDocumentTabsToRight({ ...state, selectedKey: 'topic:first' }, 'topic:second')).toEqual({
      tabs: state.tabs.slice(0, 2),
      selectedKey: 'topic:first',
      previewKey: null,
      selectionHistory: ['topic:first'],
    });
    expect(closeDocumentTabsToRight(state, 'topic:third')).toBe(state);
  });

  it('reveals a selected tab again when closing other tabs changes its position', () => {
    let onMutation = () => {};
    const disconnect = vi.fn();
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect = disconnect;
    });
    vi.stubGlobal('MutationObserver', class {
      constructor(callback: () => void) { onMutation = callback; }
      observe() {}
      disconnect = disconnect;
    });
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    const strip = { scrollLeft: 0, clientWidth: 400, getBoundingClientRect: () => ({ left: 0 }) };
    let tabLeft = 800;
    const node = {
      parentElement: strip,
      offsetWidth: 150,
      getBoundingClientRect: () => ({ left: tabLeft - strip.scrollLeft }),
    };
    try {
      const action = keepSelectedTabVisible(node as HTMLElement, true);
      expect(strip.scrollLeft).toBe(550);
      tabLeft = 100;
      onMutation();
      expect(strip.scrollLeft).toBe(100);
      action.update(false);
      tabLeft = 800;
      onMutation();
      expect(strip.scrollLeft).toBe(100);
      action.destroy();
      expect(disconnect).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('persists tab identities and selection without storing document bodies', () => {
    const state = {
      tabs: [
        topic('first', 'First'),
        containerAppDocument({ id: 'banking-app', displayName: 'Banking App', icon: 'credit-card' }),
      ],
      selectedKey: 'container-app:banking-app',
    };
    const serialized = serializeDocumentTabs(state);
    expect(serialized).not.toContain('"body"');
    expect(parseDocumentTabs(serialized)).toEqual({
      version: 1,
      tabs: [
        { kind: 'topic', identifier: 'first' },
        { kind: 'container-app', identifier: 'banking-app' },
      ],
      selectedKey: 'container-app:banking-app',
    });
    expect(parseDocumentTabs('{not-json')).toBeNull();
    expect(parseDocumentTabs(JSON.stringify({
      version: 1,
      tabs: [{ kind: '', identifier: 'missing-kind' }],
      selectedKey: null,
    }))).toBeNull();
  });

  it('replaces only the preview in place, even when a permanent tab is selected', () => {
    let state = openDocumentTab({ tabs: [], selectedKey: null }, topic('kept'), false);
    state = openDocumentTab(state, topic('preview'));
    state = openDocumentTab(state, topic('other-kept'), false);
    state = openDocumentTab(state, topic('next'));
    expect(state.tabs.map(documentTabKey)).toEqual(['topic:kept', 'topic:next', 'topic:other-kept']);
    expect(state.previewKey).toBe('topic:next');
    expect(state.selectedKey).toBe('topic:next');
  });

  it('selects permanent tabs without demotion or consuming an existing preview', () => {
    let state = openDocumentTab({ tabs: [], selectedKey: null }, topic('kept'), false);
    state = openDocumentTab(state, topic('preview'));
    state = openDocumentTab(state, topic('kept'));
    expect(state.tabs.map(documentTabKey)).toEqual(['topic:kept', 'topic:preview']);
    expect(state.previewKey).toBe('topic:preview');
    expect(state.selectedKey).toBe('topic:kept');
  });

  it('promotes idempotently and preserves content, order and selection', () => {
    let state = openDocumentTab({ tabs: [], selectedKey: null }, topic('first'));
    const tabs = state.tabs;
    expect(promoteDocumentTab(state, 'missing')).toBe(state);
    state = promoteDocumentTab(state, 'topic:first');
    expect(state.tabs).toBe(tabs);
    expect(state.selectedKey).toBe('topic:first');
    expect(state.previewKey).toBeNull();
    expect(promoteDocumentTab(state, 'topic:first')).toBe(state);
    state = openDocumentTab(state, topic('second'));
    expect(state.tabs.map(documentTabKey)).toEqual(['topic:first', 'topic:second']);
  });

  it('refreshes previews without promoting and follows identity changes', () => {
    let state = openDocumentTab({ tabs: [], selectedKey: null }, topic('first'));
    state = updateDocumentTab(state, 'topic:first', topic('first', 'Refreshed'));
    expect(state.previewKey).toBe('topic:first');
    state = replaceSelectedTab(state, topic('renamed'));
    expect(state.previewKey).toBe('topic:renamed');
    expect(state.selectedKey).toBe('topic:renamed');
    state = promoteDocumentTab(state, state.selectedKey);
    state = updateDocumentTab(state, 'topic:renamed', topic('saved'));
    expect(state.previewKey).toBeNull();
    expect(state.selectedKey).toBe('topic:saved');
    expect(updateDocumentTab(state, 'topic:closed', topic('late'))).toBe(state);
  });

  it('deduplicates changed identities without demoting an existing permanent tab', () => {
    let state = openDocumentTab({ tabs: [], selectedKey: null }, topic('existing'), false);
    state = openDocumentTab(state, topic('draft'));
    state = updateDocumentTab(state, 'topic:draft', topic('existing'));
    expect(state.tabs.map(documentTabKey)).toEqual(['topic:existing']);
    expect(state.previewKey).toBeNull();
    expect(state.selectedKey).toBe('topic:existing');
  });

  it('cleans preview identity on close, close others and close to right', () => {
    const state = {
      tabs: [topic('left'), topic('preview'), topic('right')],
      selectedKey: 'topic:preview',
      previewKey: 'topic:preview',
    };
    expect(closeDocumentTab(state, 'topic:preview')).toMatchObject({
      selectedKey: 'topic:right', previewKey: null,
    });
    expect(closeDocumentTab(state, 'topic:left').previewKey).toBe('topic:preview');
    expect(closeOtherDocumentTabs(state, 'topic:left').previewKey).toBeNull();
    expect(closeOtherDocumentTabs(state, 'topic:preview').previewKey).toBe('topic:preview');
    expect(closeDocumentTabsToRight(state, 'topic:left').previewKey).toBeNull();
    expect(closeDocumentTabsToRight(state, 'topic:preview').previewKey).toBe('topic:preview');
  });

  it('persists only permanent tabs and restores legacy identities as permanent', () => {
    let state = openDocumentTab({ tabs: [], selectedKey: null }, topic('kept'), false);
    state = openDocumentTab(state, topic('temporary'));
    const persisted = parseDocumentTabs(serializeDocumentTabs(state))!;
    expect(persisted).toEqual({
      version: 1, tabs: [{ kind: 'topic', identifier: 'kept' }], selectedKey: 'topic:kept',
    });
    const restored = { tabs: persisted.tabs.map((tab) => topic(tab.identifier)), selectedKey: persisted.selectedKey };
    expect(openDocumentTab(restored, topic('new')).tabs.map(documentTabKey))
      .toEqual(['topic:kept', 'topic:new']);
    expect(parseDocumentTabs(serializeDocumentTabs(openDocumentTab(
      { tabs: [], selectedKey: null }, topic('only-preview'),
    )))).toEqual({ version: 1, tabs: [], selectedKey: null });
    expect(parseDocumentTabs(serializeDocumentTabs(promoteDocumentTab(state, state.previewKey!)))?.tabs)
      .toHaveLength(2);
  });

  it('promotes at capture phase for authored input, not navigation, focus or scrolling', () => {
    const handlers = new Map<string, EventListener>();
    const node = {
      addEventListener: vi.fn((event: string, handler: EventListener) => handlers.set(event, handler)),
      removeEventListener: vi.fn(),
    };
    let state = openDocumentTab({ tabs: [], selectedKey: null }, topic('draft'));
    const action = promoteOnDocumentInput(node as unknown as HTMLElement, () => {
      state = promoteDocumentTab(state, state.selectedKey);
    });
    expect([...handlers.keys()]).toEqual(['beforeinput', 'input', 'change']);
    expect(node.addEventListener).toHaveBeenCalledWith('beforeinput', expect.any(Function), true);
    expect(state.previewKey).toBe('topic:draft');
    handlers.get('beforeinput')!(new Event('beforeinput'));
    expect(state.previewKey).toBeNull();
    state = openDocumentTab(state, topic('next'));
    expect(state.tabs.map(documentTabKey)).toEqual(['topic:draft', 'topic:next']);
    action.destroy();
    expect(node.removeEventListener).toHaveBeenCalledTimes(3);
  });

  it('ignores out-of-order loads and loads invalidated by selection, close or environment change', async () => {
    const guard = createDocumentOpenGuard();
    let state = openDocumentTab({ tabs: [], selectedKey: null }, topic('initial'));
    let finishFirst!: (document: DocumentVM) => void;
    const firstResult = new Promise<DocumentVM>((resolve) => { finishFirst = resolve; });
    const firstIsCurrent = guard.capture();
    const firstLoad = firstResult.then((document) => {
      if (firstIsCurrent()) state = openDocumentTab(state, document);
    });
    guard.invalidate();
    const secondIsCurrent = guard.capture();
    if (secondIsCurrent()) state = openDocumentTab(state, topic('latest'));
    finishFirst(topic('stale'));
    await firstLoad;
    expect(state.tabs.map(documentTabKey)).toEqual(['topic:latest']);
    for (const _action of ['selection', 'close', 'environment']) {
      const isCurrent = guard.capture();
      guard.invalidate();
      expect(isCurrent()).toBe(false);
    }
  });
});