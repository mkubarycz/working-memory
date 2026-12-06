import { expect, it } from 'vitest';
import { createServer } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWorkstreamPanels } from '../../shared/panelData';
import type { Topic, Workstream } from '../../shared/controlPlaneClient';
import { build } from 'esbuild';

async function runDocumentTabsBrowser(catalogMode: 'flows' | 'runners' | null = null, alertContext = false) {
    const executable: unknown = createRequire(import.meta.url)('electron');
    if (typeof executable !== 'string') throw new Error('Electron executable is unavailable.');
    const directory = await mkdtemp(fileURLToPath(new URL('./.tabs-browser-', import.meta.url)));
    const resolver = join(directory, 'resolver.cjs');
    await build({ entryPoints: [fileURLToPath(new URL('../src/main/resolver.ts', import.meta.url))],
      outfile: resolver, bundle: true, platform: 'node', format: 'cjs' });
    const workstreams: Workstream[] = ['first', 'second', 'third', 'fourth'].map(id => ({
      id, title: id, status: 'progress', position: 0, closure: null,
      opened_at: 1, updated_at: 1, closed_at: null, resourceVersion: 1,
      ...(alertContext && id === 'first' ? { pinned: true } : {}),
    }));
    const railTopic: Topic = {
      id: 'placement-canonical', title: 'Rail topic', body: '', topicType: 'type', status: 'open',
      parents: [], workstreams: ['second', 'third'], focusedWorkstreams: ['second'],
      created_at: 1, updated_at: 1, resourceVersion: 1,
    };
    const panel = buildWorkstreamPanels({ available: true, workstreams, topics: [railTopic] }).active;
    const fixture = `
      import { mount } from 'svelte';
      import App from '/src/renderer/App.svelte';
      import '/src/renderer/style.css';
      const state = window.__tabsTest = {operations:[],holdSnapshot:${catalogMode !== null}};
      const runnerId='00000000-0000-4000-8000-000000000001', flowId='00000000-0000-4000-8000-000000000002',
        stageId='00000000-0000-4000-8000-000000000003', connectionId='00000000-0000-4000-8000-000000000004';
      const account={id:connectionId,name:'Highlight account',clientId:'',authorizationUrl:'https://example.invalid/authorize',
        tokenUrl:'https://example.invalid/token',scopes:'read',connected:false};
      const wmConnection={id:'00000000-0000-4000-8000-000000000005',name:'Fixture Working Memory',type:'working-memory',
        clientId:'00000000-0000-4000-8000-000000000006',connected:true};
      const platform={flows:[{id:flowId,revision:1,definition:{name:'Highlight flow',enabled:false,stages:[
        {id:stageId,name:'Ingest',runnerId,ingestIntervalSeconds:0,concurrency:1,minIntervalMs:0,settings:{},connectionId:null,next:null,topicTypeId:null,x:0,y:0} ]}}],
        runners:[{id:runnerId,name:'Highlight runner',revision:1,publishedVersion:null,versions:[{version:1,hash:'a'.repeat(64),image:null,
          definition:{name:'Highlight runner',description:'Fixture',source:'module.exports=async({item})=>({items:[item]});',timeoutMs:30000}}]}],
        items:[],stageCounts:[],topicTypes:[],connections:[{id:connectionId,name:account.name,revision:1,concurrency:1,minIntervalMs:0},
          {id:wmConnection.id,name:wmConnection.name,revision:1,concurrency:1,minIntervalMs:0}],queues:[]};
      state.platform=platform;
      const model = (kind, id) => ({ kind, id: kind === 'topic' ? 'placement-canonical' : id,
        title: kind === 'topic' ? 'placement-preview' : state.titles?.[id] ?? id, status: kind === 'workstream' ? 'progress' : 'open',
        createdAt: 1, updatedAt: 1, closure: null, resourceVersion: state.version ?? 1, editable: !!state.editable,
        topics: [], tree: [], agentMessages: [], body: kind === 'topic' ? state.topicBody ?? '' : '', parents: [], children: [],
        workstreams: [], focusedWorkstreams: [], topicTypes: [] });
      state.model = model;
      const environment = { id: 'tab-test', port: 7717, displayName: 'Tab test',
        mcpUrl: 'http://127.0.0.1:7717/mcp', source: 'sandbox' };
      const storageKey = 'working-memory.desktop.document-tabs:v1:tab-test';
      if (!localStorage.getItem(storageKey)) localStorage.setItem(storageKey, JSON.stringify({
        version: 1, tabs: ['first', 'second', 'third', 'fourth'].map(identifier => ({ kind: 'workstream', identifier })),
        selectedKey: 'workstream:second',
      }));
      window.workingMemory = {
        flowOperation: async operation => {
          state.operations.push(structuredClone(operation));
          if (operation.action === 'snapshot') {
            if (state.holdSnapshot) await new Promise((resolve,reject) => {
              (state.snapshots ??= []).push({resolve,reject});
            });
            if (state.failSnapshot) throw new Error('Synthetic initial catalog failure');
          }
          const createRunner = definition => {
            const runner={id:crypto.randomUUID(),name:definition.name,revision:1,publishedVersion:null,
              versions:[{version:1,hash:'b'.repeat(64),image:null,definition:structuredClone(definition)}]};
            platform.runners.push(runner);return runner;
          };
          if (operation.action === 'flow-create') {
            const runner=createRunner({name:'New runner',description:'',source:'module.exports=async({item})=>({items:[item]});',timeoutMs:30000});
            platform.flows.push({id:crypto.randomUUID(),revision:1,definition:{name:'Untitled flow',enabled:false,stages:[
              {id:crypto.randomUUID(),name:'Ingest',runnerId:runner.id,ingestIntervalSeconds:0,concurrency:1,
                minIntervalMs:0,settings:{},connectionId:null,next:null,topicTypeId:null,x:80,y:80}]}});
          }
          if (operation.action === 'runner-create') createRunner(operation.definition);
          return structuredClone(platform);
        },
        deleteFlow: async (id, revision) => {
          state.deletions ??= [];
          state.deletions.push({id, revision});
          if (state.deleteResult === 'refuse') throw new Error('Resolve pending flow items before deleting this Flow.');
          if (state.deleteResult !== 'confirm') return false;
          platform.flows = platform.flows.filter(flow => flow.id !== id);
          return true;
        },
        flowRuntime: async () => ({running:0,error:null}),
        listFlowConnections: async () => [structuredClone(account)],
        listRunnerConnections: async () => [structuredClone(account),structuredClone(wmConnection)],
        readConnectionSettings: async id => {
          const connection = [account, wmConnection].find(connection => connection.id === id);
          const queue = platform.connections.find(connection => connection.id === id);
          return structuredClone({...connection,revision:queue.revision,concurrency:queue.concurrency,minIntervalMs:queue.minIntervalMs});
        },
        getDesktopBuildInfo: async () => null,
        getConfig: async () => ({ endpoint: '', model: '', hasApiKey: false,
          credentialStorage: 'session', humanName: '', profiles: [], routing: {} }),
        getOpenAiHealth: async () => ({ state: 'unreachable', result: 'Not configured', observedAt: Date.now() }),
        discoverEnvironments: async () => ({ environments: [environment], selected: environment }),
        getInstanceIdentity: async () => ({ environment: 'http://127.0.0.1:7717',
          passwordConfigured: true, passwordHint: '', setupAvailable: true, authenticated: true }),
        onInstanceAuthenticationChanged: () => () => {},
        onOpenResource: listener => { state.open = listener; return () => {}; },
        openResource: async (kind, id) => {
          (state.reads ??= []).push(id);
          if (state.hold === id) await new Promise(resolve => { state.release = () => { state.hold = null; resolve(); }; });
          if (state.fail === id) { state.fail = null; throw new Error('Synthetic refresh failure'); }
          if (state.platformVMs?.[id]) return structuredClone(state.platformVMs[id]);
          return model(kind, id);
        },
        saveWorkstream: async (id, patch) => {
          await new Promise(resolve => { state.finishSave = resolve; });
          (state.titles ??= {})[id] = patch.title;
          state.version = 2;
          return model('workstream', id);
        },
        onDocumentChanges: listener => { state.change = listener; return () => {}; },
        onResourceDragResult: listener => {
          (state.dragListeners ??= []).push(listener);
          state.dragResult = result => state.dragListeners.forEach(listener => listener(result));
          return () => { state.dragListeners = state.dragListeners.filter(item => item !== listener); };
        },
        prepareResourceDrag: (uri, title) => new Promise(resolve => {
          const finish = () => resolve({
            filename: 'tab-context.md', filePath: '/tmp/tab-context.md', fileUrl: 'file:///tmp/tab-context.md',
            workstreamSection: 'progress',
          });
          if (state.nativeReady) finish();
          else (state.preparations ??= []).push(finish);
        }),
        startResourceDrag: prepared => { (state.nativeDrags ??= []).push(prepared); },
        invokeAction: async (...args) => { (state.actions ??= []).push(args); },
        reorderWorkstreams: async updates => { (state.reorders ??= []).push(updates); },
        getBackendHealth: async () => ({ state: 'healthy', endpoint: environment.mcpUrl,
          result: 'OK', observedAt: Date.now(), source: 'sandbox' }),
        getActivePanel: async () => (${JSON.stringify(panel)}),
        getChatHistory: async () => ({ journals: [] }),
        getAgentMessages: async () => [],
        setAgentMessageStatus: async (id, status) => {
          (state.statusCalls ??= []).push({id,status});
          for(const document of Object.values(state.platformVMs ?? {})) {
            for(const message of document.agentMessages ?? []) if(message.id===id) {
              message.status=status;message.resourceVersion=(message.resourceVersion ?? 1)+1;
            }
          }
        },
        recordAgentMessageDecision: async (id, decision) => { (state.decisions ??= []).push({id,decision}); },
        snoozeAgentMessage: async (id, dueAt) => { (state.snoozes ??= []).push({id,dueAt}); },
        listContainerApps: async () => [],
        getInstanceFeatures: async () => ({ hostTasks: false, search: false }),
        refreshPlacementCard: async (id,version,choice) => {
          const result=choice?.preview ?? await window.workingMemory.suggestTopicPlacement(id);
          if(choice?.decision==='accept'){
            const selected=result.suggestions[0];
            state.applied={id,expectedResourceVersion:version,parent:selected.parent,workstream:selected.workstream};
            return {result,message:null,decision:'accept'};
          }
          return {result,...(choice?{decision:choice.decision}:{}),message:{id:'placement-apply',agent_id:'placement-agent',agent_name:'Working Memory placement',
            title:'Placement suggestion',description:'Suggested destination',recommended_action:'Review and Apply',
            category:'request',severity:'info',attention:false,status:'open',topics:[id],relations:[],
            created_at:1,updated_at:1,created_by:'system',dedupe_key:'topic-placement:'+id,resourceVersion:1,
            card:{type:'placement',result}}};
        },
        suggestTopicPlacement: async () => ({ state: 'ready', sourceVersion: state.version ?? 1, limited: false,
          suggestions: [{ parent: null, workstream: { id: 'destination', title: 'Destination', resourceVersion: 1 },
            similarity: 0.8, confidence: { level: 'high', reason: 'Fixture evidence' },
            parentConfidence: null, workstreamConfidence: { level: 'high', reason: 'Fixture workstream evidence' },
            excerpt: 'Fixture', evidence: 'workstream-semantic' }] }),
        applyTopicPlacement: async input => { state.applied=input; },
        getInstanceAccess: async () => ({ requests: [], clients: [] }),
        startDocumentChanges: async () => {},
      };
      mount(App, { target: document.body });
    `;
    const server = await createServer({
      configFile: false, root: fileURLToPath(new URL('..', import.meta.url)),
      cacheDir: join(directory, 'vite-cache'),
      optimizeDeps: { include: [
        'svelte', '@codemirror/commands', '@codemirror/lang-markdown', '@codemirror/language',
        '@lezer/highlight', '@lezer/markdown', '@codemirror/state', '@codemirror/view',
        '@codemirror/lang-javascript', '@codemirror/lang-json', '@xyflow/svelte', '@lezer/javascript',
        '@dagrejs/dagre', 'embla-carousel-svelte', 'embla-carousel-wheel-gestures', 'embla-carousel-class-names',
        'chrono-node', 'markdown-it', 'turndown', 'zod',
      ] },
      plugins: [svelte(), {
        name: 'tabs-browser-fixture',
        resolveId: id => id === '/tabs-fixture.js' ? '\0tabs-fixture' : undefined,
        load: id => id === '\0tabs-fixture' ? fixture : undefined,
        configureServer(server) {
          server.middlewares.use((req, res, next) => {
            if (req.url !== '/tabs-test.html') { next(); return; }
            res.setHeader('content-type', 'text/html');
            res.end('<!doctype html><html><body><script type="module" src="/tabs-fixture.js"></script></body></html>');
          });
        },
      }],
      server: { host: '127.0.0.1', port: 0 }, appType: 'custom',
    });
    try {
      await server.listen();
      await server.transformRequest('/tabs-fixture.js');
      await server.waitForRequestsIdle();
      const address = server.httpServer?.address();
      if (!address || typeof address === 'string') throw new Error('Tab fixture did not bind a TCP port.');
      const script = join(directory, 'tabs-test.cjs');
      await writeFile(script, `
        const { app, BrowserWindow } = require('electron');
        const assert = require('node:assert/strict');
        const { once } = require('node:events');
        const { toResourceDocumentViewModel } = require(${JSON.stringify(resolver)});
        app.setPath('userData', ${JSON.stringify(join(directory, 'profile'))});
        app.on('window-all-closed', () => {});
        app.whenReady().then(async () => {
          const window = new BrowserWindow({ show: false, width: 1400, height: 900, enableLargerThanScreen: true,
            webPreferences: { backgroundThrottling: false, offscreen: true } });
          window.webContents.on('console-message', event => console.error(event.message));
          const contents = window.webContents;
          try {
          const evaluate = async code => {
            try { return await window.webContents.executeJavaScript(code); }
            catch(error) { throw new Error('Renderer evaluation failed: '+code,{cause:error}); }
          };
          const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
          async function wait(code) {
            const until = Date.now() + 10_000;
            while (Date.now() < until) {
              if (await evaluate(code)) return;
              await delay(20);
            }
            throw new Error('Timed out: ' + code + '\\n' + await evaluate('document.body.innerText'));
          }
          const order = () => evaluate('Array.from(document.querySelectorAll(".document-tab-select")).map(tab => tab.textContent.trim())');
          const selected = () => evaluate('document.querySelector(".document-tab.selected .document-tab-select").textContent.trim()');
          const persisted = () => evaluate('JSON.parse(localStorage.getItem("working-memory.desktop.document-tabs:v1:tab-test"))');
          async function drag(source, target, after, cancel = false) {
            await evaluate(\`(() => {
              const headers = [...document.querySelectorAll('.document-tab-select')];
              const source = headers.find(tab => tab.textContent.trim() === \${JSON.stringify(source)});
              window.__tabDragSource = source;
              const target = headers.find(tab => tab.textContent.trim() === \${JSON.stringify(target)});
              const bounds = target.closest('.document-tab').getBoundingClientRect();
              const dataTransfer = window.__tabDrag = new DataTransfer();
              source.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer }));
              const clientX = \${after} ? bounds.right - 2 : bounds.left + 2;
              window.__tabDropX = clientX;
              target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer, clientX }));
            })()\`);
            await wait('document.querySelector(".document-tab.drop-before, .document-tab.drop-after") !== null');
            await evaluate(\`(() => {
              const strip = document.querySelector('.document-tabs');
              if (!\${cancel}) strip.dispatchEvent(new DragEvent('drop', {
                bubbles: true, cancelable: true, dataTransfer: window.__tabDrag, clientX: window.__tabDropX,
              }));
              window.__tabDragSource.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: window.__tabDrag }));
            })()\`);
            await wait('document.querySelector(".document-tab.dragging, .document-tab.drop-before, .document-tab.drop-after") === null');
          }
          async function queueWorkstreamTab() {
            const count = await evaluate('window.__tabsTest.reorders?.length ?? 0');
            await evaluate(\`(() => {
              const source = window.__workstreamTabSource = [...document.querySelectorAll('.document-tab-select')].find(tab => tab.textContent.trim() === 'third');
              window.__workstreamTabData = new DataTransfer();
              source.dispatchEvent(new DragEvent('dragstart', {
                bubbles:true,cancelable:true,dataTransfer:window.__workstreamTabData,
              }));
              window.__workstreamTabData.clearData();
            })()\`);
            await delay(20);
            await evaluate(\`(() => {
              const target = document.querySelector('.active-rail .section-queue .active-section-content');
              target.dispatchEvent(new DragEvent('dragover', {bubbles:true,cancelable:true,dataTransfer:window.__workstreamTabData}));
              target.dispatchEvent(new DragEvent('drop', {bubbles:true,cancelable:true,dataTransfer:window.__workstreamTabData}));
            })()\`);
            await wait('window.__tabsTest.reorders?.length > ' + count);
            assert.deepEqual(await evaluate('window.__tabsTest.reorders.at(-1).find(update => update.id === "third")'),
              {id:'third',section:'queue',position:0});
            await evaluate(\`window.__workstreamTabSource.dispatchEvent(new DragEvent('dragend', {bubbles:true}));
              window.dispatchEvent(new PointerEvent('pointermove', {buttons:0}))\`);
          }
          const url = 'http://127.0.0.1:${address.port}/tabs-test.html';
          if (${alertContext}) {
            await window.loadURL('about:blank');
            window.webContents.debugger.attach('1.3');
            await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled',{enabled:true});
            await window.webContents.debugger.sendCommand('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'no-preference'}]});
          }
          await window.loadURL(url);
          await wait('document.querySelectorAll(".document-tab").length === 4');
          if (${alertContext}) {
            assert.equal(await evaluate('matchMedia("(prefers-reduced-motion: reduce)").matches'),false);
            await wait('innerWidth===1400 && innerHeight===900');
            await evaluate(\`{
              const state=window.__tabsTest;
              const refs=[{id:'z-primary',title:'Z first authored Topic with a deliberately long title that must ellipsize without hiding the additional linked Topic count',topicType:'bug-type',icon:'bug'},
                {id:'a-secondary',title:'A second Topic'},{id:'third-topic',title:'Third Topic'},{id:'fourth-topic',title:'Fourth Topic'}];
              const message=(id,title,extra={})=>({id,title,agentId:'agent',agentName:'Context Agent',
                description:'**'+id+' exact alert body**',recommendedAction:'Review '+id,status:'open',category:'completion',
                severity:'info',attention:false,createdAt:1,updatedAt:1,topics:refs.map(ref=>ref.id),relations:[],topicReferences:refs,...extra});
              const target=message('specific-alert','Fix delivered locally - pending QA',
                {agentName:'Coding Agent Commander',createdAt:Math.floor(Date.now()/1000)-120});
              const other=message('other-alert','Fix delivered locally - pending QA');
              const fresh=message('fresh-alert','Alert newer than the cached Topic',
                {agentName:'Coding Agent Commander with a long display name ' + 'LongAgentName'.repeat(30)});
              const wide=message('wide-alert','Workstream notice',{topics:[],topicReferences:[]});
              const missing=message('missing-alert','Missing primary Topic',{topics:['missing','a-secondary'],topicReferences:[
                {id:'missing',title:null,unavailableReason:'Topic is missing or not readable.'},refs[1]]});
              const late=message('late-alert','Delayed Topic navigation',{topics:['late-topic'],
                topicReferences:[{id:'late-topic',title:'Delayed Topic'}]});
              const approval=message('approval-alert','Record a decision',{category:'approval'});
              const reminder=message('reminder-alert','Snooze without navigation',{category:'reminder',dueAt:Math.floor(Date.now()/1000)+3600});
              state.platformVMs={
                'alert-source':{...state.model('workstream','alert-source'),title:'Alert source',agentMessages:[target,other,wide,missing,late,approval,reminder,fresh]},
                'z-primary':{...state.model('topic','z-primary'),id:'z-primary',title:refs[0].title,body:'Topic page body',agentMessages:[other,target]},
                'late-topic':{...state.model('topic','late-topic'),id:'late-topic',title:'Delayed Topic',agentMessages:[late]},
                'first':{...state.model('workstream','first'),title:'first',pinned:true,agentMessages:[target]},
              };
              for (const value of [wide,missing]) state.platformVMs[value.id]={kind:'AgentMessage',id:value.id,title:value.title,
                createdAt:1,updatedAt:1,resourceVersion:1,spec:[{key:'description',value:value.description}]};
              state.open('workstream','alert-source');
            }\`);
            await wait('document.querySelector(".message-topic-link")');
            const card = id => 'document.querySelector(\\'.document-host article[data-agent-message-id="'+id+'"]\\')';
            const target = card('specific-alert');
            const carouselViewport='document.querySelector(".document-host .agent-message-viewport")';
            async function carouselKey(name){
              await wait(carouselViewport+'.getAttribute("aria-busy")==="false"');
              await wait('document.getAnimations().every(a=>a.playState==="finished")');
              await evaluate(carouselViewport+'.focus()');
              const keys={Home:['Home',36],End:['End',35],ArrowRight:['ArrowRight',39]};const [code,v]=keys[name];
              for(const type of ['keyDown','keyUp'])await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent',{type,key:code,code,windowsVirtualKeyCode:v});
              await wait('new Promise(resolve=>{const a=[];const sample=()=>{a.push(document.querySelector(".document-host .agent-message-tile").getBoundingClientRect().left);if(a.length<8)requestAnimationFrame(sample);else resolve(Math.max(...a)-Math.min(...a)<.5);};sample();})');
              if(!await evaluate('document.querySelector(".document-host .expanded")!==null')){
                await wait('document.querySelector(".document-host .is-snapped")!==null');
                await wait('document.getAnimations().every(a=>a.playState==="finished")');
              }
            }
            async function nativeClick(expression, background=false) {
              const slide=await evaluate(\`(\${expression}).closest('.agent-message-tile')?.dataset.messageId ?? null\`);
              if(slide){
                const inside='(()=>{const e=document.querySelector(\\'.agent-message-tile[data-message-id="'+slide+'"]\\'),r=e.getBoundingClientRect(),v='+carouselViewport+'.getBoundingClientRect();return r.left>=v.left-1&&r.right<=v.right+1;})()';
                if(!await evaluate(inside)){
                  await carouselKey('Home');
                  for(let i=0;i<10&&!await evaluate(inside);i++)await carouselKey('ArrowRight');
                  await wait(inside);
                }
              }
              if(await evaluate(\`!!(\${expression}).closest('.header-controls')\`)){
                await wait(\`(\${expression}).closest('.header-controls').getAttribute('aria-busy')!=="true"\`);
              }
              await evaluate(\`(()=>{const e=\${expression};if(!e)throw new Error('Missing native target');if(e.closest('[role=menu]')&&!e.checkVisibility())e.closest('article').querySelector('summary[aria-label="More card actions"]').click();})()\`);
              await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
              await evaluate(\`\${expression}.scrollIntoView({block:'center',inline:'center',behavior:'instant'})\`);
              await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
              const point=await evaluate(\`(() => {
                const element=\${expression};
                const r=element.getBoundingClientRect();
                const x=Math.round(r.left+(\${background}?8:r.width/2)),y=Math.round(\${background}?r.bottom-5:r.top+r.height/2);
                return {x,y,hit:element.contains(document.elementFromPoint(x,y))};
              })()\`);
              assert.ok(point.hit,'Native input must hit the visible control/card: '+expression+' '+JSON.stringify(point));
              window.webContents.sendInputEvent({type:'mouseMove',x:point.x,y:point.y});
              window.webContents.sendInputEvent({type:'mouseDown',button:'left',x:point.x,y:point.y,clickCount:1});
              window.webContents.sendInputEvent({type:'mouseUp',button:'left',x:point.x,y:point.y,clickCount:1});
              await delay(30);
            }
            const selectSource = async () => {
              await evaluate('[...document.querySelectorAll(".document-tab-select")].find(tab=>tab.textContent.trim()==="Alert source").click()');
              await wait('document.querySelector(".message-topic-link")');
            };
            const assertExpanded = async id => {
              await wait('document.querySelector(".document-host .agent-message-tile.expanded")?.dataset.messageId==='+JSON.stringify(id));
              await wait('document.getAnimations().every(animation=>animation.playState==="finished")');
              await wait('(() => {const tile=document.querySelector(".document-host .agent-message-tile.expanded"),r=tile.getBoundingClientRect(),s=tile.closest(".agent-message-viewport").getBoundingClientRect();return Math.abs(r.left-s.left)<1&&Math.abs(r.right-s.right)<1&&Math.abs(r.width-s.width)<1;})()');
              assert.ok((await selected()).startsWith('Z first authored Topic'));
              assert.ok(await evaluate('document.querySelector(".document-tab.selected .document-tab-select").title.includes("working-memory://open/topic/z-primary")'));
              assert.equal(await evaluate('document.querySelectorAll(".document-host .agent-message-tile.expanded").length'),1);
              assert.ok(await evaluate(card(id)+'.querySelector(".message-details .markdown-body").innerText.includes('+JSON.stringify(id+' exact alert body')+')'));
              assert.equal(await evaluate(card(id)+'.querySelector(".message-details").inert'),false);
              assert.ok(await evaluate('(() => {const r='+card(id)+'.querySelector(".message-details .markdown-body").getBoundingClientRect();return r.height>0&&r.top>=0&&r.top<innerHeight;})()'),
                'The specific expanded alert body must be visible in the actual Topic page viewport');
            };
            const assertMetadataContained = async (id, wrapped = false) => {
              const geometry = await evaluate('(() => {const card='+card(id)+',meta=card.querySelector(".message-meta"),bounds=meta.getBoundingClientRect(),outer=card.getBoundingClientRect();const rects=[...meta.querySelectorAll(".message-from,time")].flatMap(element=>{const range=document.createRange();range.selectNodeContents(element);return [...range.getClientRects()].map(r=>({left:r.left,right:r.right,top:r.top,bottom:r.bottom}));});return {text:meta.innerText,height:bounds.height,left:bounds.left,right:bounds.right,top:bounds.top,bottom:bounds.bottom,rects,contained:card.scrollWidth<=card.clientWidth&&bounds.left>=outer.left&&bounds.right<=outer.right&&bounds.top>=outer.top&&bounds.bottom<=outer.bottom};})()');
              assert.equal(geometry.text.includes('Received'),false);
              const compact=await evaluate(card(id)+'.classList.contains("compact")');
              assert.equal(await evaluate(card(id)+'.querySelector(".message-from")!==null'),!compact);
              if(compact)assert.equal(geometry.text.trim(),await evaluate(card(id)+'.querySelector("time").innerText.trim()'));
              assert.ok(geometry.contained);
              assert.ok(geometry.rects.every(r=>r.left>=geometry.left-1&&r.right<=geometry.right+1&&r.top>=geometry.top-1&&r.bottom<=geometry.bottom+1),
                'All agent/timestamp text remains visible inside its natural metadata box: '+JSON.stringify(geometry));
              if (wrapped) assert.ok(new Set(geometry.rects.map(r=>Math.round(r.top))).size>1,
                'Long metadata must actually wrap, not clip or ellipsize');
            };
            const assertCollapsedHeights = async () => {
              const heights=await evaluate('[...document.querySelectorAll(".document-host .agent-message-tile article")].map(card=>({layout:card.offsetHeight,painted:card.getBoundingClientRect().height}))');
              assert.ok(Math.max(...heights.map(value=>value.layout))-Math.min(...heights.map(value=>value.layout))<1&&heights.every(value=>value.painted<=value.layout+1&&value.painted>=value.layout*.94-1),
                'Natural layout heights stay equal and actual painted heights stay within the approved scale range: '+JSON.stringify(heights));
            };
            assert.equal(await selected(),'Alert source');
            assert.ok(await evaluate('document.querySelector(".document-tab.selected").classList.contains("preview")'));
            const sourceOrder = await order();
            await wait('Math.abs('+target+'.getBoundingClientRect().width-240)<1');
            assert.ok(await evaluate(target+'.querySelector(".message-topic-link").textContent.startsWith("Z first authored")'));
            assert.equal(await evaluate(target+'.querySelector(".more-topics").textContent'),'+3 more');
            assert.equal(await evaluate(target+'.querySelector(".message-title").getAttribute("aria-expanded")'),'false');
            assert.ok(await evaluate(target+'.querySelector(".message-title").getAttribute("aria-controls")'));
            assert.equal(await evaluate(target+'.querySelector(".message-details").innerText'),'');
            assert.ok(await evaluate('(() => {const link='+target+'.querySelector(".message-topic-link"),text=link.querySelector(".message-topic-title");return text.scrollWidth>text.clientWidth && getComputedStyle(text).textOverflow==="ellipsis" && link.title===text.textContent;})()'));
            await evaluate('document.fonts.ready');
            assert.ok(await evaluate('(() => {const link='+target+'.querySelector(".message-topic-link"),icon=link.querySelector(".codicon-bug"),r=icon?.getBoundingClientRect(),text=link.querySelector(".message-topic-title").getBoundingClientRect();return icon?.getAttribute("aria-hidden")==="true" && getComputedStyle(icon,"::before").content.length>2 && document.fonts.check("16px codicon") && r.width>=16 && r.right<text.left && getComputedStyle(icon).color===getComputedStyle(link).color && getComputedStyle(link).color==="rgb(189, 31, 102)";})()'),
              'The actual Topic type glyph, not a substitute or color-only marker, precedes the pink Topic title');
            assert.ok(await evaluate('(() => {const icon='+card('late-alert')+'.querySelector(".message-topic-link .codicon-symbol-key");return icon && getComputedStyle(icon,"::before").content.length>2;})()'),
              'Linked Topics without type metadata retain the standard fallback glyph');
            await nativeClick(target+'.querySelector("summary[aria-label=\\\\"More card actions\\\\"]")');
            await wait(target+'.querySelector(".menu-items").matches(":popover-open")');
            const openGlyph = await evaluate('(() => {const button='+target+'.querySelector(".show-full-alert"),icons=[...button.querySelectorAll(".codicon")],icon=icons[0],r=icon.getBoundingClientRect(),b=button.getBoundingClientRect();const before=getComputedStyle(icon,"::before");return {count:icons.length,text:button.textContent.trim(),glyph:before.content.codePointAt(1),font:before.fontFamily,after:getComputedStyle(icon,"::after").content,width:r.width,height:r.height,dy:(r.top+r.bottom-b.top-b.bottom)/2,contained:r.left>=b.left+1&&r.right<=b.right-1&&r.top>=b.top+1&&r.bottom<=b.bottom-1};})()');
            assert.equal(openGlyph.count,1);
            assert.equal(openGlyph.text,'Open Topic');
            assert.equal(openGlyph.glyph,0xea94,'Open Topic emits the established go-to-file font glyph');
            assert.equal(openGlyph.font,'codicon');
            assert.ok(['none','normal'].includes(openGlyph.after),'No stray second glyph layer');
            assert.equal(openGlyph.width,16);
            assert.equal(openGlyph.height,16);
            assert.ok(openGlyph.contained && Math.abs(openGlyph.dy)<1,
              'The complete Open Topic glyph is centered and unclipped in its action button: '+JSON.stringify(openGlyph));
            const iconCaptureRect=await evaluate('(() => {const r='+target+'.querySelector(".show-full-alert .codicon").getBoundingClientRect();return {x:Math.floor(r.left),y:Math.floor(r.top),width:Math.ceil(r.right)-Math.floor(r.left),height:Math.ceil(r.bottom)-Math.floor(r.top)};})()');
            await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
            const renderedIcon=await window.webContents.capturePage(iconCaptureRect);
            await evaluate('(() => {const icon='+target+'.querySelector(".show-full-alert .codicon");icon.classList.replace("codicon-go-to-file","codicon-reference");icon.textContent=String.fromCodePoint(0xea94);})()');
            await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
            const referenceIcon=await window.webContents.capturePage(iconCaptureRect);
            await evaluate('(() => {const icon='+target+'.querySelector(".show-full-alert .codicon");icon.textContent="";icon.classList.replace("codicon-reference","codicon-go-to-file");})()');
            const inkMask = image => {
              const pixels=image.toBitmap();
              return Buffer.from(Array.from({length:pixels.length/4},(_,index)=>
                Number(pixels[index*4]<128&&pixels[index*4+1]<128&&pixels[index*4+2]<128)));
            };
            const actualInk=inkMask(renderedIcon),referenceInk=inkMask(referenceIcon);
            const differentPixels=[...actualInk].filter((pixel,index)=>pixel!==referenceInk[index]).length;
            assert.equal(differentPixels,0,
              'The painted Open Topic silhouette matches the single established glyph without stray or stacked fragments: '+JSON.stringify({rect:iconCaptureRect,actual:actualInk.filter(Boolean).length,reference:referenceInk.filter(Boolean).length}));
            assert.ok(actualInk.filter(Boolean).length>8,'The Open Topic glyph must actually paint, not render an empty font box');
            await assertCollapsedHeights();
            await assertMetadataContained('specific-alert');
            assert.equal(await evaluate(target+'.querySelector(".message-time").textContent'),'2 minutes ago');
            const widths=await evaluate('["specific-alert","other-alert"].map(id=>document.querySelector(\\'.document-host article[data-agent-message-id="\\'+id+\\'"]\\').getBoundingClientRect().width)');
            assert.ok(Math.abs(widths[0]-240)<1&&Math.abs(widths[1]-240*.94)<1,JSON.stringify(widths));
            await carouselKey('End');
            await wait('(()=>{const r='+card('fresh-alert')+'.getBoundingClientRect(),v='+carouselViewport+'.getBoundingClientRect();return r.right<=v.right+1&&r.left>=v.left-1;})()');
            await assertCollapsedHeights();
            await assertMetadataContained('fresh-alert');
            await evaluate('document.querySelector(".document-host .agent-message-callouts").style.width="280px"');
            await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
            await carouselKey('End');
            await wait('(()=>{const r='+card('fresh-alert')+'.getBoundingClientRect(),v='+carouselViewport+'.getBoundingClientRect();return r.right<=v.right+1&&r.left>=v.left-1;})()');
            await assertCollapsedHeights();
            await assertMetadataContained('fresh-alert');
            assert.ok(await evaluate('(()=>{const v='+carouselViewport+',active=v.querySelector(".is-snapped .agent-message");return Math.abs(active.getBoundingClientRect().width-Math.min(240,v.clientWidth))<1&&active.getBoundingClientRect().right<=v.getBoundingClientRect().right+1;})()'),'Narrow viewports retain fixed compact size and contain the full-scale native end card');
            await evaluate('document.querySelector(".document-host .agent-message-callouts").style.width=""');
            await carouselKey('Home');
            await wait('Math.abs('+target+'.getBoundingClientRect().left-'+carouselViewport+'.getBoundingClientRect().left)<1');
            assert.ok(await evaluate('(() => {const card='+target+',more=card.querySelector(".more-topics").getBoundingClientRect(),r=card.getBoundingClientRect();return more.right<=r.right&&more.width>0&&card.scrollWidth<=card.clientWidth;})()'));
            assert.ok(await evaluate('(() => {const card='+target+',controls=card.querySelector(".header-controls"),r=controls.getBoundingClientRect(),buttons=[...controls.querySelectorAll(":scope > button,:scope > details > summary")].map(button=>button.getBoundingClientRect());return Math.abs(r.right-card.getBoundingClientRect().right+11)<2&&buttons.length<=3&&buttons.every(button=>Math.abs(button.top-r.top)<1&&button.right<=r.right)&&!card.querySelector("[aria-label=Acknowledge]");})()'));
            await nativeClick(target+'.querySelector(".show-full-alert")');
            await assertExpanded('specific-alert');
            const destinationTitle = await selected();
            const sourceIndex = sourceOrder.indexOf('Alert source');
            assert.deepEqual(await order(), [
              ...sourceOrder.slice(0,sourceIndex+1),destinationTitle,...sourceOrder.slice(sourceIndex+1),
            ],'An alert link must retain its preview source and insert the destination immediately to its right');
            assert.equal(await evaluate('document.querySelector(".document-tab.selected").classList.contains("preview")'),false,
              'An alert destination is a link-opened permanent tab, not a replacement preview');
            const tabOrder=await order();
            await selectSource();
            assert.equal(await evaluate(target+'.querySelector("[aria-label=Acknowledge]")'),null);
            await nativeClick(card('reminder-alert')+'.querySelector("[aria-label=Snooze]")');
            await wait('document.querySelector("dialog[open]")');
            assert.equal(await selected(),'Alert source','Snooze must not navigate');
            await evaluate('document.querySelector("dialog[open]").close()');
            await wait('!document.querySelector("dialog[open]")');
            await nativeClick(card('approval-alert')+'.querySelector("input")');
            await evaluate('(() => {const input='+card('approval-alert')+'.querySelector("input");input.value="Reviewer";input.dispatchEvent(new Event("input",{bubbles:true}));})()');
            await nativeClick(card('approval-alert')+'.querySelector("[aria-label=\\\\"Record approved\\\\"]")');
            await wait('window.__tabsTest.decisions?.length===1');
            assert.equal(await selected(),'Alert source','Recorded decisions must not navigate');
            assert.equal(await evaluate('window.__tabsTest.decisions[0].id'),'approval-alert');
            await nativeClick(target+'.querySelector(".message-topic-link")');
            await assertExpanded('specific-alert');
            await nativeClick(target+'.querySelector(".message-title")');
            await wait('!document.querySelector(".document-host .agent-message-tile.expanded")');
            await delay(250);
            assert.equal(await evaluate('document.querySelector(".document-host .agent-message-tile.expanded")'),null,
              'The one-shot reveal must not reopen an alert the user minimized');
            await selectSource();
            await nativeClick(card('other-alert')+'.querySelector(".show-full-alert")');
            await assertExpanded('other-alert');
            assert.deepEqual(await order(),tabOrder,'Existing Topic tab must be reused without relocation or duplication');
            await selectSource();
            await nativeClick(target,true);
            await wait('document.querySelector(".document-host .agent-message-tile.expanded")?.dataset.messageId==="specific-alert"');
            assert.equal(await selected(),'Alert source','Card background expands inline, not a popup or navigation');
            await nativeClick(target+'.querySelector(".message-title")');
            await wait('!document.querySelector(".document-host .agent-message-tile.expanded")');
            await nativeClick(target+'.querySelector(".show-full-alert")');
            await assertExpanded('specific-alert');
            assert.deepEqual(await order(),tabOrder,'The Workstream open icon navigates instead of expanding inline');
            await selectSource();
            const primaryReads=await evaluate('window.__tabsTest.reads.filter(id=>id==="z-primary").length');
            await evaluate('window.__tabsTest.platformVMs["z-primary"].agentMessages.push(window.__tabsTest.platformVMs["alert-source"].agentMessages.find(message=>message.id==="fresh-alert"))');
            await nativeClick(card('fresh-alert')+'.querySelector(".show-full-alert")');
            await assertExpanded('fresh-alert');
            await assertMetadataContained('fresh-alert',true);
            await evaluate('document.querySelector(".document-host .agent-message-callouts").style.width="280px"');
            await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
            await assertMetadataContained('fresh-alert',true);
            await evaluate('document.querySelector(".document-host .agent-message-callouts").style.width=""');
            assert.equal(await evaluate('window.__tabsTest.reads.filter(id=>id==="z-primary").length'),primaryReads+1,
              'A Topic cached before the alert must refresh its messages to reveal the requested alert');
            assert.deepEqual(await order(),tabOrder);
            await selectSource();
            await evaluate('document.querySelector(".document-tab.selected .document-tab-select").dispatchEvent(new MouseEvent("dblclick",{bubbles:true}));window.__tabsTest.open("workstream","unrelated-preview")');
            await wait('document.querySelector(".document-tab.preview .document-tab-label")?.textContent==="unrelated-preview"');
            await selectSource();
            const beforeMessage = await order();
            await nativeClick(card('wide-alert')+'.querySelector(".show-full-alert")');
            await wait('document.querySelector(".document-host .kind-badge")?.textContent==="AgentMessage"');
            assert.equal(await selected(),'Workstream notice');
            const messageIndex = beforeMessage.indexOf('Alert source')+1;
            assert.deepEqual(await order(), [
              ...beforeMessage.slice(0,messageIndex),'Workstream notice',...beforeMessage.slice(messageIndex),
            ],'Workstream-wide alerts also open to the right without replacing an unrelated preview');
            assert.equal(await evaluate('document.querySelector(".document-tab.preview .document-tab-label").textContent'),'unrelated-preview');
            assert.equal(await evaluate('window.__tabsTest.reads.at(-1)'),'wide-alert');
            await selectSource();
            assert.ok(await evaluate(card('missing-alert')+'.innerText.includes("Topic unavailable")'));
            assert.ok(await evaluate(card('missing-alert')+'.innerText.includes("+1 more")'));
            await nativeClick(card('missing-alert')+'.querySelector(".show-full-alert")');
            await wait('document.querySelector(".document-host h1.title")?.textContent==="Missing primary Topic"');
            assert.equal(await selected(),'Missing primary Topic');
            assert.equal(await evaluate('window.__tabsTest.reads.at(-1)'),'missing-alert');
            assert.equal(await evaluate('window.__tabsTest.reads.includes("a-secondary")'),false,
              'An unavailable primary must not silently open another Topic');
            await selectSource();
            await evaluate('window.__tabsTest.hold="late-topic"');
            await nativeClick(card('late-alert')+'.querySelector(".show-full-alert")');
            await wait('window.__tabsTest.release && window.__tabsTest.reads.includes("late-topic")');
            await evaluate('[...document.querySelectorAll(".document-tab-select")].find(tab=>tab.textContent.trim()==="second").click();window.__tabsTest.release()');
            await delay(100);
            assert.equal(await selected(),'second','Late async navigation must not steal the selected tab or apply a stale reveal');
            assert.equal(await evaluate('[...document.querySelectorAll(".document-tab-label")].some(tab=>tab.textContent==="Delayed Topic")'),false);
            await nativeClick('document.querySelector(".topic-backlog-button")');
            await wait('document.querySelector("[aria-label=Workstreams] [role=tab]")');
            await nativeClick('[...document.querySelectorAll("[aria-label=Workstreams] [role=tab]")].find(tab=>tab.textContent==="first")');
            await wait('document.querySelector("[aria-label=Workstreams] [role=tab][aria-selected=true]")?.textContent==="first"');
            await wait('document.querySelector(".message-topic-link")');
            assert.equal(await evaluate('document.querySelector(".document-host .message-details").innerText'),'');
            await nativeClick(target+'.querySelector(".message-topic-link")');
            await assertExpanded('specific-alert');
            assert.equal(await evaluate('[...document.querySelectorAll(".document-tab-label")].filter(tab=>tab.textContent.startsWith("Z first")).length'),1);
            await nativeClick('[...'+target+'.querySelectorAll("button")].find(button=>button.getAttribute("aria-label")==="Close card")');
            await wait('!'+target);
            assert.equal(await evaluate('window.__tabsTest.platformVMs["z-primary"].agentMessages.find(message=>message.id==="specific-alert").status'),'resolved');
            assert.equal(await evaluate('window.__tabsTest.platformVMs["z-primary"].status'),'open');
            window.webContents.debugger.detach();
            console.log('tabs-browser: Workstream first Topic context, specific visible alert reveal, tab reuse, fallback, action isolation, stale navigation and Backlog navigation passed');
            return;
          }
          if (${catalogMode !== null}) {
            await wait('innerWidth===1400 && innerHeight===900');
            const mode=${JSON.stringify(catalogMode)},label=mode==='flows'?'Flow':'Runner';
            const panel=mode==='flows'?'flows':'host-tasks';
            const addSelector='#desktop-panel-'+panel+' [aria-label="Add '+label+'"]';
            const alertSelector='#desktop-panel-'+panel+' [role="alert"]';
            await evaluate('document.querySelector(".chat-rail .rail-reveal")?.click()');
            await wait('document.getElementById("desktop-tab-'+panel+'")');
            await evaluate('document.getElementById("desktop-tab-'+panel+'").click()');
            await wait('window.__tabsTest.snapshots?.length>0 && document.querySelector('+JSON.stringify(addSelector)+')');
            const before=await evaluate('structuredClone(window.__tabsTest.platform)');
            const beforeTabs=await persisted();
            async function clickAdd() {
              await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
              const point=await evaluate(\`(() => {
                const button=document.querySelector(\${JSON.stringify(addSelector)}),r=button.getBoundingClientRect();
                return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)};
              })()\`);
              assert.equal(await evaluate('document.elementFromPoint('+point.x+','+point.y+')?.closest("button")===document.querySelector('+JSON.stringify(addSelector)+')'),
                true,'Native Add input must hit the visible catalog button');
              window.webContents.sendInputEvent({type:'mouseMove',...point});
              window.webContents.sendInputEvent({type:'mouseDown',button:'left',...point,clickCount:1});
              window.webContents.sendInputEvent({type:'mouseUp',button:'left',...point,clickCount:1});
              await delay(50);
            }
            async function assertNoCreation() {
              assert.equal(await evaluate('window.__tabsTest.operations.filter(op=>op.action==="flow-create"||op.action==="runner-create").length'),0);
              assert.deepEqual(await evaluate('window.__tabsTest.platform'),before,'Blocked Add must not mutate existing Flow/Runner data');
              assert.deepEqual(await persisted(),beforeTabs,'Blocked Add must not open an existing document');
            }
            assert.equal(await evaluate('document.querySelector('+JSON.stringify(addSelector)+').disabled'),true,
              'Add must wait for the initial canonical snapshot');
            await clickAdd();
            await evaluate('document.querySelector('+JSON.stringify(addSelector)+').click()');
            await assertNoCreation();
            await evaluate(\`{
              const state=window.__tabsTest;state.failSnapshot=true;state.holdSnapshot=false;
              state.snapshots.splice(0).forEach(({reject})=>reject(new Error('Synthetic initial catalog failure')));
            }\`);
            await wait('document.querySelector('+JSON.stringify(alertSelector)+')?.textContent.includes("Synthetic initial catalog failure")');
            assert.equal(await evaluate('document.querySelector('+JSON.stringify(addSelector)+').disabled'),true,
              'A failed first load must not enable Add');
            await clickAdd();
            await assertNoCreation();
            const attempts=await evaluate('window.__tabsTest.operations.filter(op=>op.action==="snapshot").length');
            await wait('window.__tabsTest.operations.filter(op=>op.action==="snapshot").length>'+attempts);
            assert.ok(await evaluate('document.querySelector('+JSON.stringify(alertSelector)+')?.textContent.includes("Synthetic initial catalog failure")'),
              'Polling failures must keep the explicit initial-load error visible');
            await evaluate('window.__tabsTest.failSnapshot=false');
            await wait('document.querySelector('+JSON.stringify(addSelector)+')?.disabled===false');
            assert.equal(await evaluate('document.querySelector('+JSON.stringify(alertSelector)+')'),null,
              'Successful polling recovery must clear the error and enable Add');
            assert.ok(await evaluate('document.querySelector("#desktop-panel-'+panel+' .container-app-list-item")?.textContent.includes("Highlight")'));
            await clickAdd();
            await wait('window.__tabsTest.platform.'+mode+'.length===2');
            const created=await evaluate('window.__tabsTest.platform.'+mode+'.at(-1)');
            assert.notEqual(created.id,before[mode][0].id);
            const kind=mode==='flows'?'flow':'host-task';
            await wait('JSON.parse(localStorage.getItem("working-memory.desktop.document-tabs:v1:tab-test")).selectedKey==='+JSON.stringify(kind+':'+created.id));
            const nameSelector='[aria-label="'+label+' name"]';
            await wait('document.querySelector('+JSON.stringify(nameSelector)+')?.value==='+JSON.stringify(mode==='flows'?created.definition.name:created.name));
            assert.equal(await selected(),mode==='flows'?created.definition.name:created.name);
            assert.ok((await persisted()).tabs.some(tab=>tab.kind===kind&&tab.identifier===created.id));
            assert.equal((await persisted()).tabs.some(tab=>tab.identifier===before[mode][0].id),false,
              'Creation must not select the pre-existing document from the response');
            assert.equal(await evaluate('document.querySelector("#desktop-panel-'+panel+' .container-app-list-item[aria-pressed=true]")?.textContent.includes("Untitled")'),true);
            if (mode==='flows') await wait('document.querySelector(".flow-view .canvas .svelte-flow__node")');
            else await wait('document.querySelector('+JSON.stringify('.runner-editor '+nameSelector)+')?.disabled===false && document.querySelector(".runner-editor .cm-editor")');
            assert.equal(await evaluate('window.__tabsTest.operations.filter(op=>op.action=== '+JSON.stringify(mode==='flows'?'flow-create':'runner-create')+').length'),1);
            assert.deepEqual(await evaluate('window.__tabsTest.platform.connections'),before.connections);
            console.log('tabs-browser: '+mode+' Add waits for initial snapshot, preserves failure, recovers and selects the new native editor');
            return;
          }
          assert.equal(await selected(), 'second');
          assert.equal(await evaluate('document.querySelector(".document-tab-select").draggable'), true);
          assert.equal(await evaluate('document.querySelector(".document-tab-close").draggable'), false);

          await evaluate(\`window.__tabsTest.topicBody = '[New workstream](working-memory://open/workstream/linked) [Existing workstream](working-memory://open/workstream/second)';
            window.__tabsTest.open('topic', 'placement-canonical')\`);
          await wait('document.querySelector(".document-tab.preview .document-tab-label")?.textContent === "placement-preview"');
          assert.deepEqual(await order(), ['first', 'second', 'placement-preview', 'third', 'fourth']);
          await evaluate('document.querySelector(".document-tab.selected .document-tab-select").dispatchEvent(new MouseEvent("dblclick", {bubbles:true}))');
          await wait('document.querySelector(".document-tab.preview") === null');
          async function clickDocumentLink(id) {
            const point = await evaluate(\`(() => {
              const link = document.querySelector('.document-host .markdown-body a[href="working-memory://open/workstream/'+\${JSON.stringify(id)}+'"]');
              link.scrollIntoView({block:'nearest',inline:'nearest'});
              const bounds = link.getBoundingClientRect();
              const x = Math.round(bounds.left+bounds.width/2), y = Math.round(bounds.top+bounds.height/2);
              return {x,y,hit:link.contains(document.elementFromPoint(x,y))};
            })()\`);
            assert.ok(point.hit, 'Native document input must hit the rendered Working Memory link');
            window.webContents.sendInputEvent({type:'mouseDown',button:'left',x:point.x,y:point.y,clickCount:1});
            window.webContents.sendInputEvent({type:'mouseUp',button:'left',x:point.x,y:point.y,clickCount:1});
          }
          await clickDocumentLink('linked');
          await wait('document.querySelector(".document-tab.selected .document-tab-label")?.textContent === "linked"');
          const linkedOrder = ['first', 'second', 'placement-preview', 'linked', 'third', 'fourth'];
          assert.deepEqual(await order(), linkedOrder, 'An in-document link must insert immediately after the source tab');
          assert.deepEqual((await persisted()).tabs.map(tab => tab.identifier), ['first', 'second', 'placement-canonical', 'third', 'fourth']);
          await evaluate('[...document.querySelectorAll(".document-tab-select")].find(tab => tab.textContent.trim() === "placement-preview").click()');
          await clickDocumentLink('second');
          await wait('document.querySelector(".document-tab.selected .document-tab-label")?.textContent === "second"');
          assert.deepEqual(await order(), linkedOrder, 'Following a link to an existing tab must not move or duplicate it');
          assert.equal(await evaluate('document.querySelector(".document-tab.preview .document-tab-label").textContent'), 'linked');
          console.log('tabs-browser: native in-document links open beside the source and reuse existing tabs without relocation');
          await evaluate('localStorage.removeItem("working-memory.desktop.document-tabs:v1:tab-test")');
          await window.loadURL(url);
          await wait('document.querySelectorAll(".document-tab").length === 4');

          await drag('first', 'fourth', true);
          assert.deepEqual(await order(), ['second', 'third', 'fourth', 'first']);
          assert.equal(await selected(), 'second');
          assert.deepEqual((await persisted()).tabs.map(tab => tab.identifier), ['second', 'third', 'fourth', 'first']);
          await drag('first', 'third', false);
          assert.deepEqual(await order(), ['second', 'first', 'third', 'fourth']);
          await drag('fourth', 'second', false, true);
          assert.deepEqual(await order(), ['second', 'first', 'third', 'fourth']);
          assert.equal(await selected(), 'second');

          assert.equal(await evaluate(\`(() => {
            const dataTransfer = new DataTransfer();
            dataTransfer.setData('text/uri-list', 'working-memory://open/topic/foreign');
            const event = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer });
            document.querySelector('.document-tabs').dispatchEvent(event);
            return event.defaultPrevented;
          })()\`), false);
          await queueWorkstreamTab();
          await window.loadURL(url);
          await wait('document.querySelectorAll(".document-tab").length === 4');
          assert.deepEqual(await order(), ['second', 'first', 'third', 'fourth']);
          assert.equal(await selected(), 'second');

          await evaluate('window.__tabsTest.open("workstream", "preview")');
          await wait('document.querySelector(".document-tab.preview") !== null');
          await drag('preview', 'fourth', true);
          assert.deepEqual(await order(), ['second', 'first', 'third', 'fourth', 'preview']);
          assert.equal(await selected(), 'preview');
          assert.equal(await evaluate('document.querySelector(".document-tab.preview .document-tab-select").textContent.trim()'), 'preview');
          assert.equal((await persisted()).tabs.length, 4);
          await evaluate('window.__tabsTest.open("workstream", "next-preview")');
          await wait('document.querySelector(".document-tab.preview .document-tab-select")?.textContent.trim() === "next-preview"');
          assert.deepEqual(await order(), ['second', 'first', 'third', 'fourth', 'next-preview']);

          await evaluate('document.querySelectorAll(".document-tab-select")[1].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 400, clientY: 40 }))');
          await wait('document.querySelector(".document-tab-menu") !== null');
          await evaluate('Array.from(document.querySelectorAll(".document-tab-menu button")).find(button => button.textContent.includes("Close to the Right")).click()');
          await wait('document.querySelectorAll(".document-tab").length === 2');
          assert.deepEqual(await order(), ['second', 'first']);
          assert.equal(await selected(), 'first');
          await evaluate('document.querySelector(".document-tab-close").click()');
          await wait('document.querySelectorAll(".document-tab").length === 1');
          assert.deepEqual(await order(), ['first']);
          await evaluate('window.__tabsTest.open("workstream", "second")');
          await wait('document.querySelector(".document-tab.selected .document-tab-select").textContent.trim() === "second"');
          const change = () => evaluate('window.__tabsTest.change({mcpUrl:"http://127.0.0.1:7717/mcp",change:{resourceVersion:2,reset:false,changes:[{kind:"Workstream",id:"first",resourceVersion:2,deleted:false}]}})');
          const select = id => evaluate(\`Array.from(document.querySelectorAll(".document-tab-select")).find(tab => tab.textContent.trim() === \${JSON.stringify(id)}).click()\`);
          await evaluate('window.__tabsTest.reads = []');
          await change();
          await wait('window.__tabsTest.reads.length === 1');
          await delay(150);
          assert.deepEqual(await evaluate('window.__tabsTest.reads'), ['second']);
          await evaluate('window.__tabsTest.hold = "first"');
          await select('first');
          await wait('document.querySelector(".document-refresh-status") !== null');
          assert.equal(await selected(), 'first');
          assert.deepEqual(await evaluate('window.__tabsTest.reads'), ['second', 'first']);
          await evaluate('window.__tabsTest.release()');
          await wait('document.querySelector(".document-refresh-status") === null');
          await select('second');
          await delay(150);
          assert.deepEqual(await evaluate('window.__tabsTest.reads'), ['second', 'first']);
          await evaluate('window.__tabsTest.reads = []');
          await change();
          await wait('window.__tabsTest.reads.length === 1');
          assert.deepEqual(await evaluate('window.__tabsTest.reads'), ['second']);
          await evaluate('window.__tabsTest.fail = "first"');
          await select('first');
          await wait('document.querySelector(".live-update-error")?.textContent.includes("Synthetic refresh failure")');
          await select('second');
          await select('first');
          await wait('window.__tabsTest.reads.filter(id => id === "first").length === 2');
          await wait('document.querySelector(".document-refresh-status") === null');
          await wait('document.querySelector(".live-update-error") === null');
          assert.equal(await selected(), 'first');
          await evaluate('window.__tabsTest.editable = true');
          await change();
          await wait('document.querySelector(".document-host .title-input") !== null');
          await evaluate(\`(() => {
            window.__tabsTest.reads = [];
            const input = document.querySelector('input[aria-label="Workstream title"]');
            input.value = 'Local draft';
            input.dispatchEvent(new Event('input', { bubbles: true }));
          })()\`);
          await wait('typeof window.__tabsTest.finishSave === "function"');
          await change();
          await delay(250);
          assert.deepEqual(await evaluate('window.__tabsTest.reads'), []);
          assert.equal(await evaluate('document.querySelector(".document-host .title-input").value'), 'Local draft');
          await select('second');
          await evaluate('window.__tabsTest.finishSave()');
          await delay(150);
          assert.deepEqual(await evaluate('window.__tabsTest.reads'), ['second']);
          await evaluate('window.__tabsTest.open("workstream", "first")');
          await wait('window.__tabsTest.reads.includes("first")');
          await wait('document.querySelector(".document-refresh-status") === null');
          assert.equal(await evaluate('document.querySelector(".document-host .title-input").value'), 'Local draft');
          console.log('tabs-browser: reorder, cancellation, persistence, previews and close actions passed');
          console.log('tabs-browser: activation refresh, cached content and retry passed');
          console.log('tabs-browser: unsaved edits and inactive save completion passed');
          await evaluate('localStorage.removeItem("working-memory.desktop.document-tabs:v1:tab-test")');
          await window.loadURL(url);
          await wait('document.querySelectorAll(".document-tab").length === 4');
          assert.equal(await selected(), 'second');
          await select('first');
          await select('fourth');
          assert.deepEqual(await order(), ['first', 'second', 'third', 'fourth']);
          await evaluate(\`Array.from(document.querySelectorAll(".document-tab")).find(tab => tab.querySelector(".document-tab-select").textContent.trim() === "fourth").querySelector(".document-tab-close").click()\`);
          await wait('document.querySelectorAll(".document-tab").length === 3');
          assert.equal(await selected(), 'first', 'closing selected fourth returns to previously viewed first, not adjacent third');
          await evaluate(\`Array.from(document.querySelectorAll(".document-tab")).find(tab => tab.querySelector(".document-tab-select").textContent.trim() === "second").querySelector(".document-tab-close").click()\`);
          await wait('document.querySelectorAll(".document-tab").length === 2');
          assert.equal(await selected(), 'first', 'closing an inactive tab does not change selection');
          await evaluate('document.querySelector(".document-tab.selected .document-tab-close").click()');
          await wait('document.querySelectorAll(".document-tab").length === 1');
          assert.equal(await selected(), 'third', 'closed visited tabs are skipped');
          console.log('tabs-browser: manual selection history and inactive close passed');
          await evaluate('window.__tabsTest.editable=true; window.__tabsTest.open("topic","placement-preview")');
          await wait('document.querySelector(".document-tab.preview .document-tab-select")?.textContent.trim()==="placement-preview"');
          await wait('document.querySelectorAll(".active-rail [aria-current=page]").length === 3');
          assert.equal(await evaluate('getComputedStyle(document.querySelector(".active-rail .active-row.selected")).backgroundColor'), 'rgb(248, 223, 128)');
          window.webContents.debugger.attach('1.3');
          await window.webContents.debugger.sendCommand('DOM.enable');
          await window.webContents.debugger.sendCommand('CSS.enable');
          const {root} = await window.webContents.debugger.sendCommand('DOM.getDocument');
          for (const selector of [
            '.active-rail .active-row.selected .active-open',
            '.active-rail .focused-topic.selected .focused-topic-open',
            '.active-rail .focused-topic.selected .focused-topic-pin',
            '.active-rail .workstream-open',
          ]) {
            const {nodeId} = await window.webContents.debugger.sendCommand('DOM.querySelector', {nodeId:root.nodeId,selector});
            assert(nodeId, 'Missing hover target: ' + selector);
            await window.webContents.debugger.sendCommand('CSS.forcePseudoState', {nodeId,forcedPseudoClasses:['hover']});
            assert.equal(await evaluate('getComputedStyle(document.querySelector(' + JSON.stringify(selector) + ')).backgroundColor'),
              'rgba(0, 0, 0, 0)', 'Tree handles must not replace the row background on hover');
            await window.webContents.debugger.sendCommand('CSS.forcePseudoState', {nodeId,forcedPseudoClasses:[]});
          }
          assert.equal(await evaluate('getComputedStyle(document.querySelector(".active-rail .active-row.selected")).backgroundColor'), 'rgb(248, 223, 128)');
          window.webContents.debugger.detach();
          await evaluate('document.querySelector("summary[aria-label=\\\\"Topic actions\\\\"]").click()');
          await evaluate('document.querySelector("button[aria-label=\\\\"Refresh placement\\\\"]").click()');
          await wait('document.querySelector(".placement-review [aria-label=Accept]")?.disabled===false');
          await evaluate('document.querySelector(".placement-review [aria-label=Accept]").click()');
          await wait('window.__tabsTest.applied?.id==="placement-canonical"');
          assert.equal(await evaluate('document.querySelector(".document-tab.selected").classList.contains("preview")'),false);
          assert((await persisted()).tabs.some(tab=>tab.kind==="topic" && tab.identifier==="placement-canonical"));
          await evaluate('window.__tabsTest.open("workstream","another-preview")');
          await wait('document.querySelector(".document-tab.preview .document-tab-select")?.textContent.trim()==="another-preview"');
          assert.equal(await evaluate('document.querySelectorAll(".active-rail [aria-current=page]").length'), 0);
          assert((await order()).includes("placement-preview"));
          console.log('tabs-browser: placement Apply promotes and persists the preview topic');
          await select('placement-preview');
          await wait('document.querySelectorAll(".active-rail [aria-current=page]").length === 3');
          await evaluate('window.__tabsTest.nativeReady = true; window.__tabsTest.preparations.splice(0).forEach(finish => finish())');
          await delay(50);
          await drag('placement-preview', 'third', false);
          assert.equal(await selected(), 'placement-preview');
          assert((await evaluate('window.__tabsTest.nativeDrags.length')) > 0);
          await evaluate(\`(() => {
            const tab = [...document.querySelectorAll('.document-tab-select')].find(tab => tab.textContent.trim() === 'placement-preview');
            const dataTransfer = window.__externalTabDrag = new DataTransfer();
            window.__externalTabSource = tab;
            tab.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer }));
            window.__exportedTabData = {
              markdown: dataTransfer.getData('text/markdown'),
              file: dataTransfer.getData('text/uri-list'),
            };
            dataTransfer.clearData();
            const target = document.querySelector('.active-rail [data-workstream="first"]');
            target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer }));
          })()\`);
          await wait('document.querySelector(".active-rail .topic-drop-target") !== null');
          await evaluate(\`document.querySelector('.active-rail [data-workstream="first"]').dispatchEvent(new DragEvent('drop', {
            bubbles: true, cancelable: true, dataTransfer: window.__externalTabDrag,
          }))\`);
          await wait('window.__tabsTest.actions?.some(args => args[1] === "workingMemory.topic.transfer")');
          const transfer = await evaluate('window.__tabsTest.actions.find(args => args[1] === "workingMemory.topic.transfer")');
          assert.equal(transfer[0], 'first');
          assert.deepEqual(transfer[2], [{ topicId: 'placement-canonical', sourceWorkstream: '', move: true }]);
          assert.equal(await evaluate('window.__exportedTabData.markdown'), '[placement-preview](http://127.0.0.1:7718/open/topic/placement-canonical)');
          assert.equal(await evaluate('window.__exportedTabData.file'), 'file:///tmp/tab-context.md');
          await evaluate('window.dispatchEvent(new PointerEvent("pointermove", {buttons:0}))');
          await wait('document.querySelector(".document-tab.dragging") === null');
          assert.equal(await evaluate(\`(() => {
            const dataTransfer = new DataTransfer();
            const event = new DragEvent('dragover', {bubbles:true, cancelable:true, dataTransfer});
            document.querySelector('.document-tabs').dispatchEvent(event);
            return event.defaultPrevented;
          })()\`), false);
          await queueWorkstreamTab();
          await evaluate(\`(() => {
            const source = document.querySelector('.document-tab-select');
            const target = document.querySelector('.document-tabs');
            const dataTransfer = new DataTransfer();
            source.dispatchEvent(new DragEvent('dragstart', {bubbles:true,cancelable:true,dataTransfer}));
            dataTransfer.clearData();
            const bounds = target.getBoundingClientRect();
            target.dispatchEvent(new DragEvent('dragover', {bubbles:true,cancelable:true,dataTransfer,clientX:bounds.right-2}));
            target.dispatchEvent(new DragEvent('drop', {bubbles:true,cancelable:true,dataTransfer,clientX:bounds.right-2}));
          })()\`);
          await wait('document.querySelector(".document-tab.dragging") === null');
          await evaluate(\`(() => {
            document.querySelector('.document-tab-select').dispatchEvent(new DragEvent('dragstart', {
              bubbles:true,cancelable:true,dataTransfer:new DataTransfer(),
            }));
            window.__tabsTest.dragResult({filePath:'/tmp/tab-context.md',status:'failed',error:'Synthetic native drag failure'});
          })()\`);
          await wait('document.querySelector(".live-update-error")?.textContent.includes("Synthetic native drag failure")');
          assert.equal(await evaluate('document.querySelector(".document-tab.dragging")'), null);
          console.log('tabs-browser: canonical active-topic highlight, native rail drops, exports, reorder and failure cleanup passed');
          await select('placement-preview');
          await wait('document.querySelector(".active-rail .active-row.selected")');
          const topicStyle = await evaluate(\`(() => {
            const style=getComputedStyle(document.querySelector('.active-rail .active-row.selected'));
            return {background:style.backgroundColor,color:style.color,radius:style.borderRadius};
          })()\`);
          await evaluate('document.querySelector(".chat-rail .rail-reveal")?.click()');
          await wait('document.querySelectorAll(".desktop-header-tabs [role=tab]").length===5');
          assert.deepEqual(await evaluate('Array.from(document.querySelectorAll(".desktop-header-tabs [role=tab]")).map(tab=>tab.getAttribute("aria-label"))'),
            ['Log','Container Apps','Flows','Runners','Connections']);
          const railStyle = id => evaluate(\`(() => {
            const style=getComputedStyle(document.getElementById(\${JSON.stringify(id)}).querySelector('.codicon'));
            return {background:style.backgroundColor,color:style.color,radius:style.borderRadius};
          })()\`);
          await evaluate('document.getElementById("desktop-tab-flows").click()');
          await wait('Array.from(document.querySelectorAll(".container-app-list-item")).some(b=>b.textContent.includes("Highlight flow"))');
          await evaluate('Array.from(document.querySelectorAll(".container-app-list-item")).find(b=>b.textContent.includes("Highlight flow")).click()');
          await wait('document.querySelector("#desktop-tab-flows.selected")');
          assert.deepEqual(await railStyle('desktop-tab-flows'),topicStyle);
          await evaluate('document.getElementById("desktop-tab-connections").click()');
          assert.equal(await evaluate('document.querySelector("#desktop-tab-connections").getAttribute("aria-selected")'),'true');
          assert.equal(await evaluate('!!document.querySelector("#desktop-tab-flows.selected")'),true,
            'Browsing another rail must not move the active document highlight');
          assert.equal(await evaluate('getComputedStyle(document.getElementById("desktop-tab-connections"),"::before").borderTopWidth'),'1px');
          assert.equal(await evaluate('getComputedStyle(document.getElementById("desktop-tab-connections"),"::before").borderBottomWidth'),'0px');
          assert.equal(await evaluate('getComputedStyle(document.getElementById("desktop-tab-flows")).borderTopColor'),'rgba(0, 0, 0, 0)');
          assert.ok(await evaluate(\`(() => {
            const button=document.getElementById('desktop-tab-flows'),icon=button.querySelector('.codicon');
            return icon.getBoundingClientRect().left-button.getBoundingClientRect().left>=4;
          })()\`));
          assert.ok(await evaluate(\`document.getElementById('desktop-tab-connections').getBoundingClientRect().bottom>=
            document.querySelector('.chat-rail .desktop-header').getBoundingClientRect().bottom-1\`),
            'The active tab border must meet the panel without a bottom gap');
          await wait('Array.from(document.querySelectorAll(".container-app-list-item")).some(b=>b.textContent.includes("Highlight account"))');
          await evaluate('Array.from(document.querySelectorAll(".container-app-list-item")).find(b=>b.textContent.includes("Highlight account")).click()');
          await wait('document.querySelector("#desktop-tab-connections.selected")');
          assert.deepEqual(await railStyle('desktop-tab-connections'),topicStyle);
          const inset = await evaluate(\`(() => {
            const tab=document.getElementById('desktop-tab-connections'),icon=tab.querySelector('.codicon');
            const frame=getComputedStyle(tab,'::before'),tabBounds=tab.getBoundingClientRect(),iconBounds=icon.getBoundingClientRect();
            return {
              left:iconBounds.left-tabBounds.left-parseFloat(frame.left)-parseFloat(frame.borderLeftWidth),
              top:iconBounds.top-tabBounds.top-parseFloat(frame.top)-parseFloat(frame.borderTopWidth),
              bottom:tabBounds.bottom-iconBounds.bottom,
              frameRadius:parseFloat(frame.borderBottomLeftRadius),
              frameTopRadius:parseFloat(frame.borderTopLeftRadius),
              highlightRadius:parseFloat(getComputedStyle(icon).borderBottomLeftRadius)
            };
          })()\`);
          assert.ok(inset.left>=1 && inset.left<=2,'The border/highlight side gap must be 1–2px');
          assert.ok(inset.top>=1 && inset.top<=2,'The border/highlight top gap must be 1–2px');
          assert.ok(inset.bottom<=9,'Trim another 2px from the space below the icon');
          assert.equal(inset.frameTopRadius,inset.highlightRadius+2,'Keep the top curvature unchanged');
          assert.equal(inset.frameRadius,0,'The lower stem must join an outward flare, not round inward');
          for (const id of await evaluate('Array.from(document.querySelectorAll(".desktop-header-tabs [role=tab]")).filter((_,i,tabs)=>i===0||i===tabs.length-1).map(tab=>tab.id)')) {
            await evaluate('document.getElementById('+JSON.stringify(id)+').click()');
            await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())))');
            const join = await evaluate(\`(() => {
              const tab=document.getElementById(\${JSON.stringify(id)}), bounds=tab.getBoundingClientRect();
              const frame=getComputedStyle(tab,'::before'), header=tab.closest('.desktop-header'),rail=tab.closest('.chat-rail');
              return {left:bounds.left+parseFloat(frame.left),right:bounds.right-parseFloat(frame.right),bottom:bounds.bottom,
                header:getComputedStyle(header).backgroundColor,panel:getComputedStyle(rail).backgroundColor};
            })()\`);
            const viewport=await evaluate('({width:innerWidth,height:innerHeight})');
            const image=(await window.webContents.capturePage()).resize(viewport), size=image.getSize(), pixels=image.toBitmap({scaleFactor:1});
            assert.equal(pixels.length,size.width*size.height*4);
            const rgbAt=(x,y)=>{
              const offset=(Math.floor(y)*size.width+Math.floor(x))*4;
              return [pixels[offset+2],pixels[offset+1],pixels[offset]];
            };
            const matches=(x,y,color)=>rgbAt(x,y).every((channel,i)=>Math.abs(channel-Number(color.match(/\\d+/g)[i]))<=2);
            for (const x of [join.left-3,join.right+2]) {
              assert.ok(matches(x,join.bottom-7,join.header),'The upper outside of each flare stays in the header: '+JSON.stringify({id,join,size,x,actual:rgbAt(x,join.bottom-7)}));
              assert.ok(matches(x,join.bottom-1,join.panel),'Both lower corners must spread outward into the panel, including end tabs: '+JSON.stringify({id,join,size,x,actual:rgbAt(x,join.bottom-1)}));
            }
            assert.ok(matches((join.left+join.right)/2,join.bottom-1,join.panel),'The panel continues through the tab without a bottom border');
          }
          await evaluate('document.getElementById("desktop-tab-connections").click()');
          await evaluate('document.getElementById("desktop-tab-host-tasks").click()');
          await wait('Array.from(document.querySelectorAll(".container-app-list-item")).some(b=>b.textContent.includes("Highlight runner"))');
          await evaluate('Array.from(document.querySelectorAll(".container-app-list-item")).find(b=>b.textContent.includes("Highlight runner")).click()');
          await wait('document.querySelector("#desktop-tab-host-tasks.selected")');
          assert.deepEqual(await railStyle('desktop-tab-host-tasks'),topicStyle);
          await select('Highlight flow');
          await wait('document.querySelector("#desktop-tab-flows.selected")');
          await evaluate('document.querySelector(".document-tab.selected .document-tab-close").click()');
          await wait('document.querySelector("#desktop-tab-host-tasks.selected")');
          await select('placement-preview');
          await wait('document.querySelectorAll(".desktop-header-tabs .selected").length === 0');
          console.log('tabs-browser: right rail matches the active document and left topic styling');
          await evaluate('localStorage.removeItem("working-memory.desktop.document-tabs:v1:tab-test")');
          await window.loadURL(url);
          await wait('document.querySelectorAll(".document-tab").length === 4');
          window.setSize(1024, 677);
          await evaluate('new Promise(resolve => requestAnimationFrame(resolve))');
          async function tabInputPoint(id, selector) {
            const result = await evaluate(\`(async () => {
              const tab = [...document.querySelectorAll('.document-tab')].find(tab => tab.querySelector('.document-tab-label').textContent === \${JSON.stringify(id)});
              const control = tab.querySelector(\${JSON.stringify(selector)});
              control.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});
              let previous, stable = 0;
              for (let frame = 0; frame < 60 && stable < 2; frame++) {
                await new Promise(resolve => requestAnimationFrame(resolve));
                const current = control.getBoundingClientRect();
                stable = previous && Math.abs(current.left-previous.left) < .5
                  && Math.abs(current.top-previous.top) < .5 && Math.abs(current.width-previous.width) < .5 ? stable+1 : 0;
                previous = current;
              }
              if (stable < 2) throw new Error('Tab control did not settle before native input');
              const bounds = control.getBoundingClientRect();
              const x = Math.round(bounds.left+bounds.width/2), y = Math.round(bounds.top+bounds.height/2);
              return {x,y,hit:control.contains(document.elementFromPoint(x,y)),
                viewport:{width:innerWidth,height:innerHeight},bounds:bounds.toJSON(),
                strip:document.querySelector('.document-tabs').getBoundingClientRect().toJSON()};
            })()\`);
            assert.ok(result.hit,'Native tab input must hit '+id+': '+JSON.stringify(result));
            return {x:result.x,y:result.y};
          }
          async function pinMenu(id, label) {
            const bounds = await tabInputPoint(id, '.document-tab-select');
            window.webContents.sendInputEvent({type:'mouseMove',...bounds});
            window.webContents.sendInputEvent({type:'mouseDown',button:'right',...bounds,clickCount:1});
            window.webContents.sendInputEvent({type:'mouseUp',button:'right',...bounds,clickCount:1});
            await wait('document.querySelector(".document-tab-menu") !== null');
            await evaluate(\`[...document.querySelectorAll('.document-tab-menu button')].find(button => button.textContent.trim() === \${JSON.stringify(label)}).click()\`);
            await wait('document.querySelector(".document-tab-menu") === null');
          }
          const closeSlot = await evaluate(\`(() => {
            const tab = [...document.querySelectorAll('.document-tab')].find(tab => tab.querySelector('.document-tab-label').textContent === 'third');
            const bounds = tab.getBoundingClientRect(), button = tab.querySelector('.document-tab-close').getBoundingClientRect();
            return {right: bounds.right-button.right, top: button.top-bounds.top, width: button.width, height: button.height};
          })()\`);
          await pinMenu('third', 'Pin tab');
          assert.deepEqual(await order(), ['third', 'first', 'second', 'fourth']);
          assert.equal(await selected(), 'third');
          assert.deepEqual(await evaluate(\`(() => {
            const tab = document.querySelector('.document-tab.pinned'), button = tab.querySelector('button.document-tab-pin');
            const bounds = tab.getBoundingClientRect(), slot = button.getBoundingClientRect();
            return {pins: tab.querySelectorAll('.codicon-pinned').length, closes: tab.querySelectorAll('.document-tab-close, .codicon-close').length,
              label: button.getAttribute('aria-label'), title: button.title, draggable: button.draggable,
              visible: getComputedStyle(button).visibility, display: getComputedStyle(button).display,
              slot: {right: bounds.right-slot.right, top: slot.top-bounds.top, width: slot.width, height: slot.height}};
          })()\`), {pins:1,closes:0,label:'Unpin third',title:'Unpin third',draggable:false,visible:'visible',display:'grid',slot:closeSlot});
          await evaluate('window.__tabsTest.open("workstream","pin-preview")');
          await wait('document.querySelector(".document-tab.preview") !== null');
          assert.deepEqual(await order(), ['third', 'pin-preview', 'first', 'second', 'fourth']);
          await pinMenu('pin-preview', 'Pin tab');
          assert.equal(await evaluate('document.querySelector(".document-tab.preview")'), null);
          assert.deepEqual(await order(), ['third', 'pin-preview', 'first', 'second', 'fourth']);
          await evaluate('window.__tabsTest.open("workstream","later-preview")');
          await wait('document.querySelector(".document-tab.preview .document-tab-label")?.textContent === "later-preview"');
          await evaluate('window.__tabsTest.open("workstream","replacement-preview")');
          await wait('document.querySelector(".document-tab.preview .document-tab-label")?.textContent === "replacement-preview"');
          assert.deepEqual(await order(), ['third', 'pin-preview', 'replacement-preview', 'first', 'second', 'fourth']);
          await drag('fourth', 'third', false);
          assert.deepEqual(await order(), ['third', 'pin-preview', 'fourth', 'replacement-preview', 'first', 'second']);
          await drag('third', 'second', true);
          assert.deepEqual(await order(), ['pin-preview', 'third', 'fourth', 'replacement-preview', 'first', 'second']);
          assert.equal(await selected(), 'replacement-preview');
          assert.deepEqual((await persisted()).tabs.filter(tab=>tab.pinned).map(tab=>tab.identifier), ['pin-preview','third']);
          await window.loadURL(url);
          await wait('document.querySelectorAll(".document-tab").length === 5');
          assert.deepEqual(await order(), ['pin-preview', 'third', 'fourth', 'first', 'second']);
          assert.equal(await evaluate('document.querySelectorAll(".document-tab.pinned").length'), 2);
          assert.equal(await selected(), 'pin-preview');
          await pinMenu('pin-preview', 'Unpin tab');
          assert.deepEqual(await order(), ['third', 'pin-preview', 'fourth', 'first', 'second']);
          await evaluate('window.__tabsTest.open("workstream","after-unpin")');
          await wait('document.querySelector(".document-tab.preview .document-tab-label")?.textContent === "after-unpin"');
          assert.deepEqual(await order(), ['third', 'pin-preview', 'after-unpin', 'fourth', 'first', 'second']);
          assert.deepEqual((await persisted()).tabs.filter(tab=>tab.pinned).map(tab=>tab.identifier), ['third']);
          await window.loadURL(url);
          await wait('document.querySelectorAll(".document-tab").length === 5');
          assert.deepEqual(await order(), ['third', 'pin-preview', 'fourth', 'first', 'second']);
          assert.equal(await evaluate('document.querySelectorAll(".document-tab.pinned").length'), 1);
          console.log('tabs-browser: native right-click pin/unpin, preview promotion, pin-group drag boundaries and restore passed');
          await pinMenu('fourth', 'Pin tab');
          await select('first');
          const beforeUnpin = await order();
          async function clickTabControl(id, selector) {
            const bounds = await tabInputPoint(id, selector);
            window.webContents.sendInputEvent({type:'mouseMove',...bounds});
            window.webContents.sendInputEvent({type:'mouseDown',button:'left',...bounds,clickCount:1});
            window.webContents.sendInputEvent({type:'mouseUp',button:'left',...bounds,clickCount:1});
          }
          await clickTabControl('fourth', '.document-tab-pin');
          await wait(\`!document.querySelector('button[aria-label="Unpin fourth"]')\`);
          assert.deepEqual(await order(), beforeUnpin);
          assert.equal(await selected(), 'first');
          assert.deepEqual((await persisted()).tabs.filter(tab=>tab.pinned).map(tab=>tab.identifier), ['third']);
          assert.equal(await evaluate(\`document.querySelector('button[aria-label="Close fourth"] .codicon-close') !== null\`), true);
          await clickTabControl('fourth', '.document-tab-close');
          await wait('document.querySelectorAll(".document-tab").length === 4');
          assert.deepEqual(await order(), beforeUnpin.filter(id=>id!=='fourth'));
          assert.equal(await selected(), 'first');
          for (const key of ['Return', 'Space']) {
            if (key === 'Space') await pinMenu('third', 'Pin tab');
            await select('first');
            await evaluate(\`document.querySelector('button[aria-label="Unpin third"]').focus()\`);
            window.webContents.sendInputEvent({type:'keyDown',keyCode:key});
            if (key === 'Return') window.webContents.sendInputEvent({type:'char',keyCode:'\\r'});
            window.webContents.sendInputEvent({type:'keyUp',keyCode:key});
            await wait(\`document.querySelector('button[aria-label="Close third"]') !== null\`);
            assert.deepEqual(await order(), ['third','pin-preview','first','second']);
            assert.equal(await selected(), 'first');
          }
          await pinMenu('third', 'Pin tab');
          await pinMenu('third', 'Close');
          await wait('document.querySelectorAll(".document-tab").length === 3');
          assert.deepEqual(await order(), ['pin-preview','first','second']);
          console.log('tabs-browser: pin replaces X, pointer and keyboard unpin without closing or selecting, next X closes only its tab');
          window.setSize(1400, 900);
          await evaluate(\`localStorage.setItem("working-memory.desktop.document-tabs:v1:tab-test",JSON.stringify({
            version:1,tabs:[{kind:"Flow",identifier:"00000000-0000-4000-8000-000000000002",pinned:true},
              {kind:"connection",identifier:"00000000-0000-4000-8000-000000000005"},
              {kind:"workstream",identifier:"first"}],selectedKey:"Flow:00000000-0000-4000-8000-000000000002"
          }))\`);
          await window.loadURL(url);
          await wait('document.querySelector(".flow-view .canvas .svelte-flow__node")');
          assert.equal(await selected(),'Highlight flow','Corrupted saved Flow tabs must restore the native view and title');
          assert.equal((await persisted()).selectedKey,'flow:00000000-0000-4000-8000-000000000002');
          const platform=await evaluate('window.__tabsTest.platform');
          const flow=platform.flows[0], nativeVM=toResourceDocumentViewModel({
            kind:'Flow',metadata:{id:flow.id,labels:{},createdAt:1,updatedAt:2,deletedAt:null,resourceVersion:2},
            spec:{definition:flow.definition},status:{}
          });
          const wmId='00000000-0000-4000-8000-000000000005';
          const wmVM=toResourceDocumentViewModel({
            kind:'Connection',metadata:{id:wmId,labels:{},createdAt:1,updatedAt:2,deletedAt:null,resourceVersion:2},
            spec:{name:'Fixture Working Memory',workingMemory:{clientId:'00000000-0000-4000-8000-000000000006'}},status:{connected:true}
          });
          await evaluate('window.__tabsTest.platformVMs='+JSON.stringify({[flow.id]:nativeVM,[wmId]:wmVM}));
          for(let iteration=0;iteration<3;iteration++) {
            await select('first');
            const reads=await evaluate('window.__tabsTest.reads.length');
            await evaluate('window.__tabsTest.change('+JSON.stringify({
              mcpUrl:'http://127.0.0.1:7717/mcp',change:{resourceVersion:iteration+2,reset:false,
                changes:[{kind:'Flow',id:flow.id,resourceVersion:iteration+2,deleted:false}]}
            })+')');
            await wait('window.__tabsTest.reads.length>'+reads);
            await select('Highlight flow');
            await wait('window.__tabsTest.reads.filter(id=>id==='+JSON.stringify(flow.id)+').length==='+(iteration+1));
            await wait('document.querySelector(".flow-view .canvas .svelte-flow__node")');
            assert.equal(await selected(),'Highlight flow','Refresh must not replace the Flow diagram with JSON');
            assert.ok((await persisted()).tabs.some(tab=>tab.kind==='flow'&&tab.identifier===flow.id&&tab.pinned),
              'Refresh must retain the pinned Flow identity');
          }
          console.log('tabs-browser: generic Flow restore and repeated inactive refresh retain the native diagram');
          await evaluate('window.__tabsTest.editable=true;window.__tabsTest.open("topic","placement-canonical")');
          await wait('document.querySelector(".topic-document .title-input")?.value==="placement-preview"');
          await pinMenu('placement-preview','Pin tab');
          const topicTabs=await order();
          await select('Highlight flow');
          await evaluate(\`{
            const platform=window.__tabsTest.platform,flow=platform.flows[0],stage=flow.definition.stages[0];
            platform.items.push({id:'queue-topic',flowId:flow.id,stageId:stage.id,state:'succeeded',
              documentReference:{kind:'Topic',id:'placement-canonical',title:'Queue Topic title'},
              payload:{title:'Queue input'},runId:'queue-run',version:1,image:null,error:null,logs:'',bugId:null,createdAt:1});
            platform.stageCounts.push({flowId:flow.id,stageId:stage.id,state:'succeeded',count:1});
            document.querySelector('.svelte-flow__node').click();
          }\`);
          await wait("document.querySelector('[aria-label=\\"Stage queues\\"]')");
          await evaluate(\`Array.from(document.querySelectorAll('[aria-label="Stage queues"] button')).find(button=>button.textContent.includes('Completed')).click()\`);
          await wait('document.querySelector(".stage-queue .item a")');
          assert.equal(await evaluate('document.querySelector(".stage-queue .item a").getAttribute("href")'),
            'working-memory://open/topic/placement-canonical');
          const topicReads=await evaluate('window.__tabsTest.reads.filter(id=>id==="placement-canonical").length');
          await evaluate('document.querySelector(".stage-queue .item a").click()');
          await wait('document.querySelector(".topic-document .title-input")?.value==="placement-preview"');
          assert.equal(await evaluate('document.querySelector(".topic-document .title-input").disabled'),false,
            'Queue titles must open the editable Topic view, not the generic spec');
          assert.deepEqual(await order(),topicTabs,'Queue title navigation must reuse the normal Topic tab');
          assert.equal(await evaluate('window.__tabsTest.reads.filter(id=>id==="placement-canonical").length'),topicReads,
            'Opening an existing Topic must not resolve a second generic document');
          assert.equal((await persisted()).selectedKey,'topic:placement-canonical');
          assert.equal((await persisted()).tabs.filter(tab=>tab.identifier==='placement-canonical').length,1);
          console.log('tabs-browser: Topic queue title reuses the editable canonical Topic tab');
          await select('Fixture Working Memory');
          await wait("document.querySelector('input.platform-page-title')?.value==='Fixture Working Memory'");
          assert.equal((await persisted()).selectedKey,'connection:'+wmId,
            'Working Memory connection tabs must restore alongside OAuth connections');
          assert.ok(await evaluate('document.body.innerText.includes("No MCP client or owner credential is supplied to runners")'));
          console.log('tabs-browser: Working Memory connection restores its native view');
          await select('Highlight flow');
          await wait(\`document.querySelector('.flow-view .platform-page-head [aria-label="Delete Flow"]')\`);
          assert.ok(await evaluate(\`!!document.querySelector('.flow-view .platform-page-head [aria-label="Delete Flow"] .codicon-trash')\`),
            'Delete Flow must use the trash glyph in the top header');
          assert.equal(await evaluate(\`document.querySelector('[aria-label="Delete Flow"]').textContent.trim()\`),'',
            'Delete Flow must have no visible text');
          const deleteClick = () => evaluate(\`document.querySelector('[aria-label="Delete Flow"]').click()\`);
          await deleteClick();
          await wait('window.__tabsTest.deletions?.length===1');
          assert.equal(await selected(),'Highlight flow','Cancelling deletion must retain the tab');
          assert.ok(await evaluate('!!document.querySelector(".flow-view .svelte-flow__node")'));
          assert.deepEqual(await evaluate('window.__tabsTest.deletions[0]'),{id:flow.id,revision:flow.revision});
          await evaluate('window.__tabsTest.deleteResult="refuse"');
          await deleteClick();
          await wait(\`document.querySelector('.flow-view [role="alert"]')?.textContent.includes('pending flow items')\`);
          assert.equal(await selected(),'Highlight flow','Refused deletion must retain the usable tab');
          await evaluate('window.__tabsTest.deleteResult="confirm"');
          await deleteClick();
          await wait('!Array.from(document.querySelectorAll(".document-tab")).some(tab=>tab.textContent.includes("Highlight flow"))');
          await wait('!JSON.parse(localStorage.getItem("working-memory.desktop.document-tabs:v1:tab-test")).tabs.some(tab=>tab.kind==="flow")');
          await evaluate('document.getElementById("desktop-tab-flows").click()');
          await wait('!Array.from(document.querySelectorAll(".container-app-list-item")).some(button=>button.textContent.includes("Highlight flow"))');
          assert.equal(await evaluate('window.__tabsTest.platform.runners.length'),1);
          assert.equal(await evaluate('window.__tabsTest.platform.connections.length'),2);
          console.log('tabs-browser: top-header icon-only Flow deletion preserves cancellation/refusal, closes the tab and refreshes the catalog');
          } finally {
            // Keep the native view alive until WebContents closes; destroy()+exit()
            // can collect it mid-destruction (electron/electron#50688).
            const closed = once(window, 'closed');
            const destroyed = once(contents, 'destroyed');
            window.close();
            await Promise.all([closed, destroyed]);
            assert.equal(contents.isDestroyed(), true);
            assert.equal(window.isDestroyed(), true);
            console.log('tabs-browser: native window and WebContents closed before exit');
          }
        }).then(() => app.exit(0)).catch(error => { console.error(error); app.exit(1); });
      `);
      const { stdout, stderr } = await promisify(execFile)(executable, [script], {
        timeout: 60_000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '' },
      });
      expect(stdout, stderr).toContain('tabs-browser: native window and WebContents closed before exit');
      if (alertContext) {
        expect(stdout, stderr).toContain('tabs-browser: Workstream first Topic context, specific visible alert reveal, tab reuse, fallback, action isolation, stale navigation and Backlog navigation passed');
        return;
      }
      if (catalogMode) {
        expect(stdout, stderr).toContain('tabs-browser: '+catalogMode+' Add waits for initial snapshot, preserves failure, recovers and selects the new native editor');
        return;
      }
      expect(stdout, stderr).toContain('tabs-browser: reorder, cancellation, persistence, previews and close actions passed');
      expect(stdout, stderr).toContain('tabs-browser: native in-document links open beside the source and reuse existing tabs without relocation');
      expect(stdout, stderr).toContain('tabs-browser: activation refresh, cached content and retry passed');
      expect(stdout, stderr).toContain('tabs-browser: unsaved edits and inactive save completion passed');
      expect(stdout, stderr).toContain('tabs-browser: manual selection history and inactive close passed');
      expect(stdout, stderr).toContain('tabs-browser: canonical active-topic highlight, native rail drops, exports, reorder and failure cleanup passed');
      expect(stdout, stderr).toContain('tabs-browser: right rail matches the active document and left topic styling');
      expect(stdout, stderr).toContain('tabs-browser: generic Flow restore and repeated inactive refresh retain the native diagram');
      expect(stdout, stderr).toContain('tabs-browser: Working Memory connection restores its native view');
      expect(stdout, stderr).toContain('tabs-browser: top-header icon-only Flow deletion preserves cancellation/refusal, closes the tab and refreshes the catalog');
      expect(stdout, stderr).toContain('tabs-browser: native right-click pin/unpin, preview promotion, pin-group drag boundaries and restore passed');
      expect(stdout, stderr).toContain('tabs-browser: pin replaces X, pointer and keyboard unpin without closing or selecting, next X closes only its tab');
    } finally {
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
}

it.skipIf(process.platform === 'linux' && !process.env.DISPLAY)(
  'reorders actual desktop tabs, persists order and preserves selection, previews and close actions',
  () => runDocumentTabsBrowser(), 90_000,
);

it.skipIf(process.platform === 'linux' && !process.env.DISPLAY).each(['flows', 'runners'] as const)(
  'waits for the initial %s catalog before Add, preserves load errors and opens the created editor after polling recovery',
  mode => runDocumentTabsBrowser(mode), 90_000,
);

it.skipIf(process.platform === 'linux' && !process.env.DISPLAY)(
  'opens the first Workstream alert Topic with that specific alert visible, reusing tabs and preserving action isolation',
  () => runDocumentTabsBrowser(null, true), 90_000,
);
