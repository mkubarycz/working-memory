import { expect, it } from 'vitest';
import { createServer } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

async function runFlowBrowser(duplicatesOnly: boolean, popupOnly = false, emptyCatalog = false) {
  const executable: unknown = createRequire(import.meta.url)('electron');
  if (typeof executable !== 'string') throw new Error('Electron is unavailable.');
  const directory = await mkdtemp(join(tmpdir(), 'wm-flows-browser-'));
  const preload = join(directory, 'preload.cjs');
  await build({
    stdin: { contents: `
      const {contextBridge,ipcRenderer}=require('electron');
      const {toIpcPayload}=require(${JSON.stringify(fileURLToPath(new URL('../src/preload/ipcPayload.ts', import.meta.url)))});
      contextBridge.exposeInMainWorld('flowIpc', {
        operation: operation => ipcRenderer.invoke('flows:operation',toIpcPayload(operation)),
      });
    `, resolveDir: process.cwd() },
    outfile: preload, bundle: true, platform: 'node', format: 'cjs', external: ['electron'],
  });
  const fixture = `
    import { mount, unmount } from 'svelte';
    import FlowView from '/src/renderer/FlowView.svelte';
    import RunnerEditor from '/src/renderer/RunnerEditor.svelte';
    import PlatformCatalog from '/src/renderer/PlatformCatalog.svelte';
    import FlowConnections from '/src/renderer/FlowConnections.svelte';
    import { toIpcPayload } from '/src/preload/ipcPayload.ts';
    import { EditorView } from '@codemirror/view';
    import '/src/renderer/style.css';
    const id = () => crypto.randomUUID(), runnerId = id(), stageId = id(), flowId = id(), connectionId = id();
    const accounts = [{id:connectionId,name:'Gmail',clientId:'',authorizationUrl:'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl:'https://oauth2.googleapis.com/token',scopes:'gmail.readonly',connected:false}];
    const snapshot = {flows:[{id:flowId,revision:1,definition:{name:'Gmail to Working Memory',enabled:false,
      stages:[{id:stageId,name:'Gmail ingest',runnerId,ingestIntervalSeconds:0,concurrency:1,minIntervalMs:0,settings:{batchSize:10},connectionId:null,next:null,topicTypeId:null,x:0,y:0}]}}],
      runners:[{id:runnerId,name:'Gmail ingest',revision:1,publishedVersion:null,versions:[{version:1,hash:'a'.repeat(64),image:null,
        definition:{name:'Gmail ingest',description:'Fixture runner',source:'module.exports = async ({item, settings, context}) => ({items:[item]});',timeoutMs:30000}}]}],
      items:[{id:id(),flowId,stageId,state:'quarantined',payload:{title:'Synthetic mail'},runId:id(),version:1,image:'sha256:fixture',
        logs:'Synthetic failure log',error:'Synthetic connection failure',bugId:id(),createdAt:Date.now()}],topicTypes:[],
        connections:[{id:connectionId,name:'Gmail',revision:1,concurrency:1,minIntervalMs:0}],queues:[],
        flowActivity:{currentlyExecuting:2},runnerActivity:[{id:runnerId,currentlyExecuting:3,completed:1234,errors:7}],
        connectionActivity:[{id:connectionId,name:'Gmail',totalExecuting:5,flowExecuting:2,concurrency:6}]};
    snapshot.flows[0].definition.stages[0].y=80;
    snapshot.items.push({id:id(),flowId,stageId,state:'duplicate',deadLetterQueue:'Duplicates',
      duplicateOf:snapshot.items[0].id,payload:{sourceId:'synthetic:mail',messageId:'mail',title:'Duplicate subject before read'},
      runId:id(),version:null,image:null,error:null,logs:'Repeated ID retained.',bugId:null,createdAt:Date.now()});
    snapshot.stageCounts=[{flowId,stageId,state:'quarantined',count:1},{flowId,stageId,state:'duplicate',count:1}];
    for(let i=1;i<6;i++) {
      const previous=snapshot.flows[0].definition.stages.at(-1), next=id();previous.next=next;
      const {ingestIntervalSeconds,...downstream}=previous;
      snapshot.flows[0].definition.stages.push({...downstream,id:next,name:'Stage '+(i+1),next:null,x:i*230,y:80});
    }
    if (${popupOnly}) {
      const topicTypeId=id();
      snapshot.flows[0].definition.stages[0].topicTypeId=topicTypeId;
      snapshot.topicTypes=[{id:topicTypeId,label:'Legacy output type'}];
    }
    if (${emptyCatalog}) {
      snapshot.flows=[];snapshot.runners=[];snapshot.items=[];snapshot.stageCounts=[];
    }
    const state = window.__flowTest = {snapshot,operations:[],processRequests:[],opened:null,accounts,builds:0,tests:0};
    const copy = value => structuredClone(toIpcPayload(value));
    window.workingMemory = {
      flowOperation: async operation => {
        operation = await window.flowIpc.operation(operation);
        state.operations.push(copy(operation));
        if(operation.action === 'runner-report' && state.failRunnerReport) throw new Error('Synthetic bug report failure');
        if(operation.action === 'flow-save' && state.failSave) throw new Error('Synthetic stale flow revision');
        if(operation.action === 'flow-save') { snapshot.flows[0].definition=copy(operation.definition);snapshot.flows[0].revision++; }
        if(operation.action === 'runner-save') {const runner=snapshot.runners[0];runner.revision++;runner.versions.push({
          version:runner.versions.length+1,hash:'b'.repeat(64),image:null,definition:copy(operation.definition)});}
        if(operation.action === 'runner-publish') {
          const runner=snapshot.runners[0],version=runner.versions.find(v=>v.version===operation.version);
          if(!version.image)throw new Error('Build a staged image before publishing.');
          if(runner.revision!==operation.revision)throw new Error('Runner changed. Reload before saving.');
          runner.publishedVersion=operation.version;runner.revision++;
        }
        const response=copy(snapshot);
        if(operation.action==='snapshot'&&operation.flowId) response.items=response.items.filter(item=>
          item.flowId===operation.flowId&&(!operation.stageId||item.stageId===operation.stageId)
          &&(operation.deadLetterQueue==='Duplicates'?item.state==='duplicate':operation.completed?item.state==='succeeded':['queued','running','quarantined'].includes(item.state)));
        return response;
      },
      processFlowStage:async(flowId,stageId)=>{
        const itemId=id();state.processed={flowId,stageId};state.processRequests.push(state.processed);
        snapshot.items.push({id:itemId,flowId,stageId,state:'running',payload:{},runId:id(),version:1,image:'sha256:fixture',
          logs:'',error:null,bugId:null,createdAt:Date.now()});return {itemId};
      },
      flowRuntime:async()=>({running:0,error:null}),listFlowConnections:async()=>copy(accounts),listRunnerConnections:async()=>copy(accounts),
      readConnectionSettings:async id=>{
        const queue=snapshot.connections.find(c=>c.id===id);
        return copy({...accounts.find(c=>c.id===id),revision:queue.revision,
          concurrency:queue.concurrency,minIntervalMs:queue.minIntervalMs});
      },
      provisionWorkingMemoryConnection:async()=>{
        const connection={id:id(),type:'working-memory',name:'Working Memory',clientId:id(),connected:true};
        accounts.push(connection);
        snapshot.connections.push({id:connection.id,name:connection.name,revision:1,concurrency:1,minIntervalMs:0});
        return copy(connection);
      },
      saveWorkingMemoryConnection:async input=>{
        state.savedWorkingMemory=copy(input);
        const connection=accounts.find(c=>c.id===input.id);Object.assign(connection,{name:input.name});
        const queue=snapshot.connections.find(q=>q.id===input.id);Object.assign(queue,input,{revision:queue.revision+1});
        return copy(connection);
      },
      createFlowConnection:async()=>{
        const account={...accounts[0],id:id(),name:'Untitled connection'};accounts.push(account);
        snapshot.connections.push({id:account.id,name:account.name,revision:1,concurrency:1,minIntervalMs:0});
        snapshot.queues.push({key:'connection:'+account.id,jobId:id(),state:'queued',createdAt:Date.now(),startedAt:null,deadline:0});
        return copy(account);
      },
      saveFlowConnection:async input=>{
        state.savedConnection=copy(input);
        const account=accounts.find(a=>a.id===input.id);Object.assign(account,input);
        const queue=snapshot.connections.find(q=>q.id===input.id);Object.assign(queue,input,{revision:queue.revision+1});
        return copy(account);
      },
      importGoogleFlowClient:async id=>{
        state.importedClient=id;const account=accounts.find(a=>a.id===id);
        account.clientId='fixture.apps.googleusercontent.com';return copy(account);
      },
      connectFlowAccount:async setup=>{
        state.connectedAccount=copy(setup);const account=accounts.find(a=>a.id===setup.id);
        account.connected=true;return copy(account);
      },
      stageRunner:async(id,number)=>{
        const runner=snapshot.runners[0],version=runner.versions.find(v=>v.version===number);
        if(version.image)return {image:version.image,logs:'Already built'};
        state.builds++;
        if(state.failBuild) {
          version.buildError='Container syntax check failed';runner.revision++;
          throw new Error(version.buildError);
        }
        version.image='sha256:'+number.toString(16).padStart(64,'0');runner.revision++;
        return {image:version.image,logs:'Built successfully'};
      },
      buildAndPublishRunner:async(id,number)=>{
        await window.workingMemory.stageRunner(id,number);
        return window.workingMemory.flowOperation({action:'runner-publish',id,version:number,revision:snapshot.runners[0].revision});
      },
      testRunner:async(id,number)=>{
        state.tests++;
        const version=snapshot.runners[0].versions.find(v=>v.version===number);
        version.tested=false;version.testError='Sample connection failure';snapshot.runners[0].revision++;
        return {error:version.testError,logs:'Actual test failure'};
      },
    };
    const target=document.createElement('main');target.className='document-host platform-document';
    target.style.height='calc(100vh - 24px)';target.style.width='calc(100vw - 24px)';document.body.append(target);
    let component;
    state.showFlow = async (selectedFlowId=flowId) => {
      await unmount(component);
      component=mount(FlowView,{target,props:{flowId:selectedFlowId,onTitle:()=>{},onOpenRunner:openRunner,onOpenTopic:id=>state.openedTopic=id,onOpenDocument:id=>state.openedDocument=id,onDeleted:()=>{}}});
    };
    state.setStageSettings = value => {
      const view=EditorView.findFromDOM(target.querySelector('[data-editor="Stage settings JSON"] .cm-editor'));
      if(!view)throw new Error('Stage settings editor is unavailable.');
      view.dispatch({changes:{from:0,to:view.state.doc.length,insert:value}});
    };
    const openRunner = async (id,name,initialDraft=null) => {
      state.opened={id,name}; await unmount(component);
      component=mount(RunnerEditor,{target,props:{taskId:id,onTaskRead:()=>{},initialDraft}});
    };
    state.openRunner=openRunner;
    component=${emptyCatalog} ? mount(FlowConnections,{target,props:{connectionId,onTitle:()=>{},onOpenRunner:openRunner}})
      : mount(FlowView,{target,props:{flowId,onTitle:()=>{},onOpenRunner:openRunner,onOpenTopic:id=>state.openedTopic=id,onOpenDocument:id=>state.openedDocument=id,onDeleted:()=>{}}});
    const catalog=document.createElement('aside');document.body.append(catalog);
    mount(PlatformCatalog,{target:catalog,props:{mode:'connections',onSelect:async id=>{
      await unmount(component);component=mount(FlowConnections,{target,props:{connectionId:id,onTitle:()=>{}}});
    }}});
    const flows=document.createElement('aside');document.body.append(flows);
    mount(PlatformCatalog,{target:flows,props:{mode:'flows',onSelect:()=>{}}});
  `;
  const server = await createServer({
    configFile: false, root: process.cwd(), optimizeDeps: { include: ['svelte', '@xyflow/svelte', '@codemirror/view', '@codemirror/state', '@codemirror/commands', '@codemirror/language', '@codemirror/lang-javascript', '@codemirror/lang-json',
      '@codemirror/lang-markdown', '@lezer/highlight', '@lezer/markdown', '@lezer/javascript', '@dagrejs/dagre', 'markdown-it', 'turndown', 'zod'] },
    plugins: [svelte(), {
      name: 'flows-fixture',
      resolveId: id => id === '/flows-fixture.js' ? '\0flows-fixture' : undefined,
      load: id => id === '\0flows-fixture' ? fixture : undefined,
      configureServer(server) { server.middlewares.use((req, res, next) => {
        if (req.url !== '/flows-test.html') { next(); return; }
        res.setHeader('content-type', 'text/html');
        res.end('<html><body><script type="module" src="/flows-fixture.js"></script></body></html>');
      }); },
    }], server: { host: '127.0.0.1', port: 0 }, appType: 'custom',
  });
  try {
    await server.listen();
    const address = server.httpServer?.address();
    if (!address || typeof address === 'string') throw new Error('Fixture did not bind.');
    const script = join(directory, 'test.cjs');
    await writeFile(script, `
      const {app,BrowserWindow,ipcMain}=require('electron'); const assert=require('node:assert/strict');
      app.setPath('userData',${JSON.stringify(join(directory, 'profile'))});
      app.whenReady().then(async()=>{
        ipcMain.handle('flows:operation',(_event,operation)=>operation);
        // Offscreen rendering preserves the fixture viewport when macOS clamps ordinary windows to the display.
        const win=new BrowserWindow({show:false,width:1350,height:1200,enableLargerThanScreen:true,
          webPreferences:{preload:${JSON.stringify(preload)},contextIsolation:true,nodeIntegration:false,offscreen:true}});
        const rendererErrors=[];
        win.webContents.on('console-message',event=>{
          if(event.level==='error') {rendererErrors.push(event.message);console.error('flows-browser renderer: '+event.message);}
        });
        const evaluate=async code=>{try{return await win.webContents.executeJavaScript(code);}
          catch(error){throw new Error(code+'\\n'+error.message);}};
        const wait=async code=>{const end=Date.now()+15000;while(Date.now()<end){
          if(await evaluate(code))return;await new Promise(r=>setTimeout(r,25));}
          throw new Error(code+'\\n'+JSON.stringify({native:win.getContentBounds(),focused:win.isFocused(),
            renderer:await evaluate(\`({width:innerWidth,height:innerHeight,
              canvas:document.querySelector('.canvas')?.getBoundingClientRect().toJSON(),
              transform:document.querySelector('.svelte-flow__viewport') && getComputedStyle(document.querySelector('.svelte-flow__viewport')).transform,
              active:document.activeElement?.getAttribute('aria-label')})\`)})+'\\n'+await evaluate('document.body.innerText'));};
        const click=label=>evaluate("Array.from((document.querySelector('dialog[open]')||document).querySelectorAll('button')).find(b=>b.getAttribute('aria-label')==="+JSON.stringify(label)+"||b.textContent.trim()==="+JSON.stringify(label)+").click()");
        const stageClick=async(index=0,double=false)=>{
          await evaluate(\`new Promise(resolve => {
            let previous='',stable=0;
            const frame=()=>{
              const rect=document.querySelectorAll('.flow-stage-node strong')[\${index}].getBoundingClientRect();
              const current=JSON.stringify([rect.x,rect.y,rect.width,rect.height]);
              stable=current===previous?stable+1:0;previous=current;
              if(stable>=3)resolve();else requestAnimationFrame(frame);
            };requestAnimationFrame(frame);
          })\`);
          const point=await evaluate("(() => {const r=document.querySelectorAll('.flow-stage-node strong')["+index+"].getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)};})()");
          assert.ok(await evaluate("!!document.elementFromPoint("+point.x+","+point.y+")?.closest('.flow-stage-node')"),'Stage input must hit a visible node');
          win.webContents.sendInputEvent({type:'mouseMove',...point});
          for(let count=1;count<=(double?2:1);count++) {
            win.webContents.sendInputEvent({type:'mouseDown',...point,button:'left',clickCount:count});
            win.webContents.sendInputEvent({type:'mouseUp',...point,button:'left',clickCount:count});
          }
        };
        const escape=async()=>{
          win.webContents.sendInputEvent({type:'keyDown',keyCode:'Escape'});
          win.webContents.sendInputEvent({type:'keyUp',keyCode:'Escape'});
          await wait("!document.querySelector('dialog[open]')");
        };
        await win.loadURL('http://127.0.0.1:${address.port}/flows-test.html');
        await wait("innerWidth===1350 && innerHeight===1200");
        if (${emptyCatalog}) {
          await wait("document.querySelector('[aria-label=\\"Connection name\\"]')?.value==='Gmail'");
          assert.deepEqual(await evaluate("window.__flowTest.snapshot.flows"),[]);
          assert.deepEqual(await evaluate("window.__flowTest.snapshot.runners"),[]);
          await click('Import Google client JSON');
          await wait("document.body.innerText.includes('Desktop OAuth client imported securely')");
          await click('Connect Gmail');
          await wait("document.querySelector('.connection-editor > [role=status]')?.textContent==='Account connected. Select it in a Runner configuration.'");
          assert.ok(await evaluate("document.querySelector('.connection-editor .hint')?.textContent.includes('Account connected. Select it in a Runner configuration.')"));
          assert.equal(await evaluate("document.body.innerText.includes('starter runners are ready')"),false);
          assert.equal(await evaluate("document.body.innerText.includes('Open the Gmail List Messages runner')"),false);
          assert.equal(await evaluate("Array.from(document.querySelectorAll('button')).some(button=>button.textContent.includes('Debug List Messages'))"),false);
          assert.deepEqual(await evaluate("window.__flowTest.snapshot.flows"),[]);
          assert.deepEqual(await evaluate("window.__flowTest.snapshot.runners"),[]);
          assert.deepEqual(rendererErrors,[]);
          console.log('flows-browser: passed');win.destroy();app.exit(0);return;
        }
        await wait("document.querySelector('.svelte-flow__node')");
        if (${popupOnly}) {
          await stageClick();
          await wait("document.querySelector('[aria-label=\\"Stage queues\\"] button:not(:disabled)')");
          assert.equal(await evaluate("!!document.querySelector('dialog,.inspector')"),false);
          await click('Duplicates (1)');
          await wait("document.querySelector('.stage-queue .item')?.textContent.includes('Duplicate subject before read')");
          await stageClick(0,true);
          await wait("document.querySelector('dialog[open] .stage-settings')");
          const legacyTypeId=await evaluate("window.__flowTest.snapshot.flows[0].definition.stages[0].topicTypeId");
          assert.equal(await evaluate("document.querySelector('dialog[open]').textContent.includes('Create topics from output')"),false);
          assert.equal(await evaluate("Array.from(document.querySelectorAll('dialog[open] select')).some(select=>Array.from(select.options).some(option=>option.textContent.includes('No topic creation')))"),false);
          assert.equal(await evaluate("Array.from(document.querySelectorAll('dialog[open] select option')).some(option=>option.value==="+JSON.stringify(legacyTypeId)+")"),false);
          assert.ok(await evaluate("document.querySelector('[aria-label=\\"Stage queues\\"] button.active').textContent.includes('Duplicates')"),
            'Opening details must retain the selected queue tab');
          for(let i=0;i<12;i++) {
            win.webContents.sendInputEvent({type:'keyDown',keyCode:'Tab'});
            win.webContents.sendInputEvent({type:'keyUp',keyCode:'Tab'});
            assert.ok(await evaluate("document.querySelector('dialog[open]').contains(document.activeElement)"),'Tab focus must stay inside the native modal');
          }
          await evaluate("{const input=document.querySelector('[aria-label=\\"Stage name\\"]');input.value='Edited ingest';input.dispatchEvent(new Event('input',{bubbles:true}));window.__flowTest.setStageSettings('{\\"batchSize\\":17}');}");
          await wait("!document.querySelector('dialog[open] footer button').disabled");
          win.webContents.sendInputEvent({type:'mouseDown',x:2,y:2,button:'left',clickCount:1});
          win.webContents.sendInputEvent({type:'mouseUp',x:2,y:2,button:'left',clickCount:1});
          await wait("!document.querySelector('dialog[open]')");
          assert.ok(await evaluate("document.activeElement===document.querySelector('.svelte-flow__node')"),'Backdrop close must restore stage focus');
          await stageClick(0,true);
          await wait("document.querySelector('dialog[open] [aria-label=\\"Stage name\\"]')?.value==='Edited ingest'");
          assert.ok(await evaluate("document.querySelector('[aria-label=\\"Stage settings JSON\\"]').textContent.includes('17')"),'Closing and reopening must retain unsaved JSON');
          await evaluate("window.__flowTest.setStageSettings('{')");
          await click('Save flow');
          await wait("document.querySelector('dialog[open] [role=alert]')");
          await wait("!document.querySelector('[aria-label=\\"Close stage details\\"]').disabled");
          await escape();
          await stageClick(0,true);
          await wait("document.querySelector('dialog[open] [aria-label=\\"Stage settings JSON\\"]')");
          assert.equal(await evaluate("document.querySelector('[aria-label=\\"Stage settings JSON\\"]').textContent"),'{',
            'Invalid JSON must remain editable after closing rather than being silently discarded');
          await evaluate("window.__flowTest.setStageSettings('{\\"batchSize\\":17}')");
          await click('Save flow');
          await wait("window.__flowTest.snapshot.flows[0].definition.stages[0].settings.batchSize===17");
          assert.equal(await evaluate("window.__flowTest.snapshot.flows[0].definition.stages[0].topicTypeId"),legacyTypeId,
            'Saving unrelated stage settings must retain metadata used by published explicit creation code');
          await escape();
          const point=await evaluate("(() => {const r=document.querySelector('.flow-stage-node strong').getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)};})()");
          const beforeDrag=await evaluate("JSON.stringify(window.__flowTest.snapshot.flows[0].definition.stages[0])");
          const transformBeforeDrag=await evaluate("document.querySelector('.svelte-flow__node').style.transform");
          win.webContents.sendInputEvent({type:'mouseMove',...point});
          win.webContents.sendInputEvent({type:'mouseDown',...point,button:'left',clickCount:1});
          for(let step=1;step<=4;step++) {
            win.webContents.sendInputEvent({type:'mouseMove',x:point.x+step*10,y:point.y+step*5,button:'left'});
            await evaluate("new Promise(resolve=>requestAnimationFrame(resolve))");
          }
          win.webContents.sendInputEvent({type:'mouseUp',x:point.x+40,y:point.y+20,button:'left',clickCount:1});
          await wait("!document.querySelector('[aria-label=\\"Save flow\\"]').disabled");
          assert.equal(await evaluate("!!document.querySelector('dialog[open]')"),false,'Dragging must not open details');
          assert.notEqual(await evaluate("document.querySelector('.svelte-flow__node').style.transform"),transformBeforeDrag,'A native drag must move the stage');
          await evaluate("new Promise(resolve=>requestAnimationFrame(resolve))");
          await click('Save flow');
          await wait("JSON.stringify(window.__flowTest.snapshot.flows[0].definition.stages[0])!=="+JSON.stringify(beforeDrag));
          await evaluate("document.querySelectorAll('.svelte-flow__node')[1].focus()");
          win.webContents.sendInputEvent({type:'keyDown',keyCode:'F10',modifiers:['shift']});
          win.webContents.sendInputEvent({type:'keyUp',keyCode:'F10',modifiers:['shift']});
          await wait("document.querySelector('.stage-menu')");
          assert.equal(await evaluate("!!document.querySelector('dialog[open]')"),false,'Context menu must not open the popup by itself');
          await click('Inspect stage');
          await wait("document.querySelector('dialog[open] .stage-heading strong')?.textContent==='Stage 2'");
          await evaluate("document.querySelector('.stage-settings input[type=checkbox]').click()");
          await click('Save flow');
          await wait("window.__flowTest.snapshot.flows[0].definition.stages[1].deduplicateBySourceId===true");
          await wait("!document.querySelector('[aria-label=\\"Remove stage\\"]').disabled");
          await click('Remove stage');
          await wait("!document.querySelector('dialog[open]')");
          await click('Save flow');
          await wait("window.__flowTest.snapshot.flows[0].definition.stages.length===5");
          await stageClick(0,true);
          await wait("document.querySelector('dialog[open]')");
          await evaluate("window.__flowTest.snapshot.flows[0].definition.stages.shift()");
          await wait("!document.querySelector('dialog[open]') && document.querySelectorAll('.svelte-flow__node').length===4");
          await stageClick(0,true);
          await wait("document.querySelector('dialog[open]')");
          await evaluate(\`{
            const previous=window.__flowTest.snapshot.flows[0];
            const next=structuredClone(previous);next.id=crypto.randomUUID();next.definition.name='Other flow';
            next.definition.stages.forEach((stage,index)=>{stage.id=crypto.randomUUID();stage.x=index*230;stage.y=80;});
            next.definition.stages.forEach((stage,index)=>stage.next=next.definition.stages[index+1]?.id??null);
            window.__flowTest.snapshot.flows.push(next);
            window.__flowTest.showFlow(next.id);
          }\`);
          await wait("document.querySelector('[aria-label=\\"Flow name\\"]')?.value==='Other flow'");
          assert.equal(await evaluate("!!document.querySelector('dialog[open],.inspector')"),false,'Changing the flow host must dispose its popup');
          assert.ok(await evaluate("document.querySelector('.stage-queue').textContent.includes('Select a stage')"));
          win.setSize(760,720);
          await wait("document.querySelector('.canvas.vertical-layout')");
          await wait("Math.abs(document.querySelector('.stage-queue').getBoundingClientRect().width-240)<=1");
          const compact=await evaluate(\`(() => {
            const canvas=document.querySelector('.canvas').getBoundingClientRect(),queue=document.querySelector('.stage-queue').getBoundingClientRect(),
              host=document.querySelector('.document-host').getBoundingClientRect();
            return {height:canvas.height,queueWidth:queue.width,bottomGap:host.bottom-canvas.bottom,overlap:canvas.right>queue.left,rightGap:host.right-queue.right};
          })()\`);
          assert.ok(compact.height>=280 && compact.bottomGap<=13 && compact.rightGap<=13 && !compact.overlap,
            'A compact viewport must retain the right queue and fill the remaining canvas: '+JSON.stringify(compact));
          await stageClick(0,true);
          await wait("document.querySelector('dialog[open]')");
          assert.ok(await evaluate("(() => {const dialog=document.querySelector('dialog[open]'),rect=dialog.getBoundingClientRect();return dialog.matches(':modal') && rect.top>=0 && rect.bottom<=innerHeight && getComputedStyle(dialog).transform==='none';})()"),
            'The standard popup must remain in the native top layer and fit the compact viewport');
          await escape();
          assert.deepEqual(rendererErrors,[],'Popup lifecycle must not log stale-render errors');
          console.log('flows-browser: passed popup drafts, keyboard, backdrop, drag, deletion, host replacement and compact layout '+JSON.stringify(compact));
          win.destroy();app.exit(0);return;
        }
        if (${duplicatesOnly}) {
          await stageClick();
          await wait("document.querySelector('[aria-label=\\"Stage queues\\"]') && !document.querySelector('[aria-label=\\"Stage queues\\"] button').disabled");
          assert.ok(await evaluate("Math.abs(document.querySelector('.stage-queue').getBoundingClientRect().width-320)<=1"),'The right queue must have 320px at the normal viewport');
          assert.equal(await evaluate("!!document.querySelector('.inspector,dialog[open]')"),false);
          assert.ok(await evaluate("document.querySelector('.stage-queue .item').textContent.includes('Synthetic mail')"));
          await click('Duplicates (1)');
          await wait("document.querySelector('.stage-queue .item')?.textContent.includes('Duplicate subject before read')");
          await evaluate("document.querySelector('.stage-queue .item').click()");
          await wait("document.querySelector('.stage-queue').textContent.includes('Original item:')");
          assert.ok(await evaluate("document.querySelector('.stage-queue pre').textContent.includes('synthetic:mail')"));
          assert.equal(await evaluate("document.querySelector('.stage-queue').textContent.includes('Retry this stage')"),false);
          assert.equal(await evaluate("document.querySelector('.stage-queue').textContent.includes('Open bug report')"),false);
          assert.ok(await evaluate("window.__flowTest.operations.some(op=>op.action==='snapshot'&&op.deadLetterQueue==='Duplicates')"));
          await wait("!document.querySelector('[aria-label=\\"Stage queues\\"] button').disabled");
          await click('Processing');
          await wait("document.querySelector('.stage-queue .item')?.textContent.includes('Synthetic mail')");
          await evaluate(\`{
            const snapshot=window.__flowTest.snapshot,base=snapshot.items.find(item=>item.state==='quarantined');
            snapshot.items.push({...base,id:crypto.randomUUID(),state:'queued',payload:{title:'The word queued belongs to this subject'},
              version:null,image:null,error:null,bugId:null,logs:''});
            snapshot.items.push({...base,id:crypto.randomUUID(),state:'running',payload:{title:'Actively processing message'},error:null,bugId:null});
            snapshot.stageCounts.push({flowId:base.flowId,stageId:base.stageId,state:'queued',count:1},
              {flowId:base.flowId,stageId:base.stageId,state:'running',count:1});
          }\`);
          await click('Processing');
          await wait("document.querySelector('.stage-queue').textContent.includes('Actively processing message')");
          const queueLabels=await evaluate(\`(() => {
            const cards=Array.from(document.querySelectorAll('.stage-queue .item')),
              queued=cards.find(card=>card.textContent.includes('The word queued belongs to this subject'));
            return {queuedLabel:queued.querySelector('strong')?.textContent??null,
              titlePreserved:queued.textContent.includes('The word queued belongs to this subject'),
              otherLabels:cards.map(card=>card.querySelector('strong')?.textContent).filter(Boolean)};
          })()\`);
          assert.equal(queueLabels.queuedLabel,null,'Default queued status must not repeat on every row');
          assert.equal(queueLabels.titlePreserved,true,'Removing the status must not alter authored item titles');
          assert.deepEqual(queueLabels.otherLabels,['quarantined','running'],'Other Processing states must remain visible');
          await evaluate(\`{
            const snapshot=window.__flowTest.snapshot,base=snapshot.items[0],documentId=crypto.randomUUID()+' /?#%';
            window.__flowTest.documentId=documentId;
            snapshot.items.push({...base,id:crypto.randomUUID(),state:'succeeded',outputCount:1,
              documentReference:{kind:'Topic',id:documentId,title:'<b>Stored & linked title</b>'},
              payload:{title:'Original input title',sourceId:'fixture:created'},error:null,bugId:null,logs:'Created'});
          }\`);
          await click('Completed');
          await wait("document.querySelector('.stage-queue .item a')");
          assert.equal(await evaluate("document.querySelector('.stage-queue .item a').textContent.trim()"),'<b>Stored & linked title</b>');
          assert.equal(await evaluate("document.querySelector('.stage-queue .item a').getAttribute('href')"),
            'working-memory://open/topic/'+await evaluate("encodeURIComponent(window.__flowTest.documentId)"));
          assert.equal(await evaluate("!!document.querySelector('.stage-queue .item a b,button a')"),false,'Title must be escaped and anchors must not be nested in buttons');
          assert.equal(await evaluate("document.querySelector('.stage-queue .item').textContent.includes('1 outputs')"),true);
          await evaluate("document.querySelector('.stage-queue .item a').focus()");
          win.webContents.sendInputEvent({type:'keyDown',keyCode:'Enter'});
          win.webContents.sendInputEvent({type:'keyUp',keyCode:'Enter'});
          await wait("window.__flowTest.openedTopic===window.__flowTest.documentId");
          assert.equal(await evaluate("window.__flowTest.openedDocument??null"),null,'Topic links must not open a generic document');
          assert.equal(await evaluate("!!document.querySelector('.stage-queue pre')"),false,'Opening a title must not select the inspector');
          await evaluate("window.__flowTest.openedTopic=null;document.querySelector('.stage-queue .item a').click()");
          await wait("window.__flowTest.openedTopic===window.__flowTest.documentId");
          assert.equal(await evaluate("window.__flowTest.openedDocument??null"),null);
          await evaluate("window.__flowTest.openedTopic=null;document.querySelector('.stage-queue .item button.inspect').click()");
          await wait("document.querySelector('.stage-queue pre')?.textContent.includes('fixture:created')");
          assert.equal(await evaluate("window.__flowTest.openedTopic"),null,'Topic inspection must not navigate');
          assert.equal(await evaluate("window.__flowTest.openedDocument??null"),null);
          await evaluate(\`{
            const reference=window.__flowTest.snapshot.items.find(item=>item.documentReference).documentReference;
            reference.kind='topic';reference.title='Normalized Topic title';
          }\`);
          await click('Completed');
          await wait("document.querySelector('.stage-queue .item a')?.textContent.trim()==='Normalized Topic title'");
          assert.equal(await evaluate("document.querySelector('.stage-queue .item a').getAttribute('href')"),
            'working-memory://open/topic/'+await evaluate("encodeURIComponent(window.__flowTest.documentId)"));
          await evaluate("document.querySelector('.stage-queue .item a').click()");
          await wait("window.__flowTest.openedTopic===window.__flowTest.documentId");
          for (const kind of ['AgentMessage','Flow','Runner','Connection']) {
            await evaluate(\`{
              const state=window.__flowTest,item=state.snapshot.items.find(item=>item.documentReference);
              item.documentReference={kind:\${JSON.stringify(kind)},id:state.documentId,title:\${JSON.stringify(kind+' content title')}};
              state.openedTopic=null;state.openedDocument=null;
            }\`);
            await click('Completed');
            await wait("document.querySelector('.stage-queue .item a')?.textContent.trim()==="+JSON.stringify(kind+' content title'));
            assert.equal(await evaluate("document.querySelector('.stage-queue .item a').getAttribute('href')"),
              'working-memory://open/document/'+await evaluate("encodeURIComponent(window.__flowTest.documentId)"));
            await evaluate("document.querySelector('.stage-queue .item a').click()");
            await wait("window.__flowTest.openedDocument===window.__flowTest.documentId");
            assert.equal(await evaluate("window.__flowTest.openedTopic"),null,'Non-Topic links must keep the generic route');
            await evaluate("window.__flowTest.openedDocument=null;document.querySelector('.stage-queue .item button.inspect').click()");
            assert.equal(await evaluate("window.__flowTest.openedDocument"),null,'Generic inspection must not navigate');
            assert.ok(await evaluate("document.querySelector('.stage-queue pre').textContent.includes('fixture:created')"));
          }
          console.log('flows-browser: passed duplicate queue inspection, Topic title routing and generic links');
          assert.deepEqual(rendererErrors,[]);
          app.exit(0); return;
        }
        assert.equal(await evaluate("document.querySelector('.flow-stage-node').dataset.status"),'error');
        assert.equal(await evaluate("document.querySelector('.flow-stage-node [title=Errors]').textContent"),'1');
        assert.equal(await evaluate("document.querySelectorAll('.flow-stage-node .stage-count').length"),18);
        assert.equal(await evaluate("getComputedStyle(document.querySelector('.flow-stage-node')).textAlign"),'left');
        assert.equal(await evaluate("getComputedStyle(document.querySelector('.flow-stage-node strong')).fontWeight"),'700');
        assert.equal(await evaluate("document.querySelector('.flow-stage-node').textContent.includes('completed')"),false);
        assert.equal(await evaluate("!!document.querySelector('[aria-label=\\"Schedule seconds\\"]')"),false);
        assert.ok(await evaluate("!!document.querySelector('[aria-label=\\"Add Flow\\"] .codicon-add')"));
        assert.ok(await evaluate("!!document.querySelector('[aria-label=\\"Add Connection\\"] .codicon-add')"));
        assert.ok(await evaluate("document.querySelector('.stage-queue').textContent.includes('Select a stage')"));
        assert.equal(await evaluate("!!document.querySelector('.stage-placeholder')"),false);
        assert.equal(await evaluate("!!document.querySelector('.inspector')"),false);
        assert.ok(await evaluate("document.querySelector('.canvas').getBoundingClientRect().right<=document.querySelector('.stage-queue').getBoundingClientRect().left"));
        assert.equal(await evaluate("document.querySelector('.activity-tile .tile-value').textContent"),'2');
        assert.ok(await evaluate("document.querySelector('.connection-tile').textContent.includes('5 / 6') && document.querySelector('.connection-tile').textContent.includes('2 / 6')"));
        assert.ok(await evaluate("!!document.querySelector('.platform-page-head [aria-label=\\"Automatic runs\\"]')"));
        assert.equal(await evaluate("document.querySelector('.platform-version').textContent"),'v1');
        assert.equal(await evaluate("getComputedStyle(document.querySelector('.document-host')).maxWidth"),'none');
        const canvasGeometry=await evaluate(\`(() => {
          const host=document.querySelector('.document-host').getBoundingClientRect(),canvas=document.querySelector('.canvas').getBoundingClientRect(),
            queue=document.querySelector('.stage-queue').getBoundingClientRect();
          return {height:canvas.height,viewportHeight:innerHeight,bottomGap:host.bottom-canvas.bottom,leftInset:canvas.left-host.left,rightInset:host.right-queue.right,
            topDifference:Math.abs(canvas.top-queue.top),bottomDifference:Math.abs(canvas.bottom-queue.bottom),queueWidth:queue.width};
        })()\`);
        console.log('flows-browser: measured canvas geometry '+JSON.stringify(canvasGeometry));
        assert.ok(canvasGeometry.height>canvasGeometry.viewportHeight*.65,'Canvas must reclaim the available lower space at the actual viewport: '+JSON.stringify(canvasGeometry));
        assert.ok(canvasGeometry.bottomGap<=13 && canvasGeometry.leftInset<=13 && canvasGeometry.rightInset<=13,
          'Flow must use the available document height and width');
        assert.ok(canvasGeometry.topDifference<=1 && canvasGeometry.bottomDifference<=1,'Queue and canvas must share the available height');
        assert.ok(Math.abs(canvasGeometry.queueWidth-320)<=1,'Queue should gain room without overlapping the canvas');
        assert.ok(await evaluate("document.querySelector('.platform-page-head').getBoundingClientRect().top-document.querySelector('.document-host').getBoundingClientRect().top<=10"));
        await wait("new DOMMatrix(getComputedStyle(document.querySelector('.svelte-flow__viewport')).transform).a>=0.7");
        await evaluate(\`{
          const {flowId,stageId}=window.__flowTest.snapshot.items[0];
          window.__flowTest.snapshot.stageCounts=[
            {flowId,stageId,state:'queued',count:10},
            {flowId,stageId,state:'running',count:0},
            {flowId,stageId,state:'quarantined',count:1000}
          ];
        }\`);
        await wait("document.querySelector('.flow-stage-node [title=Queued]').textContent==='10'");
        const card=await evaluate(\`(() => {
          const node=document.querySelector('.flow-stage-node'),bounds=node.getBoundingClientRect(),style=getComputedStyle(node);
          const title=node.querySelector('.stage-title').getBoundingClientRect(),scale=bounds.width/node.offsetWidth;
          const badges=Array.from(node.querySelectorAll('.stage-count')).map(badge=>{
            const bounds=badge.getBoundingClientRect(),layout=getComputedStyle(badge),range=document.createRange();range.selectNodeContents(badge);
            const text=range.getBoundingClientRect();
            // Compare unscaled border-box dimensions; transformed rectangles introduce rounding error.
            return {value:badge.textContent,width:parseFloat(layout.width),height:parseFloat(layout.height),
              left:bounds.left,right:bounds.right,bottom:bounds.bottom,
              textPadding:Math.min(text.left-bounds.left,bounds.right-text.right,text.top-bounds.top,bounds.bottom-text.bottom)/scale,
              centerX:Math.abs((text.left+text.right-bounds.left-bounds.right)/2)/scale,
              centerY:Math.abs((text.top+text.bottom-bounds.top-bounds.bottom)/2)/scale};
          });
          return {top:(title.top-bounds.top)/scale-parseFloat(style.borderTopWidth),
            left:(title.left-bounds.left)/scale-parseFloat(style.borderLeftWidth),badges,
            leftInset:(badges[0].left-bounds.left)/scale-parseFloat(style.borderLeftWidth),
            rightInset:(bounds.right-badges[2].right)/scale-parseFloat(style.borderRightWidth),
            bottomInset:(bounds.bottom-Math.max(...badges.map(badge=>badge.bottom)))/scale-parseFloat(style.borderBottomWidth),
            gaps:[(badges[1].left-badges[0].right)/scale,(badges[2].left-badges[1].right)/scale]};
        })()\`);
        assert.ok(Math.abs(card.top-card.left)<0.5,'Title top and left padding must match');
        assert.ok(Math.abs(card.leftInset-card.left)<0.5 && Math.abs(card.rightInset-card.left)<0.5,
          'Badges must use the full content width with matching outer insets');
        assert.ok(Math.abs(card.bottomInset-card.left)<0.5,'Badges must retain bottom padding without overflowing the fixed-height card');
        assert.ok(Math.abs(card.gaps[0]-card.gaps[1])<0.5 && Math.min(...card.gaps)>=8,
          'Badges must have even, comfortable spacing');
        assert.deepEqual(card.badges.map(b=>b.value),['10','0','1000']);
        for (const badge of card.badges) {
          assert.ok(badge.textPadding>=4,'Numerals must fit with at least 4px of breathing room');
          assert.ok(badge.centerX<=1 && badge.centerY<=1,'Numerals must be centered inside their badge');
          assert.ok(badge.width>=badge.height,'Longer counts must expand rather than clip');
          if (badge.value.length<=2) assert.ok(Math.abs(badge.width-badge.height)<0.5,'One- and two-digit counts must be circular');
        }
        console.log('flows-browser: measured card geometry '+JSON.stringify(card));
        await evaluate("delete window.__flowTest.snapshot.stageCounts");
        await wait("document.querySelector('.flow-stage-node [title=Errors]').textContent==='1'");
        await evaluate("document.querySelector('[aria-label=\\"Automatic runs\\"]').click()");
        await wait("window.__flowTest.snapshot.flows[0].definition.enabled===true");
        assert.equal(await evaluate("window.__flowTest.snapshot.flows[0].definition.stages[0].ingestIntervalSeconds"),0);
        await wait("!document.querySelector('[aria-label=\\"Automatic runs\\"]').disabled");
        await evaluate("document.querySelector('[aria-label=\\"Automatic runs\\"]').click()");
        await wait("window.__flowTest.snapshot.flows[0].definition.enabled===false");
        await wait("!document.querySelector('[aria-label=\\"Automatic runs\\"]').disabled");
        const layoutButton=await evaluate(\`(() => {
          const button=document.querySelector('[aria-label="Auto-layout"]'),rect=button.getBoundingClientRect(),
            canvas=document.querySelector('.canvas').getBoundingClientRect(),icon=button.querySelector('.codicon-sync');
          return {count:document.querySelectorAll('[aria-label="Auto-layout"]').length,text:button.textContent.trim(),
            glyph:!!icon && getComputedStyle(icon,'::before').content!=='none',
            color:icon && getComputedStyle(icon).color,top:rect.top-canvas.top,right:canvas.right-rect.right,
            inside:rect.left>=canvas.left && rect.right<=canvas.right && rect.bottom<=canvas.bottom};
        })()\`);
        assert.equal(layoutButton.count,1,'Auto-layout must have one diagram-local control');
        assert.equal(layoutButton.text,'','Auto-layout must be icon-only');
        assert.ok(layoutButton.glyph,'Auto-layout must render the circular-arrow glyph');
        assert.equal(layoutButton.color,'rgb(232, 62, 140)','Auto-layout must use the existing pink accent');
        assert.ok(layoutButton.inside && layoutButton.top>=0 && layoutButton.top<=24
          && layoutButton.right>=0 && layoutButton.right<=24,'Auto-layout must float at the diagram upper right');
        const arrowheadCount=\`Array.from(document.querySelectorAll('.svelte-flow__edge-path')).filter(path => {
          const reference=path.getAttribute('marker-end');
          if(!reference || reference==='none')return false;
          const id=reference.slice(reference.indexOf('#')+1).replace(/['")]+$/,'');
          return !!document.getElementById(id)?.querySelector('polyline, polygon, path');
        }).length\`;
        await wait(arrowheadCount+'===5');
        const beforeLayout=await evaluate("window.__flowTest.snapshot.flows[0].definition.stages.map(({x,y,...stage})=>stage)");
        await click('Auto-layout');
        await click('Save flow');
        await wait("window.__flowTest.snapshot.flows[0].revision===4");
        assert.deepEqual(await evaluate("window.__flowTest.snapshot.flows[0].definition.stages.map(({x,y})=>({x,y}))"),
          [12,196,380,564,748,932].map(x=>({x,y:12})),'Auto-layout must save the recalculated Dagre positions');
        assert.deepEqual(await evaluate("window.__flowTest.snapshot.flows[0].definition.stages.map(({x,y,...stage})=>stage)"),
          beforeLayout,'Auto-layout must preserve execution links and stage configuration');
        const stageSwitchGeometry=await evaluate(\`(() => {
          const card=document.querySelector('.flow-stage-node'),bounds=card.getBoundingClientRect(),
            toggle=card.querySelector('[role=switch]').getBoundingClientRect(),scale=bounds.width/card.offsetWidth;
          return {top:(toggle.top-bounds.top)/scale,right:(bounds.right-toggle.right)/scale};
        })()\`);
        assert.ok(Math.abs(stageSwitchGeometry.top-11)<1 && Math.abs(stageSwitchGeometry.right-11)<1,
          'Stage switch must align to the upper-right content inset');
        const position=await evaluate("JSON.stringify(window.__flowTest.snapshot.flows[0].definition.stages[0])");
        await evaluate("document.querySelector('.flow-stage-node [role=switch]').click()");
        await wait("window.__flowTest.snapshot.flows[0].definition.stages[0].enabled===false");
        await wait("!document.querySelector('.flow-stage-node [role=switch]').disabled");
        assert.equal(await evaluate("!!document.querySelector('.inspector')"),false,'Switch clicks must not select a stage');
        const afterPosition=await evaluate("JSON.stringify(window.__flowTest.snapshot.flows[0].definition.stages[0])");
        assert.deepEqual(JSON.parse(afterPosition),{...JSON.parse(position),enabled:false},'Switch clicks must not move or reconfigure stages');
        await evaluate("document.querySelector('.flow-stage-node [role=switch]').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))");
        assert.equal(await evaluate("!!document.querySelector('dialog[open]')"),false,'Double-clicking a switch must not open details');
        await stageClick();
        await wait("document.querySelector('[aria-label=\\"Stage queues\\"]')");
        assert.equal(await evaluate("!!document.querySelector('.inspector,dialog[open]')"),false,'Single-click must show only the right queue');
        const zoomBefore=await evaluate("new DOMMatrix(getComputedStyle(document.querySelector('.svelte-flow__viewport')).transform).a");
        await stageClick(0,true);
        await wait("document.querySelector('dialog[open] .inspector')");
        assert.ok(await evaluate("!!document.querySelector('dialog.popup-dialog .popup-frame .popup-heading')"),'Details must use the standard popup');
        assert.ok(await evaluate("document.querySelector('dialog').matches(':modal') && !document.querySelector('.canvas dialog')"),
          'Popup must use the native top layer outside graph transforms');
        assert.equal(await evaluate("document.querySelector('.workbench > .inspector')"),null,'Inspector must not remain inline');
        assert.equal(await evaluate("new DOMMatrix(getComputedStyle(document.querySelector('.svelte-flow__viewport')).transform).a"),zoomBefore,
          'Double-click details must not zoom the diagram');
        await wait("document.querySelector('[aria-label=\\"Stage queues\\"]')?.textContent.includes('Duplicates (0)')");
        assert.equal(await evaluate("document.querySelector('.stage-heading [role=switch]').checked"),false);
        assert.equal(await evaluate("!!document.querySelector('.stage-settings [aria-label=\\"Queue start interval\\"]')"),false);
        assert.ok(await evaluate("['Report stage bug','Remove stage','Open task'].every(label=>document.querySelector('.stage-heading [aria-label=\\"'+label+'\\"]'))"));
        await evaluate("document.querySelector('.stage-heading [role=switch]').click()");
        await wait("window.__flowTest.snapshot.flows[0].definition.stages[0].enabled===true");
        await wait("document.querySelector('.flow-stage-node [role=switch]').checked&&!document.querySelector('.stage-heading [role=switch]').disabled");
        assert.equal(await evaluate("!!document.querySelector('[role=alert]')"),false);
        const headingGeometry=await evaluate(\`(() => {
          const heading=document.querySelector('.stage-heading'),toggle=heading.querySelector('[role=switch]').getBoundingClientRect();
          return Array.from(heading.querySelectorAll('button')).map(button=>{
            const bounds=button.getBoundingClientRect();
            return {left:bounds.left,centerDelta:Math.abs((bounds.top+bounds.bottom-toggle.top-toggle.bottom)/2)};
          });
        })()\`);
        assert.ok(headingGeometry.every(action=>action.centerDelta<=1),'Stage actions and switch must share one aligned row');
        await evaluate("window.__flowTest.failSave=true;document.querySelector('.stage-heading [role=switch]').click()");
        await wait("document.querySelector('[role=alert]')?.textContent.includes('Synthetic stale flow revision')");
        await wait("!document.querySelector('.stage-heading [role=switch]').disabled");
        assert.equal(await evaluate("document.querySelector('.stage-heading [role=switch]').checked"),true,'Failed saves must restore persisted switch state');
        assert.equal(await evaluate("document.querySelector('.flow-stage-node [role=switch]').checked"),true);
        await evaluate("document.querySelector('[aria-label=\\"Automatic runs\\"]').click()");
        await wait("!document.querySelector('[aria-label=\\"Automatic runs\\"]').disabled");
        assert.equal(await evaluate("document.querySelector('[aria-label=\\"Automatic runs\\"]').checked"),false,'Failed master saves must restore persisted state');
        await evaluate("window.__flowTest.failSave=false");
        assert.equal(await evaluate("document.querySelector('[aria-label=\\"Schedule seconds\\"]').value"),'0');
        await evaluate("{const timer=document.querySelector('[aria-label=\\"Schedule seconds\\"]');timer.value='60';timer.dispatchEvent(new Event('input',{bubbles:true}));}");
        await click('Save flow');
        await wait("window.__flowTest.snapshot.flows[0].definition.stages[0].ingestIntervalSeconds===60");
        assert.equal(await evaluate("'intervalSeconds' in window.__flowTest.snapshot.flows[0].definition"),false);
        await evaluate("{const timer=document.querySelector('[aria-label=\\"Schedule seconds\\"]');timer.value='0';timer.dispatchEvent(new Event('input',{bubbles:true}));}");
        await click('Save flow');
        await wait("window.__flowTest.snapshot.flows[0].definition.stages[0].ingestIntervalSeconds===0");
        assert.ok(await evaluate("document.querySelector('dialog[open]').getBoundingClientRect().bottom<=innerHeight"));
        assert.ok(await evaluate("document.querySelector('dialog[open]').contains(document.activeElement)"),'Popup must own focus');
        assert.ok(await evaluate("Math.abs(document.querySelector('.canvas').getBoundingClientRect().top-document.querySelector('.stage-queue').getBoundingClientRect().top)<=1"));
        await escape();
        assert.ok(await evaluate("document.activeElement===document.querySelector('.svelte-flow__node')"),
          'Escape must restore node focus: '+await evaluate("document.activeElement.outerHTML.slice(0,500)"));
        await evaluate("document.querySelector('.svelte-flow__pane').dispatchEvent(new MouseEvent('click',{bubbles:true}))");
        await wait("!document.querySelector('[aria-label=\\"Stage queues\\"]')&&!document.querySelector('.inspector')");
        await evaluate("document.querySelector('.svelte-flow__node').focus()");
        win.webContents.sendInputEvent({type:'keyDown',keyCode:'Return'});
        win.webContents.sendInputEvent({type:'keyUp',keyCode:'Return'});
        await wait("document.querySelector('dialog[open] .inspector')");
        await click('Settings');
        await wait("document.querySelector('.stage-settings [aria-label=\\"Queue concurrency\\"]')");
        await evaluate("{const concurrency=document.querySelector('.stage-settings [aria-label=\\"Queue concurrency\\"]');concurrency.value='2';concurrency.dispatchEvent(new Event('input',{bubbles:true}));}");
        await click('Save flow');
        await wait("window.__flowTest.snapshot.flows[0].definition.stages[0].concurrency===2");
        await click('Close stage details');
        await wait("!document.querySelector('dialog[open]')");
        await evaluate("document.querySelector('.svelte-flow__node').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:200,clientY:100}))");
        await wait("document.querySelector('.stage-menu')");
        assert.ok(await evaluate("document.querySelector('.stage-menu').textContent.includes('Ingest 1 Batch (10)')"));
        await evaluate("document.querySelector('.platform-page-title').click()");
        await wait("!document.querySelector('.stage-menu')");
        assert.equal(await evaluate("window.__flowTest.processed"),undefined,'Outside dismissal must not process');
        await evaluate("document.querySelector('.svelte-flow__node').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:200,clientY:100}))");
        await wait("document.querySelector('.stage-menu')");
        await evaluate("window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
        await wait("!document.querySelector('.stage-menu')");
        assert.equal(await evaluate("window.__flowTest.processed"),undefined,'Escape dismissal must not process');
        await evaluate("document.querySelectorAll('.svelte-flow__node')[1].dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:200,clientY:100}))");
        await wait("document.querySelector('.stage-menu')");
        assert.ok(await evaluate("Array.from(document.querySelectorAll('.stage-menu [role=menuitem]')).some(b=>b.textContent.trim()==='Process 1 item')"));
        await evaluate("Array.from(document.querySelectorAll('.stage-menu [role=menuitem]')).find(b=>b.textContent.trim()==='Inspect stage').click()");
        await wait("document.querySelector('.stage-heading strong').textContent==='Stage 2'");
        assert.ok(await evaluate("!!document.querySelector('dialog[open]')"),'Context inspection must open details');
        assert.equal(await evaluate("window.__flowTest.processed"),undefined,'Inspect must not process');
        await escape();
        await evaluate("document.querySelector('.svelte-flow__node').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:200,clientY:100}))");
        await wait("document.querySelector('.stage-menu')");
        await evaluate("Array.from(document.querySelectorAll('[role=menuitem]')).find(b=>b.textContent.trim()==='Ingest 1 Batch (10)').click()");
        await wait("window.__flowTest.processed?.stageId===window.__flowTest.snapshot.flows[0].definition.stages[0].id");
        await wait("!document.querySelector('.stage-menu')");
        await stageClick();
        await wait("document.querySelector('.stage-queue h3').textContent.includes('Gmail ingest')");
        await evaluate("window.__flowTest.snapshot.flows[0].definition.stages[0].settings.batchSize=7");
        await evaluate("document.querySelector('.svelte-flow__node').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:200,clientY:100}))");
        await wait("document.querySelector('.stage-menu')?.textContent.includes('Ingest 1 Batch (7)')");
        await evaluate("document.querySelector('.svelte-flow__pane').dispatchEvent(new MouseEvent('click',{bubbles:true}))");
        await wait("!document.querySelector('.stage-menu')");
        await evaluate("document.querySelector('.svelte-flow__node').dispatchEvent(new MouseEvent('click',{bubbles:true}))");
        await wait("document.querySelector('.flow-stage-node [title=Running]').textContent==='1'");
        assert.equal(await evaluate("document.querySelector('.flow-stage-node').dataset.status"),'error','Errors must remain visible while work is running');
        await evaluate("document.querySelector('.stage-items button.item').click()");
        assert.equal(await evaluate("!!document.querySelector('dialog[open]')"),false,'Queue inspection must not open settings');
        await wait("document.body.innerText.includes('Synthetic failure log')");
        await stageClick(0,true);
        await wait("document.querySelector('dialog[open]')");
        await evaluate("document.querySelector('[aria-label=\\"Report stage bug\\"]').click()");
        await evaluate("{const field=document.querySelector('[aria-label=\\"Bug description\\"]');field.value='Connection is broken';field.dispatchEvent(new Event('input',{bubbles:true}));}");
        await click('File bug in Inbox with context');
        await wait("window.__flowTest.operations.some(op=>op.action==='report'&&!!op.itemId)");
        await wait("!document.querySelector('[aria-label=\\"Close stage details\\"]').disabled");
        await escape();
        await evaluate("window.__flowTest.snapshot.items.find(item=>item.state==='quarantined').state='succeeded'");
        await wait("document.querySelector('.flow-stage-node').dataset.status==='running'");
        assert.equal(await evaluate("document.querySelector('.flow-stage-node [title=Errors]').textContent"),'0');
        await evaluate("window.__flowTest.snapshot.items.find(item=>item.state==='running').state='succeeded'");
        await wait("document.querySelector('.flow-stage-node').dataset.status==='idle'");
        assert.equal(await evaluate("document.querySelector('.flow-stage-node [title=Running]').textContent"),'0');
        await evaluate("document.querySelector('[aria-label=\\"Run once\\"]').click()");
        await wait("window.__flowTest.processRequests.length===2");
        assert.ok(await evaluate("window.__flowTest.processRequests.every(request=>request.stageId===window.__flowTest.snapshot.flows[0].definition.stages[0].id)"));
        assert.equal(await evaluate("window.__flowTest.operations.some(operation=>operation.action==='enqueue')"),false,
          'Run once must authorize an ingest batch rather than leave an inert queued poll');
        await evaluate("document.querySelector('.svelte-flow__node').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:200,clientY:100}))");
        await wait("document.querySelector('[role=menuitem]')");
        await evaluate("Array.from(document.querySelectorAll('[role=menuitem]')).find(b=>b.textContent.trim()==='Open task').click()");
        await wait("document.querySelector('[aria-label=\\"Runner name\\"]')?.value==='Gmail ingest' && !document.querySelector('[aria-label=\\"Runner name\\"]').disabled");
        assert.ok(await evaluate("document.body.innerText.includes('Container only')"));
        assert.ok(await evaluate("!!window.__flowTest.opened"));
        assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('.runner-tile .tile-value')).map(el=>el.textContent)"),['3','1234','7']);
        assert.ok(await evaluate(\`(() => {
          const toolbar=document.querySelector('[aria-label="Runner actions"]').getBoundingClientRect();
          const tiles=document.querySelector('[aria-label="Runner overview"]').getBoundingClientRect();
          const nav=document.querySelector('[aria-label="Runner sections"]').getBoundingClientRect();
          const buttons=Array.from(document.querySelectorAll('[aria-label="Runner actions"] button')).map(b=>b.getBoundingClientRect());
          return toolbar.bottom<=tiles.top && tiles.bottom<=nav.top &&
            buttons.every(b=>Math.abs(b.top-buttons[0].top)<=1 && Math.abs(b.height-buttons[0].height)<=1);
        })()\`),'Runner actions must align above Metro tiles and editor sections');
        const icons=await evaluate(\`Array.from(document.querySelectorAll('[aria-label="Runner actions"] button')).map(button=>{
          const icon=button.querySelector('.codicon'),glyph=getComputedStyle(icon,'::before'),bounds=button.getBoundingClientRect(),iconBounds=icon.getBoundingClientRect();
          return {label:button.getAttribute('aria-label'),title:button.title,text:button.textContent.trim(),classes:icon.className,
            glyph:glyph.content,font:glyph.fontFamily,width:bounds.width,height:bounds.height,
            fits:iconBounds.width>0&&iconBounds.height>0&&iconBounds.left>=bounds.left&&iconBounds.right<=bounds.right&&iconBounds.top>=bounds.top&&iconBounds.bottom<=bounds.bottom};
        })\`);
        assert.deepEqual(icons.map(icon=>icon.label),['Build','Build & Test','Publish']);
        for(const [index,icon] of icons.entries()) {
          assert.equal(icon.text,'','Actions must be icon-only without redundant text');
          assert.equal(icon.title,icon.label);
          assert.ok(icon.classes.includes(['codicon-tools','codicon-beaker','codicon-cloud-upload'][index]));
          assert.ok(icon.glyph&&!['none','normal','""'].includes(icon.glyph)&&icon.font.includes('codicon'),'Native glyph must actually render');
          assert.ok(icon.fits&&icon.width===30&&icon.height===30,'Glyph must fit its aligned native icon button');
        }
        assert.equal(await evaluate("document.querySelector('.runner-editor > details')"),null,'Bug reporting must not remain an inline section');
        assert.ok(await evaluate(\`(() => {
          const button=document.querySelector('.runner-editor [aria-label="Report bug"]'),bounds=button.getBoundingClientRect(),
            header=button.closest('header').getBoundingClientRect(),actions=document.querySelector('[aria-label="Runner actions"]').getBoundingClientRect(),
            glyph=getComputedStyle(button.querySelector('.codicon'),'::before');
          return button.textContent.trim()===''&&button.querySelector('.codicon-bug')&&
            glyph.content&&!['none','normal','""'].includes(glyph.content)&&glyph.fontFamily.includes('codicon')&&
            Math.abs(bounds.right-header.right)<=1&&Math.abs(bounds.top-actions.top)<=1;
        })()\`),'Report bug must be a rendered icon-only action at the top right');
        await evaluate("document.querySelector('[aria-label=\\"Report bug\\"]').focus()");
        await click('Report bug');
        await wait("document.querySelector('.runner-editor dialog[open]')");
        assert.ok(await evaluate("document.querySelector('.runner-editor dialog').matches(':modal') && !!document.querySelector('.runner-editor dialog .popup-frame')"),
          'Runner reports must use the standard native popup');
        assert.equal(await evaluate("document.activeElement.getAttribute('aria-label')"),'Runner bug description');
        assert.equal(await evaluate("Array.from(document.querySelectorAll('.runner-editor dialog button')).find(button=>button.textContent==='File bug in Inbox').disabled"),true);
        await evaluate("{const field=document.querySelector('[aria-label=\\"Runner bug description\\"]');field.value='Synthetic runner issue';field.dispatchEvent(new Event('input',{bubbles:true}));}");
        win.webContents.sendInputEvent({type:'keyDown',keyCode:'Escape'});
        win.webContents.sendInputEvent({type:'keyUp',keyCode:'Escape'});
        await wait("!document.querySelector('.runner-editor dialog')");
        assert.equal(await evaluate("document.activeElement.getAttribute('aria-label')"),'Report bug');
        assert.equal(await evaluate("window.__flowTest.operations.filter(op=>op.action==='runner-report').length"),0,'Dismissal must not file a report');
        await click('Report bug');
        await wait("document.querySelector('.runner-editor dialog[open]')");
        assert.equal(await evaluate("document.querySelector('[aria-label=\\"Runner bug description\\"]').value"),'Synthetic runner issue','Dismissal must retain the report draft');
        await evaluate("window.__flowTest.failRunnerReport=true");
        await click('File bug in Inbox');
        await wait("document.querySelector('.runner-editor dialog [role=alert]')?.textContent.includes('Synthetic bug report failure')");
        assert.equal(await evaluate("document.querySelector('[aria-label=\\"Runner bug description\\"]').value"),'Synthetic runner issue','Failure must retain editable report text');
        await evaluate("window.__flowTest.failRunnerReport=false");
        await click('File bug in Inbox');
        await wait("!document.querySelector('.runner-editor dialog') && document.querySelector('.runner-editor [role=status]')?.textContent.includes('Bug report created in Inbox')");
        assert.equal(await evaluate("document.activeElement.getAttribute('aria-label')"),'Report bug','Successful reporting must restore focus to the header action');
        assert.deepEqual(await evaluate("window.__flowTest.operations.filter(op=>op.action==='runner-report').at(-1)"),{
          action:'runner-report',id:await evaluate("window.__flowTest.snapshot.runners[0].id"),version:1,description:'Synthetic runner issue',
        });
        await click('Report bug');
        await wait("document.querySelector('.runner-editor dialog[open]')");
        assert.equal(await evaluate("document.querySelector('[aria-label=\\"Runner bug description\\"]').value"),'','Successful reporting must clear the draft');
        await click('Close bug report');
        await wait("!document.querySelector('.runner-editor dialog')");
        assert.ok(await evaluate(\`(() => {
          const code=document.querySelector('[data-editor="Runner code"]'),version=document.querySelector('.runner-version'),
            parameters=document.querySelector('[aria-label="Runner parameters"]'),description=document.querySelector('[aria-label="Runner description"]');
          return code.nextElementSibling===version&&version.nextElementSibling===parameters&&
            code.getBoundingClientRect().bottom<=version.getBoundingClientRect().top&&version.getBoundingClientRect().bottom<=parameters.getBoundingClientRect().top&&
            parameters.getBoundingClientRect().bottom<=description.getBoundingClientRect().top&&description.tagName==='TEXTAREA'&&
            !description.closest('details')&&description.getBoundingClientRect().height>=50&&
            parameters.contains(document.querySelector('[aria-label="Runner time limit (ms)"]'))&&parameters.contains(document.querySelector('.binding'));
        })()\`),'Version must sit directly between code and parameters, followed by a visible description text box');
        assert.equal(await evaluate("document.querySelector('.runner-editor').textContent.toLowerCase().includes('staged')"),false);
        await click('Build');
        await wait("window.__flowTest.snapshot.runners[0].versions[0].image && !document.querySelector('[aria-label=\\"Runner name\\"]').disabled");
        assert.equal(await evaluate("window.__flowTest.snapshot.runners[0].publishedVersion"),null);
        await click('Publish');
        await wait("window.__flowTest.snapshot.runners[0].publishedVersion===1 && !document.querySelector('[aria-label=\\"Runner name\\"]').disabled");
        assert.equal(await evaluate("window.__flowTest.tests"),0);
        assert.equal(await evaluate("window.__flowTest.builds"),1);
        assert.ok(await evaluate("window.__flowTest.snapshot.runners[0].versions[0].image.startsWith('sha256:')"));
        assert.ok(await evaluate("document.querySelector('.publication-status').textContent.includes('Test: Not run')"));
        await evaluate("{const field=document.querySelector('[aria-label=\\"Runner name\\"]');field.value='Updated runner';field.dispatchEvent(new Event('input',{bubbles:true}));}");
        await wait("window.__flowTest.operations.some(op=>op.action==='runner-save'&&op.definition.name==='Updated runner')");
        await evaluate("{const box=document.querySelector('.binding input[type=checkbox]');box.checked=true;box.dispatchEvent(new Event('change',{bubbles:true}));}");
        await wait("window.__flowTest.operations.some(op=>op.action==='runner-save'&&op.definition.connections?.[0]?.parameter==='gmail'&&op.definition.source.includes('gmail'))");
        await wait("!document.querySelector('[aria-label=\\"Runner name\\"]').disabled");
        await click('Build & Test');
        await wait("window.__flowTest.tests===1 && !document.querySelector('[aria-label=\\"Runner name\\"]').disabled");
        assert.ok(await evaluate("document.querySelector('.publication-status').textContent.includes('Test: Failed')"));
        await click('Publish');
        await wait("window.__flowTest.snapshot.runners[0].publishedVersion===3 && !document.querySelector('[aria-label=\\"Runner name\\"]').disabled");
        assert.equal(await evaluate("window.__flowTest.builds"),2,'Publishing a tested image must not rebuild');
        assert.equal(await evaluate("window.__flowTest.snapshot.runners[0].versions.at(-1).tested"),false,'Publishing must not mark a failed test as passed');
        await evaluate("{const field=document.querySelector('[aria-label=\\"Runner name\\"]');field.value='Unbuilt draft';field.dispatchEvent(new Event('input',{bubbles:true}));window.__flowTest.failBuild=true;}");
        await click('Publish');
        await wait("document.querySelector('[role=alert]')?.textContent.includes('Container syntax check failed')");
        assert.equal(await evaluate("window.__flowTest.snapshot.runners[0].publishedVersion"),3,'Build failure must not change production');
        assert.equal(await evaluate("window.__flowTest.tests"),1);
        await evaluate("{window.__flowTest.failBuild=false;const field=document.querySelector('[aria-label=\\"Runner name\\"]');field.value='Fixed draft';field.dispatchEvent(new Event('input',{bubbles:true}));}");
        await click('Publish');
        await wait("window.__flowTest.snapshot.runners[0].publishedVersion===5 && !document.querySelector('[aria-label=\\"Runner name\\"]').disabled");
        assert.equal(await evaluate("window.__flowTest.tests"),1,'Direct publishing must skip the sample test');
        await evaluate("{const selector=document.querySelector('[aria-label=\\"Runner version\\"]');selector.value='1';selector.dispatchEvent(new Event('change',{bubbles:true}));}");
        await evaluate("delete window.__flowTest.snapshot.runnerActivity");
        await wait("document.querySelector('.runner-tile .tile-value').textContent==='—'");
        assert.ok(await evaluate("document.querySelector('[aria-label=\\"Runner overview\\"]').textContent.includes('Execution data unavailable')"));
        assert.equal(await evaluate("document.querySelector('[aria-label=\\"Runner version\\"]').value"),'1','Activity refresh must preserve the selected historical version');
        assert.equal(await evaluate("document.querySelector('[aria-label=\\"Runner time limit (ms)\\"]').value"),'30000');
        assert.equal(await evaluate("document.querySelector('[aria-label=\\"Runner description\\"]').value"),'Fixture runner');
        assert.equal(await evaluate("document.querySelector('.binding input[type=checkbox]').checked"),false,'Historical connections must not inherit newer bindings');
        await evaluate(\`{
          const timeout=document.querySelector('[aria-label="Runner time limit (ms)"]');timeout.value='61000';timeout.dispatchEvent(new Event('input',{bubbles:true}));
          const description=document.querySelector('[aria-label="Runner description"]');description.value='Edited historical instructions';description.dispatchEvent(new Event('input',{bubbles:true}));
          const binding=document.querySelector('.binding input[type=checkbox]');binding.checked=true;binding.dispatchEvent(new Event('change',{bubbles:true}));
        }\`);
        await wait("window.__flowTest.snapshot.runners[0].versions.length===6 && !document.querySelector('[aria-label=\\"Runner name\\"]').disabled");
        assert.ok(await evaluate(\`(() => {
          const runner=window.__flowTest.snapshot.runners[0],original=runner.versions[0].definition,edited=runner.versions[5].definition;
          return runner.publishedVersion===5&&original.timeoutMs===30000&&original.description==='Fixture runner'&&!original.connections?.length&&
            !original.source.includes('gmail')&&edited.timeoutMs===61000&&edited.description==='Edited historical instructions'&&
            edited.connections[0].parameter==='gmail'&&edited.source.includes('gmail');
        })()\`),'Editing historical parameters/description must create a new draft and preserve published and historical definitions');
        await evaluate("{const selector=document.querySelector('[aria-label=\\"Runner version\\"]');selector.value='1';selector.dispatchEvent(new Event('change',{bubbles:true}));}");
        assert.equal(await evaluate("document.querySelector('[aria-label=\\"Runner time limit (ms)\\"]').value"),'30000');
        assert.equal(await evaluate("document.querySelector('[aria-label=\\"Runner description\\"]').value"),'Fixture runner');
        assert.equal(await evaluate("document.querySelector('.binding input[type=checkbox]').checked"),false);
        await evaluate(\`{
          const runner=window.__flowTest.snapshot.runners[0];
          window.__flowTest.openRunner(runner.id,runner.name,{definition:{...runner.versions[5].definition,
            timeoutMs:62000,description:'Restored unsaved instructions'},baseRevision:runner.revision});
        }\`);
        await wait("window.__flowTest.snapshot.runners[0].versions.length===7 && !document.querySelector('[aria-label=\\"Runner version\\"]').disabled");
        assert.ok(await evaluate(\`(() => {
          const runner=window.__flowTest.snapshot.runners[0];
          return runner.publishedVersion===5&&runner.versions[6].definition.timeoutMs===62000&&
            runner.versions[6].definition.description==='Restored unsaved instructions'&&runner.versions[5].definition.timeoutMs===61000;
        })()\`),'Restored drafts must autosave without forcing a container build or blocking historical selection');
        assert.equal(await evaluate("window.__flowTest.builds"),4);
        await evaluate("document.querySelector('[aria-label=\\"Add Connection\\"]').click()");
        await wait("document.querySelector('[aria-label=\\"Connection name\\"]')?.value==='Untitled connection'");
        await evaluate("{const input=document.querySelector('[aria-label=\\"Queue concurrency\\"]');input.value='3';input.dispatchEvent(new Event('input',{bubbles:true}));}");
        await evaluate("document.querySelector('[aria-label=\\"Save Connection\\"]').click()");
        await wait("window.__flowTest.savedConnection?.concurrency===3 && Array.from(document.querySelectorAll('.connection-editor button')).some(button=>button.textContent.trim()==='Import Google client JSON'&&!button.disabled)");
        await click('Import Google client JSON');
        await wait("window.__flowTest.importedClient===window.__flowTest.savedConnection.id && document.body.innerText.includes('Desktop OAuth client imported securely') && Array.from(document.querySelectorAll('.connection-editor button')).some(button=>button.textContent.trim()==='Connect Gmail'&&!button.disabled)");
        await click('Connect Gmail');
        await wait("window.__flowTest.connectedAccount?.clientId==='fixture.apps.googleusercontent.com'");
        await wait("document.body.innerText.includes('Account connected.')");
        await evaluate("document.querySelector('[aria-label=\\"Connection queue\\"]').click()");
        await wait("document.querySelector('.connection-editor tbody')?.textContent.includes('queued')");
        await click('Approve WM connection');
        await wait("document.querySelector('[aria-label=\\"Connection name\\"]')?.value==='Working Memory'");
        assert.ok(await evaluate("document.body.innerText.includes('Content Create, Read and Update only')"));
        assert.equal(await evaluate("document.querySelector('input[type=password]')"),null,'WM configuration must not expose OAuth secrets');
        await evaluate("{const input=document.querySelector('[aria-label=\\"Queue concurrency\\"]');input.value='2';input.dispatchEvent(new Event('input',{bubbles:true}));}");
        await evaluate("document.querySelector('[aria-label=\\"Save Connection\\"]').click()");
        await wait("window.__flowTest.savedWorkingMemory?.concurrency===2");
        await evaluate("window.__flowTest.openRunner(window.__flowTest.snapshot.runners[0].id,'Gmail ingest')");
        await wait("Array.from(document.querySelectorAll('.binding label')).some(label=>label.textContent==='Working Memory')");
        await evaluate("Array.from(document.querySelectorAll('.binding label')).find(label=>label.textContent==='Working Memory').querySelector('input').click()");
        await wait("window.__flowTest.snapshot.runners[0].versions.at(-1).definition.connections.some(binding=>binding.parameter==='workingMemoryFlows')");
        assert.equal(await evaluate("document.querySelector('[aria-label=\\"Working Memory parameter\\"]')"),null,
          'Working Memory must not expose an editable parameter name');
        assert.ok(await evaluate("Array.from(document.querySelectorAll('.binding')).find(row=>row.textContent.includes('Working Memory')).querySelector('code').textContent==='workingMemoryFlows'"));
        assert.ok(await evaluate("!!document.querySelector('[aria-label=\\"Gmail parameter\\"]')"),
          'OAuth connection parameter names must remain editable');
        assert.ok(await evaluate("window.__flowTest.snapshot.runners[0].versions.at(-1).definition.source.includes('workingMemoryFlows')"),
          'The fixed parameter must be passed into the runner function');
        await evaluate(\`{
          const version=window.__flowTest.snapshot.runners[0].versions.at(-1);
          version.definition.connections.find(binding=>binding.parameter==='workingMemoryFlows').parameter='legacyMemory';
          version.definition.source=version.definition.source.replace('workingMemoryFlows','legacyMemory');
          window.__flowTest.legacyVersion=version.version;
          window.__flowTest.openRunner(window.__flowTest.snapshot.runners[0].id,'Gmail ingest');
        }\`);
        await wait("Array.from(document.querySelectorAll('.binding code')).some(code=>code.textContent==='legacyMemory')");
        await evaluate("{const input=document.querySelector('[aria-label=\\"Runner description\\"]');input.value='Updated legacy WM binding';input.dispatchEvent(new Event('input',{bubbles:true}));}");
        await wait("window.__flowTest.snapshot.runners[0].versions.at(-1).definition.connections.some(binding=>binding.parameter==='workingMemoryFlows')");
        assert.ok(await evaluate(\`(() => {
          const runner=window.__flowTest.snapshot.runners[0],previous=runner.versions.find(version=>version.version===window.__flowTest.legacyVersion);
          return previous.definition.connections.some(binding=>binding.parameter==='legacyMemory')
            && runner.versions.at(-1).definition.source.includes('workingMemoryFlows: legacyMemory');
        })()\`),'Editing a legacy binding must use the fixed name without rewriting its saved history or local code variables');
        await evaluate(\`{
          const runner=window.__flowTest.snapshot.runners[0],version=runner.versions.at(-1);
          version.definition.connections.find(binding=>binding.parameter==='workingMemoryFlows').parameter='customMemory';
          version.definition.source='module.exports=async (parameters)=>({items:[await parameters.customMemory.read(parameters.item.id)]});';
          window.__flowTest.customVersion=version.version;
          window.__flowTest.openRunner(runner.id,'Gmail ingest');
        }\`);
        await wait("Array.from(document.querySelectorAll('.binding code')).some(code=>code.textContent==='customMemory')");
        await evaluate("{const input=document.querySelector('[aria-label=\\"Runner description\\"]');input.value='Custom signature edit';input.dispatchEvent(new Event('input',{bubbles:true}));}");
        await wait("document.querySelector('[role=alert]')?.textContent.includes('function signature')");
        assert.equal(await evaluate("window.__flowTest.snapshot.runners[0].versions.at(-1).version"),
          await evaluate("window.__flowTest.customVersion"),'Unsupported legacy signatures must fail visibly instead of saving broken bindings');
        await evaluate(\`{
          const state=window.__flowTest,runner=state.snapshot.runners[0];
          state.beforeAliasVersions=structuredClone(runner.versions);
          state.beforeAliasPublished=runner.publishedVersion;
          state.aliasSource='module.exports = async ({ item, gmail }) => ({ items: [gmail.accessToken, item] });';
          state.accounts.push({...state.accounts[0],id:crypto.randomUUID()});
          state.openRunner(runner.id,runner.name,{definition:{...runner.versions.at(-1).definition,
            source:state.aliasSource,connections:[{connectionId:state.accounts[0].id,parameter:'gmail'}]},baseRevision:runner.revision});
        }\`);
        await wait("document.querySelectorAll('[aria-label=\\"Gmail parameter\\"]').length===1 && Array.from(document.querySelectorAll('.binding label')).filter(label=>label.textContent==='Gmail').length===2 && !document.querySelector('[aria-label=\\"Runner name\\"]').disabled");
        await evaluate(\`{
          const parameter=document.querySelector('[aria-label="Gmail parameter"]');
          parameter.value='personalMail';parameter.dispatchEvent(new FocusEvent('blur'));
        }\`);
        await wait("window.__flowTest.snapshot.runners[0].versions.at(-1).definition.connections[0].parameter==='personalMail' && !document.querySelector('[aria-label=\\"Runner name\\"]').disabled");
        await evaluate("Array.from(document.querySelectorAll('.binding label')).filter(label=>label.textContent==='Gmail')[1].querySelector('input').click()");
        await wait("window.__flowTest.snapshot.runners[0].versions.at(-1).definition.connections.length===2 && !document.querySelector('[aria-label=\\"Runner name\\"]').disabled");
        const aliasDefinition=await evaluate("window.__flowTest.snapshot.runners[0].versions.at(-1).definition");
        assert.deepEqual(aliasDefinition.connections.map(binding=>binding.parameter),['personalMail','gmail']);
        assert.ok(aliasDefinition.source.includes('personalMail: gmail')&&aliasDefinition.source.includes('gmail: gmail2'),
          'Rename then select another Gmail must allocate a distinct local binding');
        const aliasRunner=new Function('module',aliasDefinition.source+'; return module.exports;')({exports:null});
        assert.deepEqual(await aliasRunner({item:'fixture item',personalMail:{accessToken:'original'},gmail:{accessToken:'added'}}),
          {items:['original','fixture item']},'The saved draft must compile and preserve the original body mapping');
        assert.equal(aliasDefinition.source.slice(aliasDefinition.source.indexOf(') =>')),
          await evaluate("window.__flowTest.aliasSource.slice(window.__flowTest.aliasSource.indexOf(') =>'))"));
        assert.ok(await evaluate(\`(() => {
          const state=window.__flowTest,runner=state.snapshot.runners[0];
          return runner.publishedVersion===state.beforeAliasPublished&&
            JSON.stringify(runner.versions.slice(0,state.beforeAliasVersions.length))===JSON.stringify(state.beforeAliasVersions);
        })()\`),'Connection parameter edits must not mutate existing versions or publish a draft');
        assert.equal(await evaluate("document.querySelector('.runner-editor [role=alert]')"),null);
        assert.deepEqual(rendererErrors,[],'Flow workflows must not log renderer errors');
        console.log('flows-browser: passed');win.destroy();app.exit(0);
      }).catch(e=>{console.error(e);app.exit(1)});
    `);
    const { stdout } = await promisify(execFile)(executable, [script], { timeout: 60000,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '' } });
    expect(stdout).toContain('flows-browser: passed');
    console.log(stdout.trim());
  } finally { await server.close(); await rm(directory, { recursive: true, force: true }); }
}

it.skipIf(process.platform === 'linux' && !process.env.DISPLAY)('edits a native flow, inspects stage failures, files a contextual bug and opens its versioned runner',
  () => runFlowBrowser(false), 65000);
it.skipIf(process.platform === 'linux' && !process.env.DISPLAY)('inspects duplicate IDs and listing titles in the named Duplicates queue without failure actions',
  () => runFlowBrowser(true), 65000);
it.skipIf(process.platform === 'linux' && !process.env.DISPLAY)('opens standard stage popups without losing drafts or queue selection and handles keyboard, drag, deletion and resizing',
  () => runFlowBrowser(false, true), 65000);
it.skipIf(process.platform === 'linux' && !process.env.DISPLAY)('connects a Gmail OAuth account with an empty flow and runner catalog without promising starter runners',
  () => runFlowBrowser(false, false, true), 65000);
