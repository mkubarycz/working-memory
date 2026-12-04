import { expect, it } from 'vitest';
import { createServer } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

function fixtureModuleSpecifier(filename: string): string {
  return JSON.stringify(`/@fs/${filename.replaceAll('\\', '/')}`);
}

it.each([
  ['C:\\Working Memory\\shared\\panelData.ts', '/@fs/C:/Working Memory/shared/panelData.ts'],
  ['C:\\quoted"name\\workstreamViewModel.ts', '/@fs/C:/quoted"name/workstreamViewModel.ts'],
  ['/Users/test/shared/panelData.ts', '/@fs//Users/test/shared/panelData.ts'],
])('quotes portable Vite filesystem imports for %s', (filename, expected) => {
  expect(fixtureModuleSpecifier(filename)).toBe(JSON.stringify(expected));
  expect(JSON.parse(fixtureModuleSpecifier(filename))).toBe(expected);
});

it.skipIf(process.platform === 'linux' && !process.env.DISPLAY)(
  'delivers rail expansion restoration, pinned navigation, scoped autosaves, filtering and moves in the actual App',
  async () => {
    const executable: unknown = createRequire(import.meta.url)('electron');
    if (typeof executable !== 'string') throw new Error('Electron executable is unavailable.');
    const directory = await mkdtemp(join(tmpdir(), 'working-memory-preferences-browser-'));
    const fixture = `
      import { mount } from 'svelte';
      import App from '/src/renderer/App.svelte';
      import { buildWorkstreamPanels } from ${fixtureModuleSpecifier(fileURLToPath(new URL('../../shared/panelData.ts', import.meta.url)))};
      import { loadWorkstreamViewModel } from ${fixtureModuleSpecifier(fileURLToPath(new URL('../../shared/viewModels/workstreamViewModel.ts', import.meta.url)))};
      import '/src/renderer/style.css';
      const ws = (id, title, status) => ({ id, title, status, position: 0, closure: null,
        opened_at: 1, updated_at: 1, closed_at: null, resourceVersion: 1 });
      const topic = (id, title, status, parents = []) => ({ id, title, status, parents,
        body: '', topicType: 'type', workstreams: ['inbox', 'first'], focusedWorkstreams: [],
        created_at: 1, updated_at: 1, resourceVersion: 1 });
      const state = window.__preferences = { saves: [], topicSaves: [], transfers: [], removals: [], createdWorkstreams: [],
        creationAttempts: [], autocompleteCalls: 0, reads: [], reparents: [], nativeDrags: [],
        workstreams: [ws('first', 'First', 'progress'), ws('inbox', 'Inbox', 'backlog'),
          ws('target', 'Target', 'progress'), ws('later', 'Later', 'backlog')],
        topics: [topic('closed', 'Closed parent', 'closed'),
          topic('child', 'Open child', 'open', ['closed']), topic('copy', 'Copy me', 'open'),
          topic('menu-parent', 'Menu parent', 'open'),
          topic('menu-child', 'Menu child', 'open', ['menu-parent']),
          { ...topic('menu-orphan', 'Menu orphan', 'open'), workstreams: [] },
          { ...topic('new-orphan', 'New orphan', 'open'), workstreams: [] },
          { ...topic('backlog-new', 'Backlog destination', 'open'), workstreams: ['later'] },
          { ...topic('reparent', 'Reparent me', 'open'), workstreams: ['target'] }],
      };
      const client = {
        wsRead: async ({ id } = {}) => state.workstreams.filter(ws => !id || ws.id === id),
        topicRead: async ({ workstream } = {}) => state.topics.filter(topic => !workstream || topic.workstreams.includes(workstream)),
        topicTypeRead: async () => [], agentMessageRead: async () => [],
      };
      const load = id => loadWorkstreamViewModel(client, id);
      const loadTopic = id => {
        const value = state.topics.find(topic => topic.id === id);
        const relation = id => ({ id, title: state.workstreams.find(ws => ws.id === id)?.title || id,
          agentMessageCount: 0, agentMessageSeverity: null });
        return { ...value, kind: 'topic', typeMeta: null, topicTypes: [{ id: 'type', label: 'Topic', icon: 'symbol-key', description: '' }],
          createdAt: 1, updatedAt: 1, editable: true, parents: [], children: [],
          workstreams: value.workstreams.map(relation), focusedWorkstreams: [], agentMessages: [] };
      };
      const environment = { id: 'preferences-test', port: 7717, displayName: 'Preferences test',
        mcpUrl: 'http://127.0.0.1:7717/mcp', source: 'sandbox' };
      const otherEnvironment = { ...environment, id: 'other-preferences-test', port: 7719,
        displayName: 'Other preferences test', mcpUrl: 'http://127.0.0.1:7719/mcp' };
      const environments = [environment, otherEnvironment];
      let selectedEnvironment = environment;
      if (sessionStorage.getItem('unseen-workstream')) {
        sessionStorage.removeItem('unseen-workstream');
        state.workstreams.push(ws('unseen', 'Unseen', 'progress'));
        state.topics.push({ ...topic('unseen-topic', 'Unseen topic', 'open'), workstreams: ['unseen'] });
      }
      localStorage.setItem('working-memory.desktop.document-tabs:v1:preferences-test', JSON.stringify({
        version: 1, tabs: [{ kind: 'workstream', identifier: 'first' }], selectedKey: 'workstream:first',
      }));
      window.workingMemory = {
        getDesktopBuildInfo: async () => null,
        getConfig: async () => ({ endpoint: '', model: '', hasApiKey: false,
          credentialStorage: 'session', humanName: '', profiles: [], routing: {} }),
        getOpenAiHealth: async () => ({ state: 'unreachable', result: 'Not configured', observedAt: Date.now() }),
        discoverEnvironments: async () => ({ environments, selected: selectedEnvironment }),
        switchEnvironment: async mcpUrl => {
          selectedEnvironment = environments.find(value => value.mcpUrl === mcpUrl);
          return { environments, selected: selectedEnvironment };
        },
        getInstanceIdentity: async () => ({ environment: selectedEnvironment.mcpUrl.replace('/mcp', ''),
          passwordConfigured: true, passwordHint: '', setupAvailable: true, authenticated: true }),
        onInstanceAuthenticationChanged: () => () => {},
        onOpenResource: listener => { state.open = listener; return () => {}; },
        openResource: async (kind, id) => {
          state.reads.push({ kind, id });
          return kind === 'topic' ? loadTopic(id) : load(id);
        },
        onDocumentChanges: () => () => {},
        onResourceDragResult: () => () => {},
        prepareResourceDrag: async () => ({ filename: 'context.md', filePath: '/tmp/context.md', fileUrl: 'file:///tmp/context.md' }),
        startResourceDrag: prepared => state.nativeDrags.push(prepared),
        getBackendHealth: async () => ({ state: 'healthy', endpoint: environment.mcpUrl,
          result: 'OK', observedAt: Date.now(), source: 'sandbox' }),
        getActivePanel: async () => {
          if (sessionStorage.getItem('delay-panel')) {
            sessionStorage.removeItem('delay-panel');
            await new Promise(resolve => state.finishPanel = resolve);
          }
          return buildWorkstreamPanels({ available: true, workstreams: state.workstreams, topics: state.topics }).active;
        },
        getChatHistory: async input => { state.scope = input; return { journals: [] }; },
        getAgentMessages: async () => [], listContainerApps: async () => [],
        getInstanceFeatures: async () => ({ hostTasks: false, search: true }),
        getRelatedTopics: async () => ({ state: 'ready', limited: false, results: [{
          id: 'reparent', title: 'Reparent me', excerpt: 'A related topic.', similarity: 0.8, evidence: 'semantic', alreadyLinked: false,
        }] }),
        listTopicTypes: async () => [{ id: 'type', label: 'Topic', icon: 'symbol-key', description: '' }],
        createTopic: async input => {
          state.createdTopic = input;
          state.topics.push({ ...topic('new-child', input.title, 'open', [input.parent]), workstreams: [input.workstream] });
          return loadTopic('new-child');
        },
        autocompleteTopic: async () => {
          state.autocompleteCalls++;
          throw new Error('Transfers must not request AI autocomplete');
        },
        createWorkstream: async title => {
          state.creationAttempts.push(title);
          if (!title || title.length > 120) throw new Error('Invalid workstream title length');
          if (state.delayNextCreate) {
            state.delayNextCreate = false;
            await new Promise(resolve => state.finishCreate = resolve);
          }
          if (state.failNextCreate) {
            state.failNextCreate = false;
            throw new Error('Test create failed');
          }
          const value = ws('new-' + state.createdWorkstreams.length, title, 'progress');
          state.createdWorkstreams.push(value);
          state.workstreams.push(value);
          return { id: value.id, title };
        },
        listSearchWorkstreams: async () => state.workstreams.map(({ id, title }) => ({ id, title })),
        addSearchTopicToWorkstream: async (id, workstream) => {
          state.addedTopic = { id, workstream };
          const value = state.topics.find(topic => topic.id === id);
          value.workstreams = [...new Set([...value.workstreams, workstream])];
        },
        getInstanceAccess: async () => ({ requests: [], clients: [] }),
        startDocumentChanges: async () => {},
        saveTopic: async (id, patch) => {
          state.topicSaves.push({ id, patch });
          if (state.delayNextTopicSave) {
            state.delayNextTopicSave = false;
            await new Promise(resolve => state.finishTopicSave = resolve);
          }
          const value = state.topics.find(topic => topic.id === id);
          Object.assign(value, patch); value.resourceVersion++;
          return loadTopic(id);
        },
        saveWorkstream: async (id, patch) => {
          state.saves.push({ id, patch });
          if (patch.title === 'Inbox' && id !== 'inbox') throw new Error('Inbox is reserved for the Inbox workstream.');
          if (state.delayNextSave) {
            state.delayNextSave = false;
            await new Promise(resolve => state.finishSave = resolve);
          }
          if (state.failNextSave) {
            state.failNextSave = false;
            throw new Error('Test save failed');
          }
          const ws = state.workstreams.find(ws => ws.id === id);
          Object.assign(ws, patch); ws.resourceVersion++;
          return load(id);
        },
        reparentTopic: async (id, parent) => {
          state.reparents.push({ id, parent });
          state.topics.find(topic => topic.id === id).parents = parent ? [parent] : [];
        },
        invokeAction: async (target, command, args) => {
          structuredClone(args);
          if (command === 'workingMemory.topic.removeFromWorkstream') {
            const value = state.topics.find(topic => topic.id === args[0].topicId);
            state.removals.push({ target, ...args[0] });
            value.workstreams = value.workstreams.filter(id => id !== target);
            value.focusedWorkstreams = value.focusedWorkstreams.filter(id => id !== target);
            return load(target);
          }
          if (command !== 'workingMemory.topic.transfer') throw new Error('Unexpected action: ' + command);
          const request = { target, ...args[0] };
          state.transfers.push(request);
          if (state.failNextTransfer) {
            state.failNextTransfer = false;
            throw new Error('Test transfer failed');
          }
          const topic = state.topics.find(topic => topic.id === request.topicId);
          topic.workstreams = [...new Set([...topic.workstreams.filter(id => !request.move || id !== request.sourceWorkstream), target])];
          return load(target);
        },
      };
      mount(App, { target: document.body });
    `;
    const server = await createServer({
      configFile: false, root: fileURLToPath(new URL('..', import.meta.url)), cacheDir: join(directory, 'vite-cache'),
      optimizeDeps: { include: [
        'svelte', '@codemirror/commands', '@codemirror/lang-markdown', '@codemirror/language',
        '@lezer/highlight', '@lezer/markdown', '@codemirror/state', '@codemirror/view',
        '@codemirror/lang-javascript', '@codemirror/lang-json', '@lezer/javascript', '@xyflow/svelte',
        '@dagrejs/dagre', 'embla-carousel-svelte', 'embla-carousel-wheel-gestures', 'embla-carousel-class-names',
        'chrono-node', 'markdown-it', 'turndown', 'zod',
      ] },
      plugins: [svelte(), {
        name: 'preferences-browser-fixture',
        resolveId: id => id === '/preferences-fixture.js' ? '\0preferences-fixture' : undefined,
        load: id => id === '\0preferences-fixture' ? fixture : undefined,
        configureServer(server) {
          server.middlewares.use((req, res, next) => {
            if (req.url !== '/preferences-test.html') { next(); return; }
            res.setHeader('content-type', 'text/html');
            res.end('<!doctype html><html><body><script type="module" src="/preferences-fixture.js"></script></body></html>');
          });
        },
      }],
      server: { host: '127.0.0.1', port: 0 }, appType: 'custom',
    });
    try {
      await server.listen();
      await server.transformRequest('/preferences-fixture.js');
      await server.waitForRequestsIdle();
      const address = server.httpServer?.address();
      if (!address || typeof address === 'string') throw new Error('Preferences fixture did not bind a TCP port.');
      const script = join(directory, 'preferences-test.cjs');
      await writeFile(script, `
        const { app, BrowserWindow } = require('electron');
        const assert = require('node:assert/strict');
        const { once } = require('node:events');
        app.setPath('userData', ${JSON.stringify(join(directory, 'profile'))});
        app.on('window-all-closed', () => {});
        app.whenReady().then(async () => {
          const window = new BrowserWindow({ show: false, width: 1400, height: 900 });
          window.webContents.on('console-message', event => console.error(event.message));
          const evaluate = code => window.webContents.executeJavaScript(code).catch(error => {
            throw new Error('Renderer execution failed: ' + code + '\\n' + error.message);
          });
          const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
          async function wait(code) {
            const until = Date.now() + 10_000;
            while (Date.now() < until) { if (await evaluate(code)) return; await delay(20); }
            throw new Error('Timed out: ' + code + '\\nFocus: ' + await evaluate('document.activeElement?.outerHTML.slice(0, 600)') + '\\n' + await evaluate('document.body.innerText'));
          }
          async function preference(label) {
            await evaluate(\`[...document.querySelectorAll('.workstream-preferences label')].find(label => label.textContent.includes(\${JSON.stringify(label)})).querySelector('input').click()\`);
          }
          async function subtab(label) {
            await evaluate(\`[...document.querySelectorAll('[aria-label="Workstreams"] [role=tab]')].find(tab => tab.textContent === \${JSON.stringify(label)}).click()\`);
          }
          async function dragTopic(id, ctrlKey = false) {
            return evaluate(\`(() => {
              const from = [...document.querySelectorAll('.tree-link')].find(row => row.textContent.includes(\${JSON.stringify(id)}));
              const target = document.querySelector('.active-rail [data-workstream=target] .active-card-header');
              const dataTransfer = new DataTransfer();
              from.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer }));
              const event = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer, ctrlKey: \${ctrlKey} });
              target.dispatchEvent(event);
              target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer, ctrlKey: \${ctrlKey} }));
              from.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer }));
              return { accepted: event.defaultPrevented, markdown: dataTransfer.getData('text/markdown') };
            })()\`);
          }
          await window.loadURL('http://127.0.0.1:${address.port}/preferences-test.html');
          await wait('document.querySelector(".title-input")?.value === "First"');
          const expansionKey = 'working-memory.desktop.workstream-expansion:v1:preferences-test';
          const otherExpansionKey = 'working-memory.desktop.workstream-expansion:v1:other-preferences-test';
          const expansion = id => \`document.querySelector('.active-rail [data-workstream="\${id}"] > .active-card-header > .active-twistie')\`;
          const isExpanded = id => \`\${expansion(id)}?.getAttribute('aria-expanded') === 'true'\`;
          async function toggleWorkstream(id) {
            await evaluate(\`\${expansion(id)}.click()\`);
          }
          async function switchEnvironment(label) {
            await evaluate('document.querySelector(".environment-trigger").click()');
            await wait('!!document.querySelector(".environment-menu [role=menuitemradio]")');
            await evaluate(\`[...document.querySelectorAll('.environment-menu [role=menuitemradio]')].find(button => button.textContent.trim() === \${JSON.stringify(label)}).click()\`);
            await wait(\`document.querySelector('.environment-trigger strong')?.textContent === \${JSON.stringify(label)} && !!\${expansion('first')}\`);
          }
          assert.equal(await evaluate(isExpanded('first')), true);
          assert.equal(await evaluate(isExpanded('target')), true);
          assert.equal(await evaluate(\`localStorage.getItem('\${expansionKey}')\`), null, 'Startup must not persist defaults');
          await evaluate(\`localStorage.setItem('\${expansionKey}', '{"not-loaded":false}')\`);
          await toggleWorkstream('first');
          await toggleWorkstream('target');
          await toggleWorkstream('target');
          const savedExpansion = { 'not-loaded': false, first: false, target: true };
          assert.deepEqual(await evaluate(\`JSON.parse(localStorage.getItem('\${expansionKey}'))\`), savedExpansion);
          await evaluate('sessionStorage.setItem("delay-panel", "true"); sessionStorage.setItem("unseen-workstream", "true")');
          await window.loadURL('http://127.0.0.1:${address.port}/preferences-test.html');
          await wait('typeof window.__preferences?.finishPanel === "function"');
          assert.deepEqual(await evaluate(\`JSON.parse(localStorage.getItem('\${expansionKey}'))\`), savedExpansion,
            'An unloaded panel must not clobber valid preferences');
          await evaluate('window.__preferences.finishPanel()');
          await wait('document.querySelector(".title-input")?.value === "First"');
          assert.equal(await evaluate(isExpanded('first')), false, 'Collapse must survive renderer restart');
          assert.equal(await evaluate(isExpanded('target')), true, 'Explicit expansion must survive renderer restart');
          assert.equal(await evaluate(isExpanded('unseen')), true, 'Unseen In Progress workstreams retain expanded defaults');
          assert.deepEqual(await evaluate(\`JSON.parse(localStorage.getItem('\${expansionKey}'))\`), savedExpansion);
          await switchEnvironment('Other preferences test');
          assert.equal(await evaluate(isExpanded('first')), true, 'Identical IDs in a different environment use their own defaults');
          assert.equal(await evaluate(isExpanded('target')), true);
          await toggleWorkstream('target');
          assert.deepEqual(await evaluate(\`JSON.parse(localStorage.getItem('\${otherExpansionKey}'))\`), { target: false });
          await switchEnvironment('Preferences test');
          assert.equal(await evaluate(isExpanded('first')), false);
          assert.equal(await evaluate(isExpanded('target')), true);
          assert.deepEqual(await evaluate(\`JSON.parse(localStorage.getItem('\${expansionKey}'))\`), savedExpansion);
          await window.loadURL('http://127.0.0.1:${address.port}/preferences-test.html');
          await wait('document.querySelector(".title-input")?.value === "First"');
          assert.equal(await evaluate(isExpanded('first')), false);
          await toggleWorkstream('first');
          for (const title of ['I', 'In', 'Inb', 'Inbo', 'Inbox']) {
            await evaluate(\`{
              const input = document.querySelector('.title-input');
              input.focus();
              input.value = \${JSON.stringify(title)};
              input.dispatchEvent(new Event('input', { bubbles: true }));
            }\`);
            await wait(\`document.querySelector('.title-input')?.value === \${JSON.stringify(title)} && document.activeElement === document.querySelector('.title-input')\`);
          }
          await wait('[...document.querySelectorAll("[role=alert]")].some(node => node.textContent.includes("Inbox is reserved"))');
          await evaluate(\`{
            const input = document.querySelector('.title-input');
            input.value += ' cleanup';
            input.dispatchEvent(new Event('input', { bubbles: true }));
          }\`);
          await wait('window.__preferences.workstreams[0].title === "Inbox cleanup" && document.querySelector(".title-input")?.value === "Inbox cleanup"');
          await evaluate(\`{
            const input = document.querySelector('.title-input');
            input.value = 'First';
            input.dispatchEvent(new Event('input', { bubbles: true }));
          }\`);
          await wait('window.__preferences.workstreams[0].title === "First" && ![...document.querySelectorAll("[role=alert]")].some(node => node.textContent.includes("Inbox is reserved"))');
          await preference('Backlog Workstream');
          await wait('window.__preferences.workstreams[0].pinned === true');
          await evaluate('document.querySelector(".topic-backlog-button").click()');
          await wait('document.querySelector("h1.title")?.textContent === "Inbox"');
          assert.deepEqual(await evaluate('[...document.querySelectorAll("[aria-label=Workstreams] [role=tab]")].map(tab => tab.textContent)'), ['Inbox', 'First', 'Backlog']);
          assert.equal(await evaluate('document.querySelector(".title-input")'), null);
          assert.equal(await evaluate('document.querySelector("[aria-label=Status]")'), null);
          assert.equal(await evaluate('document.querySelector(".workstream-preferences input").disabled'), true);
          await preference('Hide closed topics');
          await wait('window.__preferences.workstreams[1].includeClosedTopics === false && !document.querySelector(".tree-link.closed")');
          await wait('[...document.querySelectorAll(".tree-label")].some(row => row.textContent === "Open child")');
          await wait('document.querySelector(".composer-context")?.textContent.includes("Inbox")');
          assert.equal(await evaluate('window.__preferences.saves.at(-1).id'), 'inbox');
          await subtab('Backlog');
          await wait('document.querySelector(".backlog-workstreams")');
          assert.equal(await evaluate('document.querySelector("[data-workstream=inbox]")'), null);
          assert.equal(await evaluate('document.querySelector("[data-workstream=first]")'), null);
          await subtab('First');
          await wait('document.querySelector(".title-input")?.value === "First"');
          await preference('Backlog Workstream');
          await wait('window.__preferences.workstreams[0].pinned === false');
          await wait('document.querySelector("h1.title")?.textContent === "Inbox"');
          await wait('document.querySelector(".active-rail [data-workstream=first] .active-row.closed")');
          assert.equal(await evaluate('document.querySelector(".tree-link.closed")'), null);
          const moved = await dragTopic('Open child');
          assert.equal(moved.accepted, true);
          assert.equal(moved.markdown, '[Open child](http://127.0.0.1:7718/open/topic/child)');
          await wait('window.__preferences.transfers.length === 1 && ![...document.querySelectorAll(".tree-label")].some(row => row.textContent === "Open child")');
          assert.deepEqual(await evaluate('window.__preferences.transfers[0]'), { target: 'target', topicId: 'child', sourceWorkstream: 'inbox', move: true });
          await dragTopic('Copy me', true);
          await wait('window.__preferences.transfers.length === 2');
          assert.equal(await evaluate('window.__preferences.transfers[1].move'), false);
          assert.equal(await evaluate('window.__preferences.nativeDrags.length > 0'), true);
          assert.equal(await evaluate('window.__preferences.topics.find(topic => topic.id === "copy").workstreams.includes("inbox")'), true);
          assert.equal(await evaluate(\`(() => {
            const from = [...document.querySelectorAll('.active-rail [data-workstream=first] .active-row .active-open')].find(row => row.textContent.includes('Copy me'));
            const to = document.querySelector('.tree[aria-label="Topics tree"]');
            const dataTransfer = new DataTransfer();
            from.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer }));
            const event = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer });
            to.dispatchEvent(event);
            to.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
            from.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer }));
            return event.defaultPrevented;
          })()\`), true);
          await wait('window.__preferences.transfers.length === 3');
          assert.deepEqual(await evaluate('window.__preferences.transfers[2]'), { target: 'inbox', topicId: 'copy', sourceWorkstream: 'first', move: true });
          async function dropRailTopicOnTopic(sourceLabel, parentLabel) {
            return evaluate(\`(() => {
              const from = [...document.querySelectorAll('.active-rail [data-workstream=target] .active-open')].find(row => row.textContent.includes(\${JSON.stringify(sourceLabel)}));
              const to = [...document.querySelectorAll('.tree-link')].find(row => row.textContent.includes(\${JSON.stringify(parentLabel)})).closest('.row-wrap');
              const dataTransfer = new DataTransfer();
              from.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer }));
              const event = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer });
              to.dispatchEvent(event);
              to.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
              from.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer }));
              return event.defaultPrevented;
            })()\`);
          }
          assert.equal(await dropRailTopicOnTopic('Reparent me', 'Copy me'), true);
          await wait('window.__preferences.reparents.length === 1');
          assert.deepEqual(await evaluate('window.__preferences.reparents[0]'), { id: 'reparent', parent: 'copy' });
          assert.deepEqual(await evaluate('window.__preferences.topics.find(topic => topic.id === "reparent").workstreams'), ['target']);
          assert.equal(await evaluate('window.__preferences.transfers.length'), 3);
          assert.equal(await dropRailTopicOnTopic('Copy me', 'Copy me'), false);
          assert.equal(await evaluate('window.__preferences.reparents.length'), 1);
          assert.equal(await evaluate('window.__preferences.transfers.length'), 3);
          await evaluate('[...document.querySelectorAll(".document-tab-select")].find(tab => tab.textContent.trim() === "First").click()');
          await wait('document.querySelector(".title-input")?.value === "First"');
          await preference('Hide closed topics');
          await wait('window.__preferences.workstreams[0].includeClosedTopics === false && !document.querySelector(".active-rail [data-workstream=first] .active-row.closed")');
          await wait('!document.querySelector(".tree-link.closed") && [...document.querySelectorAll(".tree-label")].some(row => row.textContent === "Open child")');
          assert.equal(await evaluate('window.__preferences.topics.find(topic => topic.id === "closed").status'), 'closed');
          await preference('Backlog Workstream');
          await wait('window.__preferences.workstreams[0].pinned === true');
          await evaluate('document.querySelector(".topic-backlog-button").click()');
          await subtab('First');
          await wait('document.querySelector(".title-input")?.value === "First"');
          await evaluate(\`{
            window.__preferences.delayNextSave = true;
            const title = document.querySelector('.title-input');
            title.value = 'First edited';
            title.dispatchEvent(new Event('input', { bubbles: true }));
          }\`);
          await wait('typeof window.__preferences.finishSave === "function"');
          await subtab('Inbox');
          await wait('document.querySelector("h1.title")?.textContent === "Inbox"');
          await subtab('First');
          await evaluate('window.__preferences.finishSave()');
          await wait('document.querySelector(".title-input")?.value === "First edited" && document.querySelector(".composer-context")?.textContent.includes("First edited")');
          await evaluate(\`{
            window.__preferences.finishSave = null;
            window.__preferences.delayNextSave = true;
            window.__preferences.failNextSave = true;
            const title = document.querySelector('.title-input');
            title.value = 'First draft';
            title.dispatchEvent(new Event('input', { bubbles: true }));
          }\`);
          await wait('typeof window.__preferences.finishSave === "function"');
          await subtab('Inbox');
          await wait('document.querySelector("h1.title")?.textContent === "Inbox"');
          await subtab('First edited');
          await evaluate('window.__preferences.finishSave()');
          await wait('document.querySelector(".title-input")?.value === "First draft" && [...document.querySelectorAll("[role=alert]")].some(node => node.textContent.includes("Test save failed"))');
          await evaluate(\`{
            const title = document.querySelector('.title-input');
            title.value = 'First retried';
            title.dispatchEvent(new Event('input', { bubbles: true }));
          }\`);
          await wait('window.__preferences.workstreams[0].title === "First retried" && ![...document.querySelectorAll("[role=alert]")].some(node => node.textContent.includes("Test save failed"))');
          await evaluate('window.__preferences.open("topic", "copy")');
          await evaluate('document.getElementById("tab-related").click()');
          await wait('document.querySelector(".related-topics .topic-link")?.textContent.includes("Reparent me")');
          await evaluate('window.__preferences.topics.find(topic => topic.id === "reparent").workstreams = ["inbox"]');
          const membershipsBefore = await evaluate('window.__preferences.topics.find(topic => topic.id === "reparent").workstreams');
          const transfersBefore = await evaluate('window.__preferences.transfers.length');
          assert.equal(await evaluate(\`(() => {
            const from = document.querySelector('.related-topics .topic-link');
            const to = document.querySelector('.active-rail [data-workstream=target] .active-card-header');
            const dataTransfer = new DataTransfer();
            from.dispatchEvent(new DragEvent('dragstart', {bubbles: true, cancelable: true, dataTransfer}));
            const event = new DragEvent('dragover', {bubbles: true, cancelable: true, dataTransfer});
            to.dispatchEvent(event);
            to.dispatchEvent(new DragEvent('drop', {bubbles: true, cancelable: true, dataTransfer}));
            from.dispatchEvent(new DragEvent('dragend', {bubbles: true, dataTransfer}));
            return event.defaultPrevented && dataTransfer.getData('text/markdown').includes('/topic/reparent');
          })()\`), true);
          await wait('window.__preferences.transfers.length > ' + transfersBefore);
          const membershipsAfter = await evaluate('window.__preferences.topics.find(topic => topic.id === "reparent").workstreams');
          assert.ok(membershipsBefore.every(id => membershipsAfter.includes(id)), 'Related links must not remove existing memberships');
          assert.ok(membershipsAfter.includes('target'));
          await evaluate('window.__preferences.topics.find(topic => topic.id === "reparent").workstreams = ["target"]');
          await evaluate('document.querySelector(".related-topics .topic-link").dispatchEvent(new MouseEvent("contextmenu", {bubbles: true, cancelable: true}))');
          await wait('!!document.querySelector(".topic-link-menu")');
          assert.deepEqual(await evaluate('[...document.querySelectorAll(".topic-link-menu button")].map(button => button.textContent.trim())'),
            ['Add Child...', 'Add to workstream']);
          await evaluate('[...document.querySelectorAll(".topic-link-menu button")].find(b => b.textContent.trim() === "Add Child...").click()');
          await wait('[...document.querySelectorAll("button")].some(b => b.textContent.trim() === "Create Topic")');
          await evaluate(\`{
            const input = document.querySelector('[aria-label="Topic title"]');
            input.value = 'Related child';
            input.dispatchEvent(new Event('input', {bubbles: true}));
          }\`);
          await evaluate('[...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Create Topic").click()');
          await wait('window.__preferences.createdTopic?.title === "Related child"');
          assert.equal(await evaluate('window.__preferences.createdTopic.parent'), 'reparent');
          assert.equal(await evaluate('window.__preferences.createdTopic.workstream'), 'target');
          // Exercise the real Backlog-pinned WorkstreamView and App action path.
          await evaluate('document.querySelector(".topic-backlog-button").click()');
          await subtab('Inbox');
          await wait('document.querySelector("h1.title")?.textContent === "Inbox"');
          async function topicMenu(label, surface = 'document') {
            if (label === 'Menu child') {
              await evaluate('[...document.querySelectorAll(".tree .twistie")].find(button => button.getAttribute("aria-label") === "Expand Menu parent")?.click()');
              await wait('[...document.querySelectorAll(".tree-label")].some(row => row.textContent === "Menu child")');
            }
            await evaluate(\`(() => {
              const selector = \${JSON.stringify(surface)} === 'document' ? '.tree-link'
                : \${JSON.stringify(surface)} === 'backlog' ? '.backlog-tree-surface .active-open'
                : '.active-rail [data-workstream=target] .active-open';
              const row = [...document.querySelectorAll(selector)].find(row =>
                row.querySelector('.tree-label, .active-label')?.textContent === \${JSON.stringify(label)} || row.textContent.includes(\${JSON.stringify(label)}));
              if (!row) throw new Error('Missing menu topic: ' + \${JSON.stringify(label)});
              row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 500, clientY: 300 }));
            })()\`);
            await wait('!!document.querySelector(".active-context-menu")');
          }
          async function transferMenu(operation, destination) {
            await evaluate(\`[...document.querySelectorAll('.active-context-menu-entry > button')].find(button => button.textContent.trim() === \${JSON.stringify(operation + ' to...')}).click()\`);
            await wait(\`document.activeElement?.textContent.trim() === 'New Workstream...' && getComputedStyle(document.activeElement.parentElement).visibility === 'visible'\`);
            const selector = '.active-context-submenu[aria-label^="' + operation + '"]';
            await evaluate(\`[...document.querySelectorAll(\${JSON.stringify(selector + ' button')})].find(button => button.textContent.trim() === \${JSON.stringify(destination)}).click()\`);
          }
          await topicMenu('Menu child');
          assert.deepEqual(await evaluate('[...document.querySelectorAll(".active-context-menu-entry > button")].map(button => button.textContent.trim())'),
            ['Add Child...', 'Pin to Workstream', 'Move to...', 'Copy to...', 'Remove from workstream']);
          assert.deepEqual(await evaluate('[...document.querySelectorAll(".active-context-submenu")].map(menu => [...menu.querySelectorAll("button")].map(button => button.textContent.trim()))'),
            [['New Workstream...', 'Target', 'Later', 'First retried'], ['New Workstream...', 'Target', 'Later', 'First retried']]);
          const hover = await evaluate(\`(() => {
            const button = [...document.querySelectorAll('.active-context-menu-entry > button')].find(button => button.textContent.trim() === 'Copy to...');
            const rect = button.getBoundingClientRect();
            return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
          })()\`);
          window.webContents.sendInputEvent({ type: 'mouseMove', ...hover });
          await wait('getComputedStyle(document.querySelector(".active-context-submenu[aria-label^=Copy]")).visibility === "visible"');
          const edge = await evaluate(\`(() => {
            const submenu = document.querySelector('.active-context-submenu[aria-label^=Copy]');
            const rect = submenu.parentElement.getBoundingClientRect();
            return Math.round(rect.right);
          })()\`);
          for (let x = edge - 1; x <= edge + 8; x++) {
            window.webContents.sendInputEvent({ type: 'mouseMove', x, y: hover.y });
            await delay(10);
            assert.equal(await evaluate('getComputedStyle(document.querySelector(".active-context-submenu[aria-label^=Copy]")).visibility'), 'visible',
              'The pointer must cross from Copy to its submenu without losing the destination menu');
          }
          await evaluate(\`{
            const button = [...document.querySelectorAll('.active-context-menu-entry > button')].find(button => button.textContent.trim() === 'Copy to...');
            button.focus();
            button.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
          }\`);
          await wait('document.activeElement?.textContent.trim() === "New Workstream..."');
          assert.equal(await evaluate('document.activeElement.parentElement.getAttribute("aria-label")'), 'Copy topic tree to workstream');
          await evaluate('document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }))');
          assert.equal(await evaluate('document.activeElement.textContent.trim()'), 'First retried');
          await evaluate('document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }))');
          assert.equal(await evaluate('document.activeElement.textContent.trim()'), 'Copy to...');
          await transferMenu('Copy', 'Target');
          await wait('window.__preferences.transfers.at(-1)?.topicId === "menu-child"');
          assert.deepEqual(await evaluate('window.__preferences.transfers.at(-1)'), {
            target: 'target', topicId: 'menu-child', sourceWorkstream: 'inbox', move: false,
          });
          assert.equal(await evaluate('window.__preferences.topics.find(topic => topic.id === "menu-child").workstreams.includes("inbox")'), true);
          await wait('[...document.querySelectorAll(".tree-label")].some(row => row.textContent === "Menu child")');
          await topicMenu('Menu child');
          await evaluate('[...document.querySelectorAll(".active-context-menu-entry > button")].find(button => button.textContent.trim() === "Remove from workstream").click()');
          await wait('window.__preferences.removals.length === 1 && ![...document.querySelectorAll(".tree-label")].some(row => row.textContent === "Menu child")');
          assert.deepEqual(await evaluate('window.__preferences.removals[0]'), {
            target: 'inbox', topicId: 'menu-child', workstreamId: 'inbox',
          });
          assert.deepEqual(await evaluate('window.__preferences.topics.find(topic => topic.id === "menu-child").workstreams'), ['first', 'target']);
          assert.deepEqual(await evaluate('window.__preferences.topics.find(topic => topic.id === "menu-child").parents'), ['menu-parent']);
          await topicMenu('Menu parent');
          await subtab('Backlog');
          await wait('!document.querySelector(".active-context-menu")');
          await subtab('First retried');
          await wait('document.querySelector(".title-input")?.value === "First retried"');
          await topicMenu('Menu child');
          await transferMenu('Move', 'Later');
          await wait('window.__preferences.transfers.at(-1)?.target === "later" && ![...document.querySelectorAll(".tree-label")].some(row => row.textContent === "Menu child")');
          assert.deepEqual(await evaluate('window.__preferences.transfers.at(-1)'), {
            target: 'later', topicId: 'menu-child', sourceWorkstream: 'first', move: true,
          });
          assert.deepEqual(await evaluate('window.__preferences.topics.find(topic => topic.id === "menu-child").workstreams'), ['target', 'later']);
          // Automatic transfer must neither prompt nor duplicate an in-flight destination.
          await evaluate('window.__preferences.delayNextCreate = true; window.__preferences.failNextTransfer = true');
          await topicMenu('Menu parent');
          await transferMenu('Copy', 'New Workstream...');
          await wait('typeof window.__preferences.finishCreate === "function"');
          assert.equal(await evaluate('!!document.querySelector("dialog[open], input[aria-label^=New]")'), false);
          assert.equal(await evaluate('window.__preferences.creationAttempts[0]'), 'Menu parent Workstream');
          await topicMenu('Menu parent');
          await transferMenu('Copy', 'New Workstream...');
          assert.equal(await evaluate('window.__preferences.creationAttempts.length'), 1);
          await evaluate('window.__preferences.finishCreate()');
          await wait('document.querySelector("[aria-label$=transfer][role=alert]")?.textContent.includes("Retry to copy it to the same workstream")');
          assert.equal(await evaluate('window.__preferences.createdWorkstreams.length'), 1);
          assert.equal(await evaluate('window.__preferences.createdWorkstreams[0].title'), 'Menu parent Workstream');
          await evaluate('window.__preferences.failNextTransfer = true');
          await evaluate('[...document.querySelectorAll("[aria-label$=transfer] button")].find(button => button.textContent.trim() === "Retry Copy").click()');
          await wait('window.__preferences.transfers.filter(request => request.target === "new-0").length === 2 && document.querySelector("[aria-label$=transfer][role=alert]")');
          await evaluate('[...document.querySelectorAll("[aria-label$=transfer] button")].find(button => button.textContent.trim() === "Dismiss").click()');
          await topicMenu('Menu parent');
          await transferMenu('Copy', 'New Workstream...');
          await wait('!document.querySelector("[aria-label$=transfer]")');
          assert.equal(await evaluate('window.__preferences.createdWorkstreams.length'), 1);
          assert.deepEqual(await evaluate('window.__preferences.transfers.slice(-3)'), [
            { target: 'new-0', topicId: 'menu-parent', sourceWorkstream: 'first', move: false },
            { target: 'new-0', topicId: 'menu-parent', sourceWorkstream: 'first', move: false },
            { target: 'new-0', topicId: 'menu-parent', sourceWorkstream: 'first', move: false },
          ]);
          await topicMenu('Menu parent');
          await transferMenu('Move', 'New Workstream...');
          await wait('!document.querySelector("[aria-label$=transfer]") && ![...document.querySelectorAll(".tree-label")].some(row => row.textContent === "Menu parent")');
          assert.equal(await evaluate('window.__preferences.createdWorkstreams[1].title'), 'Menu parent Workstream');
          assert.deepEqual(await evaluate('window.__preferences.transfers.at(-1)'), {
            target: 'new-1', topicId: 'menu-parent', sourceWorkstream: 'first', move: true,
          });
          await subtab('Backlog');
          await wait('!!document.querySelector(".backlog-orphan-topics .active-open")');
          await evaluate('document.querySelector(".backlog-orphan-topics .active-open").dispatchEvent(new MouseEvent("contextmenu", {bubbles: true, cancelable: true}))');
          await wait('!!document.querySelector(".active-context-menu")');
          assert.equal(await evaluate('[...document.querySelectorAll(".active-context-menu-entry > button")].find(button => button.textContent.trim() === "Remove from workstream").disabled'), true);
          await transferMenu('Copy', 'Target');
          await wait('window.__preferences.transfers.at(-1)?.topicId === "menu-orphan"');
          assert.deepEqual(await evaluate('window.__preferences.transfers.at(-1)'), {
            target: 'target', topicId: 'menu-orphan', sourceWorkstream: '', move: false,
          });
          await topicMenu('New orphan', 'backlog');
          await transferMenu('Move', 'New Workstream...');
          await wait('!document.querySelector("[aria-label$=transfer]") && window.__preferences.createdWorkstreams.length === 3');
          assert.equal(await evaluate('window.__preferences.createdWorkstreams[2].title'), 'New orphan Workstream');
          assert.deepEqual(await evaluate('window.__preferences.transfers.at(-1)'), {
            target: 'new-2', topicId: 'new-orphan', sourceWorkstream: '', move: true,
          });
          await evaluate('document.querySelector(".backlog-tree-surface [data-workstream=later] > .active-card-header > .active-twistie[aria-expanded=false]")?.click()');
          await evaluate('document.querySelector(".backlog-tree-surface [data-workstream=later] .active-group-header > button[aria-expanded=false]")?.click()');
          await wait('[...document.querySelectorAll(".backlog-tree-surface [data-workstream=later] .active-label")].some(label => label.textContent === "Backlog destination")');
          await topicMenu('Backlog destination', 'backlog');
          await transferMenu('Copy', 'New Workstream...');
          await wait('!document.querySelector("[aria-label$=transfer]") && window.__preferences.createdWorkstreams.length === 4');
          assert.deepEqual(await evaluate('window.__preferences.transfers.at(-1)'), {
            target: 'new-3', topicId: 'backlog-new', sourceWorkstream: 'later', move: false,
          });
          await topicMenu('Copy me', 'rail');
          await transferMenu('Copy', 'Later');
          await wait('window.__preferences.transfers.at(-1)?.topicId === "copy" && window.__preferences.transfers.at(-1)?.target === "later"');
          assert.deepEqual(await evaluate('window.__preferences.transfers.at(-1)'), {
            target: 'later', topicId: 'copy', sourceWorkstream: 'target', move: false,
          });
          // Ordinary workstream documents must also use cloneable action arguments.
          await evaluate('window.__preferences.open("topic", "menu-child")');
          await wait('!!document.querySelector(".topic-document") || document.querySelector("h1")?.textContent.includes("Menu child")');
          await evaluate('[...document.querySelectorAll(".document-tab-select")].find(tab => tab.textContent.trim() === "Menu child").dispatchEvent(new MouseEvent("dblclick", {bubbles: true}))');
          await evaluate('window.__preferences.open("workstream", "target")');
          await wait('document.querySelector(".title-input")?.value === "Target"');
          await topicMenu('Menu child');
          const readsBeforeRemoval = await evaluate('window.__preferences.reads.filter(read => read.kind === "topic" && read.id === "menu-child").length');
          await evaluate('[...document.querySelectorAll(".active-context-menu-entry > button")].find(button => button.textContent.trim() === "Remove from workstream").click()');
          await wait('window.__preferences.removals.length === 2 && ![...document.querySelectorAll(".tree-label")].some(row => row.textContent === "Menu child")');
          assert.deepEqual(await evaluate('window.__preferences.removals.at(-1)'), {
            target: 'target', topicId: 'menu-child', workstreamId: 'target',
          });
          assert.deepEqual(await evaluate('window.__preferences.topics.find(topic => topic.id === "menu-child").workstreams'), ['later']);
          await evaluate('[...document.querySelectorAll(".document-tab-select")].find(tab => tab.textContent.trim() === "Menu child").click()');
          await wait('window.__preferences.reads.filter(read => read.kind === "topic" && read.id === "menu-child").length > ' + readsBeforeRemoval);
          await evaluate('window.__preferences.open("topic", "copy")');
          await wait('document.querySelector("input[aria-label^=Topic][aria-label$=title]")?.value === "Copy me"');
          const attemptsBeforeTitleSave = await evaluate('window.__preferences.creationAttempts.length');
          const transfersBeforeCreateFailure = await evaluate('window.__preferences.transfers.length');
          await evaluate(\`{
            window.__preferences.delayNextTopicSave = true;
            window.__preferences.failNextCreate = true;
            const input = document.querySelector('[aria-label="Topic title"]');
            input.value = 'Saved title';
            input.dispatchEvent(new Event('input', { bubbles: true }));
          }\`);
          await topicMenu('Copy me', 'rail');
          await transferMenu('Copy', 'New Workstream...');
          await wait('typeof window.__preferences.finishTopicSave === "function"');
          assert.equal(await evaluate('window.__preferences.creationAttempts.length'), attemptsBeforeTitleSave);
          await evaluate('window.__preferences.finishTopicSave()');
          await wait('document.querySelector("[aria-label$=transfer][role=alert]")?.textContent.includes("Test create failed")');
          assert.equal(await evaluate('window.__preferences.creationAttempts.at(-1)'), 'Saved title Workstream');
          assert.equal(await evaluate('window.__preferences.transfers.length'), transfersBeforeCreateFailure);
          await evaluate('[...document.querySelectorAll("[aria-label$=transfer] button")].find(button => button.textContent.trim() === "Retry Copy").click()');
          await wait('!document.querySelector("[aria-label$=transfer]")');
          assert.equal(await evaluate('window.__preferences.createdWorkstreams.at(-1).title'), 'Saved title Workstream');
          assert.deepEqual(await evaluate('window.__preferences.transfers.at(-1)'), {
            target: 'new-4', topicId: 'copy', sourceWorkstream: 'target', move: false,
          });
          let cachedTreeTitle = 'Saved title';
          for (const [title, expected, operation] of [
            ['a'.repeat(109), 'a'.repeat(109) + ' Workstream', 'Copy'],
            ['b'.repeat(120), 'b'.repeat(109) + ' Workstream', 'Copy'],
            ['c'.repeat(108) + String.fromCodePoint(0x1f680) + 'tail', 'c'.repeat(108) + ' Workstream', 'Move'],
          ]) {
            await evaluate('window.__preferences.open("topic", "copy")');
            await wait('!!document.querySelector("input[aria-label^=Topic][aria-label$=title]")');
            await evaluate(\`{
              const input = document.querySelector('[aria-label="Topic title"]');
              input.value = \${JSON.stringify(title)};
              input.dispatchEvent(new Event('input', { bubbles: true }));
            }\`);
            await wait(\`window.__preferences.topics.find(topic => topic.id === 'copy').title === \${JSON.stringify(title)}\`);
            await evaluate('window.__preferences.open("workstream", "target")');
            await wait('document.querySelector(".title-input")?.value === "Target"');
            await topicMenu(cachedTreeTitle);
            await transferMenu(operation, 'New Workstream...');
            await wait('!document.querySelector("[aria-label$=transfer]")');
            assert.equal(await evaluate('window.__preferences.createdWorkstreams.at(-1).title'), expected);
            assert.equal(await evaluate('window.__preferences.createdWorkstreams.at(-1).title.length <= 120 && window.__preferences.createdWorkstreams.at(-1).title.isWellFormed()'), true);
            assert.equal(await evaluate('window.__preferences.topics.find(topic => topic.id === "copy").title'), title);
            assert.equal(await evaluate('window.__preferences.transfers.at(-1).move'), operation === 'Move');
            assert.equal(await evaluate('window.__preferences.transfers.at(-1).topicId'), 'copy');
            assert.equal(await evaluate('window.__preferences.transfers.at(-1).sourceWorkstream'), 'target');
            cachedTreeTitle = title;
          }
          assert.equal(await evaluate('window.__preferences.autocompleteCalls'), 0);
          assert.equal(await evaluate('!!document.querySelector("dialog[open], input[aria-label^=New]")'), false);
          console.log('preferences-browser: pinning, Inbox, scoped saves, visibility and native move/copy passed');
          const closed = once(window, 'closed'), destroyed = once(window.webContents, 'destroyed');
          window.close(); await Promise.all([closed, destroyed]);
          console.log('preferences-browser: native window and WebContents closed before exit');
          app.exit(0);
        }).catch(error => { console.error(error); app.exit(1); });
      `);
      const { stdout, stderr } = await promisify(execFile)(executable, [script], {
        timeout: 60_000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '' },
      });
      expect(stdout, stderr).toContain('preferences-browser: pinning, Inbox, scoped saves, visibility and native move/copy passed');
      expect(stdout, stderr).toContain('preferences-browser: native window and WebContents closed before exit');
    } finally {
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 90_000,
);
