import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(import.meta.dirname, '../..');

describe('desktop tree icon contract', () => {
  it('does not replace unfinished settings text with normalized autosave receipts', () => {
    const app = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/App.svelte'), 'utf8');
    const receipt = app.slice(app.indexOf('onSaved: (_key, config)'), app.indexOf('function queueSettingsSave'));
    expect(receipt).not.toContain('loadConfig(config)');
    expect(receipt).not.toMatch(/humanName\s*=/);
    expect(receipt).toContain('{ ...profile, hasApiKey: saved.hasApiKey, apiKey:');
  });
  it('restores chat rail visibility before persisting changes and starts collapsed without a preference', () => {
    const app = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/App.svelte'), 'utf8');
    expect(app).toContain('let chatRailCollapsed = $state(true)');
    expect(app).toContain('chatRailCollapsed = parseStoredChatRailCollapsed(localStorage.getItem(RAIL_STORAGE_KEYS.chatCollapsed))');
    expect(app).toMatch(/if \(chatRailRestored\) \{\s*localStorage\.setItem\(RAIL_STORAGE_KEYS\.chatCollapsed, String\(chatRailCollapsed\)\)/);
    expect(app).toMatch(/chatRailCollapsed = parseStoredChatRailCollapsed[^;]+;\s*chatRailRestored = true/);
  });

  it('does not require a source topic-type lookup to prepare feedback', () => {
    const main = readFileSync(resolve(repoRoot, 'desktop-ui/src/main/index.ts'), 'utf8');
    expect(main).not.toContain('client.topicTypeRead({ id: topic.topicType })');
    expect(main).toContain('topic, sourceUrl, fetcher: client.fetch.bind(client)');
    expect(main).not.toContain('The feedback topic type was not found in the selected environment.');
  });
  it('keeps selected tabs visible and gives empty topic drafts a content-independent stage width', () => {
    const app = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/App.svelte'), 'utf8');
    const styles = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/style.css'), 'utf8');
    expect(app).toContain('use:keepSelectedTabVisible={key === selectedDocumentKey}');
    expect(styles).toMatch(/\.document-host\s*{[^}]*box-sizing:\s*border-box[^}]*width:\s*100%[^}]*min-width:\s*0/s);
    expect(styles).toMatch(/\.document-stage\s*{[^}]*min-width:\s*0/s);
    expect(app).toContain('onDocumentChanges(handleDocumentChanges)');
    expect(app).not.toContain('const containerCatalogPoll');
  });
  it('offers local Copilot alongside Azure without sending endpoint credentials to Copilot', () => {
    const settings = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/documents/SettingsView.svelte'), 'utf8');
    const app = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/App.svelte'), 'utf8');
    const preload = readFileSync(resolve(repoRoot, 'desktop-ui/src/preload/index.ts'), 'utf8');
    expect(settings).toContain('OpenAI-compatible / Azure Foundry');
    expect(settings).toContain('GitHub Copilot (local CLI)');
    expect(settings).toContain("event.currentTarget.value === 'copilot' ? 'auto' : ''");
    expect(settings).not.toContain('Load Copilot models');
    expect(settings).toContain('copilot login');
    expect(settings).toContain("{#if profile.provider === 'copilot'}");
    expect(app).toContain('provider: profile.provider');
    expect(preload).toContain("listCopilotModels: () => invoke('config:copilot-models')");
  });

  it('automatically loads a shared Copilot model dropdown for existing and newly selected providers', () => {
    const settings = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/documents/SettingsView.svelte'), 'utf8');
    expect(settings).toMatch(/\$effect\(\(\) => \{[\s\S]*profiles\.some\(\(profile\) => profile\.provider === 'copilot'\)/);
    expect(settings).toContain('if (!requestedCopilotModels)');
    expect(settings).toContain('void loadCopilotModels();');
    expect(settings).toContain('<select bind:value={profile.model}>');
    expect(settings).toContain('<option value="auto">Auto (Copilot default)</option>');
    expect(settings).toContain('!copilot?.models.some((model) => model.id === profile.model)');
    expect(settings).toContain('<option value={profile.model}>{profile.model}</option>');
    expect(settings).toContain('<option value={model.id}>{model.name}</option>');
    expect(settings).toContain('Retry loading models');
    expect(/copilotStatus\s*=\s*\(?error instanceof Error \? error.message : String\(error\)/.test(settings)).toBe(true);
    expect(settings).not.toContain('<datalist');
  });

  it('uses Refresh as the explicit desktop restart boundary', () => {
    const app = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/App.svelte'), 'utf8');
    const activeRail = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/ActiveRail.svelte'), 'utf8');
    const preload = readFileSync(resolve(repoRoot, 'desktop-ui/src/preload/index.ts'), 'utf8');
    const main = readFileSync(resolve(repoRoot, 'desktop-ui/src/main/index.ts'), 'utf8');

    expect(app).toContain('onRefresh: () => window.workingMemory.restartDesktop()');
    expect(activeRail).toContain('title="Restart to apply latest build"');
    expect(activeRail).toContain('aria-label="Restart Working Memory"');
    expect(preload).toContain("restartDesktop: () => ipcRenderer.send('app:restart')");
    expect(main).toContain("ipcMain.on('app:restart'");
    expect(main).toContain('app.relaunch({ execPath: STABLE_DESKTOP_EXECUTABLE, args: [] })');
    expect(main).toContain("argv.includes('--refresh-desktop')");
  });

  it('loads codicons and gives expandable controls stable dimensions and labels', () => {
    const styles = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/style.css'), 'utf8');
    const activeRail = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/ActiveRail.svelte'), 'utf8');
    const workstreamView = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/documents/WorkstreamView.svelte'), 'utf8');

    expect(styles).toContain("@import '@vscode/codicons/dist/codicon.css'");
    expect(styles).toMatch(/\.active-twistie[^}]*width:\s*26px[^}]*height:\s*26px/s);
    expect(activeRail).toContain('data-expandable="true"');
    expect(activeRail).toContain("aria-label=\"{open ? 'Collapse' : 'Expand'} {node.label}\"");
    expect(activeRail).not.toContain("codicon-{open ? 'remove' : 'add'}");
    expect(activeRail).toContain("codicon-chevron-{open ? 'down' : 'right'}");
    expect(workstreamView).toContain("aria-label=\"{open ? 'Collapse' : 'Expand'} {node.label}\"");
    expect(workstreamView).toContain('codicon-chevron-');
  });

  it('uses one readable cross-platform UI font stack without overriding codicons', () => {
    const styles = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/style.css'), 'utf8');

    expect(styles).toContain('"SF Pro Text", -apple-system, BlinkMacSystemFont, "Segoe UI", Ubuntu, Cantarell, "Noto Sans", sans-serif');
    expect(styles).not.toMatch(/Georgia|,\s*serif(?:[;,)])/);
    expect(styles).toContain("@import '@vscode/codicons/dist/codicon.css'");
  });

  it('uses compact single-color graph nesting and exposes accessible rail collapse controls', () => {
    const styles = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/style.css'), 'utf8');
    const app = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/App.svelte'), 'utf8');
    const activeRail = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/ActiveRail.svelte'), 'utf8');

    expect(styles).toMatch(/\.active-card-body[^}]*--active-tree-control-width:\s*22px/s);
    expect(styles).toMatch(/\.active-tree-node[^}]*padding-left:\s*0/s);
    expect(styles).toMatch(/\.topic-tree[^}]*--graph-color:\s*var\(--ws-card-border\)/s);
    expect(styles).toMatch(/\.graph-node-dot[^}]*border:\s*2px solid var\(--graph-color\)[^}]*border-radius:\s*50%/s);
    expect(styles).toMatch(/\.graph-node-passive \.graph-node-dot[^}]*background:\s*var\(--graph-color\)/s);
    expect(styles).toMatch(/\.graph-node-control\[aria-expanded="true"\] \.graph-node-dot\s*{[^}]*background:\s*var\(--graph-color\)[^}]*}/s);
    expect(styles).not.toMatch(/\.graph-node-control\[aria-expanded="true"\] \.graph-node-dot\s*{[^}]*box-shadow:/s);
    expect(styles).toMatch(/\.branch-tree[^}]*margin-left:\s*17px/s);
    expect(styles).toMatch(/\.tree-connector path[^}]*stroke:\s*var\(--graph-color\)[^}]*stroke-width:\s*2px[^}]*stroke-linecap:\s*round/s);
    expect(styles).not.toContain('.branch-tree::before');
    expect(styles).not.toContain('.branch-tree::after');
    expect(styles).not.toMatch(/\.active-tree-node::(?:before|after)/);
    expect(activeRail).toContain('class="topic-tree" use:attachTreeConnector');
    expect(styles).not.toContain('.topic-tree::before');
    expect(styles).toMatch(/\.active-tree-node > \.active-row > \.graph-node-control[^}]*width:\s*var\(--active-tree-control-width\)/s);
    expect(styles).toMatch(/\.active-card-header, \.active-row[^}]*min-height:\s*28px/s);
    expect(styles).toMatch(/\.shell\.active-collapsed[^}]*grid-template-columns:\s*36px/s);
    expect(styles).toMatch(/\.shell\.chat-collapsed[^}]*36px/s);
    expect(app).toContain("aria-label={activeRailCollapsed ? 'Expand Active rail' : 'Collapse Active rail'}");
    expect(app).toContain("aria-label={chatRailCollapsed ? 'Expand Chat rail' : 'Collapse Chat rail'}");
    expect(app).toContain('class:active-collapsed={activeRailCollapsed}');
    expect(app).toContain('class:chat-collapsed={chatRailCollapsed}');
  });

  it('keeps Active row actions in a context menu and renders focused topics as a pinned strip', () => {
    const styles = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/style.css'), 'utf8');
    const activeRail = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/ActiveRail.svelte'), 'utf8');
    const rowMenu = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/RowContextMenu.svelte'), 'utf8');

    expect(activeRail).toContain('oncontextmenu=');
    expect(activeRail).toContain('class="active-row"');
    expect(activeRail).toContain('role="group"');
    expect(activeRail).toContain('<RowContextMenu {menu}');
    expect(activeRail).toContain('onTransfer={onTransferTopic}');
    expect(rowMenu).toContain('role="menu"');
    expect(rowMenu).toContain('tabindex="-1"');
    expect(rowMenu).toContain('role="menuitem"');
    expect(rowMenu).toContain("':scope > div > button:not(:disabled)'");
    expect(rowMenu).toContain("event.key === 'Escape'");
    expect(rowMenu).toContain('topic tree to workstream');
    expect(rowMenu).toContain('select(item, target.id)');
    expect(activeRail).toContain('sourceWorkstream: workstream');
    expect(activeRail).not.toContain('class="active-actions"');
    expect(activeRail).not.toContain('class="active-icon-button focus-button"');
    expect(activeRail).toContain('class="codicon codicon-{topic.icon}"');
    expect(activeRail).toContain('<section class="pinned-topics"');
    expect(activeRail).toContain('aria-label={`Pinned topics in ${workstream.label}`}');
    expect(activeRail).toContain('class="focused-topic-open"');
    expect(activeRail).toContain('onclick={() => onOpen(topic.openUri)}');
    expect(activeRail).toContain('class="focused-topic-pin"');
    expect(activeRail).toContain('event.stopPropagation();');
    expect(activeRail).toContain("onToggleFocus(workstream.id ?? '', topicId);");
    expect(activeRail).toContain('class="codicon codicon-pinned"');
    expect(activeRail.indexOf('class="focused-topic-pin"')).toBeLessThan(activeRail.indexOf('class="focused-topic-open"'));
    expect(styles).toMatch(/\.active-context-menu[^}]*position:\s*fixed/s);
    expect(styles).toMatch(/\.active-context-submenu[^}]*position:\s*absolute/s);
    expect(styles).toContain('.active-context-menu-entry:hover > .active-context-submenu');
    expect(styles).toMatch(/\.pinned-topics[^}]*border-bottom:\s*1px/s);
    expect(styles).toMatch(/\.focused-topic-pin[^}]*width:\s*30px[^}]*height:\s*30px/s);
    expect(styles).not.toContain('.focused-topic::before');
    expect(styles).toMatch(/\.tree-connector[^}]*pointer-events:\s*none/s);
    expect(styles).toMatch(/\.active-alert[^}]*background:\s*#0078d4/s);
    expect(styles).toMatch(/\.active-alert\.severe[^}]*background:\s*#c42b1c/s);
  });

  it('offers root and child topic creation from both topic trees', () => {
    const app = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/App.svelte'), 'utf8');
    const activeRail = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/ActiveRail.svelte'), 'utf8');
    const workstreamView = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/documents/WorkstreamView.svelte'), 'utf8');
    const rowActions = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/activeContextMenu.ts'), 'utf8');
    const topicCreateView = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/documents/TopicCreateView.svelte'), 'utf8');
    const topicView = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/documents/TopicView.svelte'), 'utf8');
    const styles = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/style.css'), 'utf8');
    const preload = readFileSync(resolve(repoRoot, 'desktop-ui/src/preload/index.ts'), 'utf8');
    const main = readFileSync(resolve(repoRoot, 'desktop-ui/src/main/index.ts'), 'utf8');

    expect(activeRail).toContain('aria-label="Add Topic..."');
    expect(activeRail).toContain("kind === 'create-child'");
    expect(activeRail).toContain('class="active-header-button topic-backlog-button"');
    expect(activeRail).toContain('codicon-library');
    expect(activeRail).toContain('class="topic-backlog-badge"');
    expect(workstreamView).toContain('activeContextMenuItems(');
    expect(workstreamView).toContain('<RowContextMenu {menu}');
    expect(rowActions).toContain("title: 'Add Child...'");
    expect(workstreamView).toContain('aria-label="Add Topic..."');
    expect(app).toContain("activeDocument?.kind === 'topic-create'");
    expect(app).toMatch(
      /async function startTopicCreation[\s\S]*?\n  \}\n\n  function openTopicBacklog\(\): void/,
    );
    expect(app).toContain('await refreshActive()');
    expect(topicCreateView).toContain('<TopicView');
    expect(topicCreateView).toContain('titlePlaceholder="New Topic"');
    expect(topicCreateView).toContain('class="create-action"');
    expect(topicCreateView).toContain('topicAutocompleteDelay');
    expect(topicCreateView).toContain('window.workingMemory.autocompleteTopic');
    expect(topicView).toContain('aria-label="Topic title"');
    expect(topicView).toContain('aria-label="Topic type"');
    expect(topicView).toContain('<HybridMarkdownEditor');
    expect(topicView).toContain('class="title-field"');
    expect(topicView).toContain('class:with-type-picker=');
    expect(topicView).toMatch(/\.title-input\.with-type-picker[^}]*padding-left:\s*60px/s);
    expect(topicView).toMatch(/\.type-picker[^}]*position:\s*absolute[^}]*left:\s*1px/s);
    expect(topicView).toMatch(/\.header-grid[^}]*max-height:\s*160px/s);
    expect(topicView).toMatch(/\.family-scroll[^}]*max-height:\s*112px/s);
    expect(styles).toContain('.document-host.topic-document { padding-top: 8px; }');
    expect(topicCreateView).toContain("error = 'Enter a topic title.'");
    expect(preload).toContain("createTopic: (input) => invoke('topic:create', input)");
    expect(main).toContain("ipcMain.handle('topic:create'");
    expect(main).toContain('workstreams: [workstream]');
    expect(main).toContain('parents: input.parent ? [input.parent] : []');
    expect(styles).toMatch(/\.active-group-add[^}]*color:\s*#ff5ca8[^}]*font-weight:\s*900/s);
    expect(workstreamView).toMatch(/\.add-topic[^}]*color:\s*#ff5ca8[^}]*font-weight:\s*900/s);
  });

  it('configures model profiles and the nine-cell AI routing matrix', () => {
    const app = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/App.svelte'), 'utf8');
    const settings = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/documents/SettingsView.svelte'), 'utf8');
    const preload = readFileSync(resolve(repoRoot, 'desktop-ui/src/preload/index.ts'), 'utf8');
    const main = readFileSync(resolve(repoRoot, 'desktop-ui/src/main/index.ts'), 'utf8');

    expect(settings).toContain('>Models</button>');
    expect(settings).not.toContain('>Instances</button>');
    expect(settings).toContain('>System</button>');
    expect(settings).toContain('>Backend</button>');
    expect(settings).toContain('>Front End</button>');
    expect(settings).toContain('>Container Provider</button>');
    expect(app).toContain("systemTab = 'back-end';\n    openSettings('system');");
    expect(app).toContain('bind:systemTab');
    expect(settings).not.toContain('>Routing matrix</button>');
    expect(settings).toContain('<h2>Routing matrix</h2>');
    expect(settings).not.toContain('>Save</button>');
    expect(app).toContain("settingsSaves.schedule('settings', settingsInput())");
    expect(settings).toContain('>Human</button>');
    expect(settings).toContain('placeholder="Flesh Bag"');
    expect(settings).toContain('Add model profile');
    expect(settings).toContain("id: 'deep', label: 'Deep Thought'");
    expect(settings).toContain('bind:value={routing[`${depth.id}:${speed}`]}');
    expect(settings).toContain("testingProfileId === profile.id ? 'Testing...' : 'Test'");
    expect(app).toContain('settingsDocument(),');
    expect(app).toContain('profiles: modelProfiles.map(modelProfileInput)');
    expect(preload).toContain("testModelProfile: (input) => invoke('config:test-profile', input)");
    expect(main).toContain("ipcMain.handle('config:test-profile'");
    expect(preload).toContain("autocompleteTopic: (input) => invoke('topic:autocomplete', input)");
    expect(main).toContain("resolveModelProfile(config, 'medium', 'complex')");
    expect(main).toContain("resolveModelProfile(config, 'fast', 'simple')");
    expect(main).toContain("ipcMain.handle('topic:autocomplete'");
  });

  it('keeps queue compact while progress and backlog-page cards share disclosure and graph details', () => {
    const activeRail = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/ActiveRail.svelte'), 'utf8');
    const styles = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/style.css'), 'utf8');

    expect(activeRail).toContain("workstreamCard(workstream: PanelWorkstream, sectionStatus: PanelWorkstreamSection['section'], compact: boolean)");
    expect(activeRail).toContain("const expandable = (backlog !== undefined || sectionStatus === 'progress') && hasDetails");
    expect(activeRail).toContain('setNodeAndChildrenExpanded(expanded, workstream)');
    expect(activeRail).toContain('onclick={() => toggleWorkstream(workstream)}');
    expect(activeRail).toContain("class:summary={!backlog && sectionStatus !== 'progress'}");
    expect(activeRail).toContain('data-section-status={sectionStatus}');
    expect(activeRail).toContain("{:else if sectionStatus === 'progress'}");
    expect(activeRail).toContain('{#if expandable && open}');
    expect(activeRail).toContain('workstreamCard(workstream, section.section, section.display');
    expect(activeRail).toContain('class="graph-node-control"');
    expect(activeRail).toContain('class="graph-node-dot"');
    expect(activeRail).toContain('class="graph-node-control graph-node-passive"');
    expect(activeRail).not.toContain("codicon-{open ? 'remove' : 'add'}");
    expect(styles).toMatch(/\.active-card\.summary[^}]*box-shadow:\s*none/s);
    expect(styles).toContain('--graph-color: var(--ws-card-border)');
  });

  it('renders workstream reorder drop targets and insertion feedback', () => {
    const activeRail = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/ActiveRail.svelte'), 'utf8');
    const app = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/App.svelte'), 'utf8');
    const preload = readFileSync(resolve(repoRoot, 'desktop-ui/src/preload/index.ts'), 'utf8');
    const styles = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/style.css'), 'utf8');

    expect(activeRail).toContain('startWorkstreamDrag');
    expect(activeRail).toContain('ondragenter=');
    expect(activeRail).toContain('ondragover=');
    expect(activeRail).toContain('ondrop=');
    expect(activeRail).toContain('class:drop-target=');
    expect(activeRail).toContain('class="active-drop-indicator"');
    expect(activeRail).toContain('await onReorder(id, section, index)');
    expect(activeRail).not.toContain('active-drag-handle');
    expect(activeRail).not.toContain(
      'class="active-card-header"\n      role="group"\n      draggable="true"',
    );
    expect(activeRail).toContain('activeDrag = $bindable(null)');
    expect(app).toContain('bind:activeDrag={activeTreeDrag}');
    expect(activeRail).toContain("activeDrag?.kind === 'topic'");
    expect(activeRail).toContain("activeDrag?.kind === 'workstream'");
    expect(activeRail).toContain('event.preventDefault();');
    expect(activeRail).toContain('window.workingMemory.startResourceDrag(prepared)');
    expect(activeRail).toContain('onResourceDragResult');
    expect(activeRail).toContain("result.status === 'failed'");
    expect(activeRail).not.toContain("result.status === 'started'");
    expect(activeRail).toContain('new ResourceDragPreparationCache');
    expect(activeRail).toContain('resourceDrags.clear()');
    expect(activeRail).toContain('ondragleave={clearExternalDragVisual}');
    expect(activeRail).toContain('onpointermove={clearCompletedNativeDrag}');
    expect(activeRail).toContain('class:dragging={draggingWorkstreamId === workstream.id}');
    expect(preload).toContain("ipcRenderer.send('resource:start-drag'");
    expect(preload).toContain("ipcRenderer.on('resource:drag-result'");
    expect(app).toContain('planWorkstreamReorder(order, id, targetSection, targetIndex)');
    expect(app).toContain('window.workingMemory.reorderWorkstreams(updates)');
    expect(styles).toMatch(/\.active-section\.drop-target[^}]*var\(--desktop-accent\)/s);
    expect(styles).toMatch(/\.active-drop-indicator[^}]*height:\s*0/s);
    expect(styles).toMatch(/\.active-drop-indicator::after[^}]*height:\s*3px/s);
  });

  it('shows runtime desktop build identity in a global status bar with timestamp diagnostics', () => {
    const activeRail = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/ActiveRail.svelte'), 'utf8');
    const app = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/App.svelte'), 'utf8');
    const styles = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/style.css'), 'utf8');
    const viteConfig = readFileSync(resolve(repoRoot, 'desktop-ui/electron.vite.config.ts'), 'utf8');

    expect(viteConfig).toContain('__WM_BUILD_TIMESTAMP__');
    expect(viteConfig).toContain('new Date().toISOString()');
    expect(activeRail).not.toContain('desktopBuildLabel');
    expect(activeRail).not.toContain('DESKTOP_BUILD_TIMESTAMP');
    expect(app).toContain('class="desktop-status-bar"');
    expect(app).toContain('class="desktop-build-status">{desktopBuildLabel}');
    expect(app).toContain('window.workingMemory.getDesktopBuildInfo()');
    expect(app).toContain('title={`Built ${DESKTOP_BUILD_TIMESTAMP}`}');
    expect(styles).toMatch(/\.desktop-status-bar\s*{[^}]*grid-column:\s*1\s*\/\s*-1/s);
  });

  it('keeps canonical Runner views independent of the legacy host-task flag and exposes instance feature settings', () => {
    const app = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/App.svelte'), 'utf8');
    const settings = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/documents/SettingsView.svelte'), 'utf8');
    expect(app).toContain('id="desktop-tab-host-tasks"');
    expect(app).toContain("reference.kind === 'host-task'");
    expect(app).not.toContain("reference.kind === 'host-task' && instanceFeatures.hostTasks");
    expect(app).not.toContain("activeDocument?.kind === 'host-task' && instanceFeatures.hostTasks");
    expect(app).toContain('<RunnerEditor');
    expect(app).not.toContain('onAdd={addHostTask}');
    expect(app).not.toContain("documentError = 'Host tasks is turned off.");
    expect(app).toContain("['log', 'container-apps', 'flows', 'host-tasks', 'connections']");
    expect(app).toContain('onFeaturesChanged={applyFeatures}');
    expect(settings).toContain("tab === 'features'");
    expect(settings).toContain('<FeaturesView');
  });

  it('subdues closed topics without rendering topic status text or muting alerts', () => {
    const styles = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/style.css'), 'utf8');
    const activeRail = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/ActiveRail.svelte'), 'utf8');

    expect(activeRail).toContain("class:closed={node.status === 'closed'}");
    expect(activeRail).not.toContain('{node.status}');
    expect(styles).toMatch(/\.active-row\.closed \.active-open\s*{[^}]*color:\s*var\(--desktop-active-muted\)/s);
    expect(styles).not.toMatch(/\.active-row\.closed\s*{[^}]*opacity:/s);
  });

  it('uses border-integrated six-pixel rail resize targets', () => {
    const styles = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/style.css'), 'utf8');

    expect(styles).toMatch(/\.shell[^}]*grid-template-columns:\s*var\(--active-rail-width\) 0 minmax\(320px, 1fr\) 0 var\(--chat-rail-width\)/s);
    expect(styles).toMatch(/\.rail-splitter[^}]*width:\s*6px[^}]*background:\s*transparent/s);
    expect(styles).toMatch(/\.rail-splitter::after[^}]*width:\s*1px[^}]*background:\s*var\(--desktop-active-border\)/s);
    expect(styles).not.toMatch(/\.rail-splitter[^}]*background:\s*#303030/s);
  });

  it('uses pink Active section bars as accessible vertical resize handles', () => {
    const styles = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/style.css'), 'utf8');
    const activeRail = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/ActiveRail.svelte'), 'utf8');

    expect(styles).toMatch(/\.active-section-header[^}]*background:\s*var\(--desktop-accent\)/s);
    expect(styles).toMatch(/\.active-section-heading\.resizable[^}]*cursor:\s*row-resize[^}]*touch-action:\s*none/s);
    expect(activeRail).toContain("role={section.section === 'progress' ? 'separator' : undefined}");
    expect(activeRail).toContain("aria-orientation={section.section === 'progress' ? 'horizontal' : undefined}");
    expect(activeRail).toContain('onpointerdown=');
    expect(activeRail).toContain('resizeSectionWithKeyboard');
  });

  it('renders backlog workstreams above topics on the backlog page rather than in the left rail', () => {
    const view = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/documents/TopicBacklogView.svelte'), 'utf8');
    const rail = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/ActiveRail.svelte'), 'utf8');
    const app = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/App.svelte'), 'utf8');
    const styles = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/style.css'), 'utf8');

    expect(rail).toContain("sections.filter(section => section.section !== 'backlog')");
    expect(rail).toContain('{#each railSections as section');
    expect(rail).toContain('onclick={onOpenTopicBacklog}');
    expect(rail).toContain('backlogWorkstreams.length + (data?.topicBacklog?.length ?? 0)');
    expect(styles).toMatch(/\.active-sections\s*{[^}]*grid-template-rows:\s*minmax\(76px, auto\) minmax\(120px, 1fr\);/s);
    expect(rail.indexOf('{#each backlog.workstreams')).toBeLessThan(rail.indexOf('{#each backlog.topics'));
    expect(view).toContain('<ActiveRail {...treeProps} {backlog} {expanded} bind:activeDrag />');
    expect(rail).toContain("unreadResponseCount(unreadResponses, 'workstream', workstream.id");
    expect(rail).toContain('No workstreams are on the backlog.');
    expect(rail).toContain('Every open topic belongs to an active workstream.');
    expect(app).toContain('? topicBacklogDocument(panel)');
    expect(app).toContain('treeProps={activeTreeProps}');
    expect(app).toContain('restoreLocalDocumentTab(reference, activePanel, instanceFeatures.hostTasks, instanceFeatures.search)');
  });

  it('keeps selected-document context and composer in a stable center-stage row', () => {
    const styles = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/style.css'), 'utf8');
    const app = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/App.svelte'), 'utf8');

    expect(app).toContain('const currentChatContext = $derived(chatContextForDocument(contextDocument));');
    expect(app).toContain('class="composer-context"');
    expect(app).toContain('{currentChatContext.kind}');
    expect(app).toContain('{currentChatContext.title}');
    expect(styles).toMatch(/\.main[^}]*grid-template-rows:\s*minmax\(0, 1fr\) auto auto/s);
    expect(styles).toMatch(/\.stage-content[^}]*overflow:\s*auto/s);
    expect(styles).toMatch(/\.chat-rail[^}]*grid-template-rows:\s*auto minmax\(0, 1fr\)/s);
    expect(styles).toMatch(/\.conversation[^}]*overflow-y:\s*auto/s);
    expect(styles).toMatch(/\.composer-context[^}]*text-overflow:\s*ellipsis/s);
    expect(styles).toMatch(/\.composer-shell[^}]*background:\s*#eceaec/s);
    expect(app.indexOf('<main class="main">')).toBeLessThan(app.indexOf('<div class="composer-shell">'));
    expect(app.indexOf('<div class="composer-shell">')).toBeLessThan(app.indexOf('<aside class="chat-rail">'));
  });

  it('renders stable selectable document tabs without duplicate-open stack navigation', () => {
    const app = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/App.svelte'), 'utf8');
    const styles = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/style.css'), 'utf8');

    expect(app).toMatch(/class="document-tabs"\s+role="tablist"/);
    expect(app).toContain('role="tab"');
    expect(app).toContain('aria-selected={key === selectedDocumentKey}');
    const documentHost = app.slice(app.indexOf('<div class="document-stage">'), app.indexOf('<section class="empty-state">'));
    expect(documentHost).toContain('ContainerAppDetail');
    expect(documentHost).toContain("activeDocument?.kind === 'container-app'");
    expect(app).toContain('onclick={() => closeDocument(key)}');
    expect(app).toContain('openDocumentTab(documentTabsState(), document, preview)');
    expect(app).toContain('oncontextmenu={(event) => void openDocumentTabMenu(event, key)}');
    expect(app).toContain('<span>Close Others</span>');
    expect(app).toContain('<span>Close to the Right</span>');
    expect(app).toContain("closeOtherDocumentTabs(state, key)");
    expect(app).toContain("closeDocumentTabsToRight(state, key)");
    expect(styles).toMatch(/\.document-tabs[^}]*height:\s*38px[^}]*overflow-x:\s*auto/s);
    expect(styles).toMatch(/\.document-tab-menu[^}]*position:\s*fixed[^}]*z-index:\s*30/s);
  });

  it('wires preview promotion before authored state, without promoting ordinary navigation', () => {
    const app = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/App.svelte'), 'utf8');
    const styles = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/style.css'), 'utf8');
    const functionBody = (name: string) => {
      const start = app.indexOf(`function ${name}(`);
      expect(start).toBeGreaterThan(-1);
      return app.slice(start, app.indexOf('\n  }', start));
    };
    expect(app).toContain('class:preview={key === previewDocumentKey}');
    expect(styles).toContain('.document-tab.preview .document-tab-label { font-style: italic; }');
    expect(app).toContain('title={documentTabTooltip(document, key === previewDocumentKey)}');
    expect(app).toContain('ondblclick={() => promoteDocument(key)}');
    expect(app).toContain('use:promoteOnDocumentInput={() => promoteDocument()}');
    for (const name of ['saveTopic', 'saveWorkstream', 'mutate', 'updateComposerDraft', 'attachImages',
      'addComposerImages', 'attachContainerAppResource', 'selectMention', 'captureCameraImage',
      'addModelProfile', 'removeModelProfile']) {
      expect(functionBody(name)).toContain('promoteDocument(');
    }
    expect(functionBody('addComposerImages').indexOf('promoteDocument()'))
      .toBeLessThan(functionBody('addComposerImages').indexOf('await attachImages(files)'));
    expect(functionBody('attachImages').indexOf('promoteDocument()'))
      .toBeLessThan(functionBody('attachImages').indexOf('await file.arrayBuffer()'));
    expect(functionBody('createTopic')).toContain('await createTopicFromDraft(draft, window.workingMemory)');
    expect(functionBody('createTopic').indexOf('promoteDocument(draftKey)'))
      .toBeLessThan(functionBody('createTopic').indexOf('await createTopicFromDraft'));
    for (const name of ['selectDocument', 'refreshOpenDocument', 'handleConversationScroll']) {
      expect(functionBody(name)).not.toContain('promoteDocument(');
    }
    const resourceOpen = functionBody('openResource');
    expect(resourceOpen).toContain('preview = true');
    for (const promotion of resourceOpen.split('\n').filter(line => line.includes('promoteDocument('))) {
      expect(promotion).toContain('if (!preview)');
    }
    expect(functionBody('openResource')).toContain('if (!isCurrent() || generation !== environmentGeneration) return;');
    expect(functionBody('openResource').indexOf('if (!isCurrent()'))
      .toBeLessThan(functionBody('openResource').indexOf('const next = openDocumentTab'));
    expect(functionBody('selectDocument')).toContain('documentOpens.invalidate()');
    expect(functionBody('closeDocument')).toContain('documentOpens.invalidate()');
    expect(functionBody('resetEnvironmentState')).toContain('documentOpens.invalidate()');
    expect(app).toContain('{#key selectedDocumentKey}');
    expect(app).toContain('onSaveTopic={saveTopic.bind(null, activeDocument)}');
    expect(app).toContain('onCreate={createTopic.bind(null, activeDocument as TopicCreateDraftVM)}');
    const editor = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/documents/HybridMarkdownEditor.svelte'), 'utf8');
    expect(editor).toContain('const sourceView = view;');
    expect(editor).toContain('if (view !== sourceView) {');
    expect(editor).toContain('const applyInput = onInput;');
    expect(editor).toContain('applyInput(`${before}${inserted}${after}`);');
    const topic = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/documents/TopicView.svelte'), 'utf8');
    expect(topic).toContain('onInput={updateBody.bind(null, topic, onSaveTopic)}');
    expect(topic).toContain('const target = topic;');
    expect(topic).toContain('const save = onSaveTopic;');
  });

  it('owns backlog expansion outside keyed document views and resets it at tab/environment boundaries', () => {
    const app = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/App.svelte'), 'utf8');
    const backlog = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/documents/TopicBacklogView.svelte'), 'utf8');
    const rail = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/ActiveRail.svelte'), 'utf8');
    expect(app).toContain('const backlogExpanded = new SvelteSet<string>()');
    expect(app).toContain('expanded={backlogExpanded}');
    expect(app).toContain("if (!documents.some(document => document.kind === 'topic-backlog')) backlogExpanded.clear()");
    const reset = app.slice(app.indexOf('function resetEnvironmentState()'), app.indexOf('async function switchEnvironment('));
    expect(reset).toContain('backlogExpanded.clear()');
    expect(backlog).toContain('<ActiveRail {...treeProps} {backlog} {expanded}');
    expect(rail).toContain('expanded = new SvelteSet<string>()');
  });

  it('shares scoped message rendering and targets stable history elements', () => {
    const app = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/App.svelte'), 'utf8');
    const recent = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/RecentMessages.svelte'), 'utf8');
    const entry = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/MessageEntry.svelte'), 'utf8');
    const timeline = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/MessageTimeline.svelte'), 'utf8');
    const focus = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/chatRunFocus.ts'), 'utf8');
    const styles = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/style.css'), 'utf8');
    const previewIndex = app.indexOf('<RecentMessages');
    const composerIndex = app.indexOf('<div class="composer-shell">');
    const chatRailIndex = app.indexOf('<aside class="chat-rail">');

    expect(recent).toContain("['topic', 'workstream'].includes(normalizeScopeKind(context?.kind ?? ''))");
    expect(recent).toContain('scopedMessageRows(runs, previewMessages, context, document)');
    expect(recent).toContain('aria-label="Recent messages"');
    expect(recent).toContain('<span>Recent messages</span>');
    expect(app).toContain('scopePreviewExpanded = true;');
    expect(timeline).toContain('{#each visibleRows as row, index (row.key)}');
    expect(recent).toContain('Expand for all messages and details');
    expect(app).toContain('bind:expanded={scopePreviewExpanded}');
    expect(recent).toContain('<MessageTimeline');
    expect(entry).toContain('class="user-entry"');
    expect(entry).toContain('humanInitials(humanName)');
    expect(app).not.toContain('<small>{run.assistantText ?? assistantFallback(run)}</small>');
    expect(app).not.toContain('Selected file:');
    expect(app).not.toContain('Current scope');
    expect(previewIndex).toBeGreaterThan(app.indexOf('<main class="main">'));
    expect(previewIndex).toBeLessThan(composerIndex);
    expect(composerIndex).toBeLessThan(chatRailIndex);
    expect(app.slice(chatRailIndex)).not.toContain('class="scope-preview"');
    expect(recent).toContain('No messages for this scope.');
    expect(app).toContain("activateLog: () => activateHeaderTab('log')");
    expect(app).toContain('expandChatRail: () => (chatRailCollapsed = false)');
    expect(app).toContain('getTarget: () => document.getElementById(chatRunDomId(run))');
    expect(focus.indexOf('dependencies.activateLog();')).toBeLessThan(focus.indexOf('await dependencies.afterRender();'));
    expect(focus).toContain('const target = dependencies.getTarget();');
    expect(app).toContain("scroller.addEventListener('scrollend', finish, { once: true });");
    expect(app).toContain('idleTimer = window.setTimeout(finish, 120);');
    expect(focus).toContain('const needsScroll = scrollerBounds');
    expect(focus).toContain('dependencies.waitForScrollEnd(scroller)');
    expect(focus).toContain("target.scrollIntoView({ behavior: 'smooth', block: 'center' });");
    expect(focus).toContain('await scrollFinished;');
    expect(focus).toContain('target.focus({ preventScroll: true });');
    expect(app).toContain("target.classList.remove('preview-attention');");
    expect(app).toContain('void target.offsetWidth;');
    expect(app).toContain("target.classList.add('preview-attention');");
    expect(app).toContain("target.addEventListener('animationend', finish, { once: true });");
    expect(app).toContain("target?.classList.remove('preview-attention');");
    expect(entry).toContain('id={attachRunIds && run ? chatRunDomId(run) : undefined}');
    expect(app).toContain('tabindex="-1"');
    expect(styles).toMatch(/\.chat-run\.preview-attention::after[^}]*z-index:\s*2[^}]*border:\s*2px solid var\(--desktop-accent-strong\)[^}]*animation:\s*chat-run-attention \.55s ease-in-out 2/s);
    expect(styles).toContain('@keyframes chat-run-attention');
    expect(styles).toMatch(/@keyframes chat-run-attention[^]*50%[^}]*opacity:\s*1/s);
    expect(styles).toMatch(/@media \(prefers-reduced-motion: reduce\)[^{]*{[^}]*\.chat-run\.preview-attention::after[^}]*animation:\s*none/s);
  });

  it('persists an environment-scoped unsent composer draft and uses instructional placeholder text', () => {
    const app = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/App.svelte'), 'utf8');

    expect(app).not.toContain('Show me the 0.15.0 roadmap workstream');
    expect(app).toContain('placeholder="Write a command to interact with Working Memory"');
    expect(app).toContain('oninput={handleComposerInput}');
    expect(app).toContain('readComposerDraft(localStorage, selectedEnvironment?.id)');
    expect(app).toContain("writeComposerDraft(localStorage, selectedEnvironment?.id, '')");
  });

  it('always sends attached images to the model and delegates topic saves to the agent', () => {
    const app = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/App.svelte'), 'utf8');

    expect(app).toContain('const promptImages = images;');
    expect(app).not.toContain('saveComposerImagesToTopic');
    expect(app).not.toContain('Save image');
    expect(app).not.toContain('Send to AI');
    expect(app).not.toContain('sendToAi');
    expect(app).not.toContain('insertIntoDocument');
    expect(app).not.toContain('image.file.arrayBuffer()');
    expect(app).toContain('id: image.attachment.id');
    expect(app).toContain('filename: image.attachment.filename');
    expect(app).toContain('mimeType: image.attachment.mimeType');
    expect(app).not.toContain('attachment: image.attachment,');
    expect(app.indexOf('const submission = submitChat(')).toBeLessThan(app.indexOf("input = '';", app.indexOf('const submission = submitChat(')));
    expect(app.indexOf("input = '';", app.indexOf('const submission = submitChat('))).toBeLessThan(app.indexOf('await submission;'));
  });

  it('exposes an accessible, mouse-selectable Container App mention list without stealing composer focus', () => {
    const app = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/App.svelte'), 'utf8');
    const styles = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/style.css'), 'utf8');

    expect(app).toContain('role="combobox"');
    expect(app).toContain('aria-autocomplete="list"');
    expect(app).toContain('aria-activedescendant=');
    expect(app).toContain('aria-describedby="mention-instructions"');
    expect(app).toContain('role="listbox"');
    expect(app).toContain('role="option"');
    expect(app).toContain('No Container Apps match');
    expect(app).toContain("'MCP ready' : 'No MCP endpoint'");
    expect(app).toContain('onmousedown={(event) => event.preventDefault()}');
    expect(app).toContain('onclick={() => void selectMention(app)}');
    expect(app).toContain('composerTextarea?.setSelectionRange(replacement.caret, replacement.caret)');
    expect(app).toContain('mentionKeyEventAction(event, mentionOpen, mentionApps.length, mentionActiveIndex)');
    expect(app).toMatch(/async function send\(\)[^]*closeMentionCompletion\(\);[^]*const submission = submitChat\(/);
    expect(app).toContain('conversationPinned = true;\n    closeMentionCompletion();');
    expect(styles).toMatch(/\.mention-popup[^}]*position:\s*absolute/);
  });

  it('keeps the chat pinned only while the reader remains at the bottom', () => {
    const styles = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/style.css'), 'utf8');
    const app = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/App.svelte'), 'utf8');

    expect(app).toContain('bind:this={conversationElement}');
    expect(app).toContain('onscroll={handleConversationScroll}');
    expect(app).toContain('if (shouldStick) scrollConversationToBottom()');
    expect(app).toContain('class="new-message-indicator"');
    expect(app).toContain('aria-label="Jump to newest message"');
    expect(styles).toMatch(/\.conversation-shell[^}]*position:\s*relative/s);
    expect(styles).toMatch(/\.new-message-indicator[^}]*position:\s*absolute/s);
  });

  it('shows the selected port instead of Active and rediscovers before environment selection', () => {
    const styles = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/style.css'), 'utf8');
    const activeRail = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/ActiveRail.svelte'), 'utf8');
    const app = readFileSync(resolve(repoRoot, 'desktop-ui/src/renderer/App.svelte'), 'utf8');

    expect(activeRail).not.toContain('<strong>Active</strong>');
    expect(activeRail).toContain("{selectedEnvironment?.displayName ?? 'No server'}");
    expect(activeRail).toContain('class="environment-trigger"');
    expect(activeRail).toContain('await onDiscoverEnvironments()');
    expect(activeRail).toContain('role="menuitemradio"');
    expect(app).toContain('window.workingMemory.switchEnvironment(mcpUrl)');
    const switching = app.slice(app.indexOf('async function switchEnvironment('), app.indexOf('function loadConfig('));
    expect(switching).toContain('if (!await refreshInstanceConnection()) return;');
    expect(switching).toContain('await loadAuthenticatedWorkspace();');
    expect(styles).toMatch(/\.environment-trigger[^}]*grid-template-columns:\s*16px minmax\(0, 1fr\) 14px/s);
  });
});