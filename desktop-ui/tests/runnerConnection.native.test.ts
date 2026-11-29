import { expect, it } from 'vitest';
import { build } from 'esbuild';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadKinds } from '../../control-plane/src/kinds/loader';
import { openStore } from '../../control-plane/src/store';
import { startServer } from '../../control-plane/src/server';
import { InstanceIdentity } from '../../control-plane/src/instanceIdentity';
import { projectRunner } from '../../control-plane/src/flowDocuments';
import { ContainerProviderAdapter } from '../src/main/containerProvider';
import { ExecFileCommandRunner } from '../src/main/dockerContainerService';
import { createGmailFlowFixture } from '../../control-plane/tests/flowConfigFixture';
import { FlowPlatformClient } from '../../shared/flowPlatformClient';
import { createServer as createViteServer } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

it.skipIf(process.platform === 'linux' && !process.env.DISPLAY)(
  'keeps actual Connection editor settings and CAS coherent across native reads and preserves credentials on conflict', async () => {
    await loadKinds();
    const directory = await mkdtemp(join(tmpdir(), 'wm-connection-settings-native-'));
    const store = openStore(':memory:');
    const owner = await new InstanceIdentity(store.db).initialize('synthetic connection settings owner password');
    const server = await startServer({ store, port: 0 });
    const executable: unknown = createRequire(import.meta.url)('electron');
    if (typeof executable !== 'string') throw new Error('Development Electron is unavailable.');
    const entry = join(directory, 'main.ts'), launcher = join(directory, 'main.cjs'), preload = join(directory, 'preload.cjs');
    const vite = await createViteServer({
      configFile: false, root: process.cwd(), plugins: [svelte(), {
        name: 'connection-settings-fixture',
        resolveId: id => id === '/connection-settings-fixture.js' ? '\0connection-settings-fixture' : undefined,
        load: id => id === '\0connection-settings-fixture' ? `
          import {mount,unmount} from 'svelte';
          import FlowConnections from '/src/renderer/FlowConnections.svelte';
          let component;
          window.showConnection=async id=>{
            if(component)await unmount(component);
            component=mount(FlowConnections,{target:document.body,props:{connectionId:id,onTitle:()=>{}}});
          };
        ` : undefined,
        configureServer(vite) { vite.middlewares.use((req, res, next) => {
          if (req.url !== '/connection-settings.html') { next(); return; }
          res.setHeader('content-type', 'text/html');
          res.end('<html><body><script type="module" src="/connection-settings-fixture.js"></script></body></html>');
        }); },
      }], server: { host: '127.0.0.1', port: 0 }, appType: 'custom',
    });
    try {
      await vite.listen();
      const address = vite.httpServer?.address();
      if (!address || typeof address === 'string') throw new Error('Connection fixture did not bind.');
      const rendererUrl = `http://127.0.0.1:${address.port}/connection-settings.html`;
      await build({ entryPoints: [fileURLToPath(new URL('../src/preload/index.ts', import.meta.url))],
        outfile: preload, bundle: true, platform: 'node', format: 'cjs', external: ['electron'] });
      await writeFile(entry, `
        import {app,BrowserWindow,ipcMain} from 'electron';
        import assert from 'node:assert/strict';
        import {join} from 'node:path';
        import {registerFlowPlatform} from ${JSON.stringify(fileURLToPath(new URL('../src/main/flowPlatform.ts', import.meta.url)))};
        import {FlowConnections} from ${JSON.stringify(fileURLToPath(new URL('../src/main/flowConnections.ts', import.meta.url)))};
        import {HostTaskCredentialVault} from ${JSON.stringify(fileURLToPath(new URL('../src/main/hostTaskBroker.ts', import.meta.url)))};
        import {NativeInstanceCredentialVault} from ${JSON.stringify(fileURLToPath(new URL('../src/main/instancePasswordVault.ts', import.meta.url)))};
        import {FlowPlatformClient} from ${JSON.stringify(fileURLToPath(new URL('../../shared/flowPlatformClient.ts', import.meta.url)))};
        app.setPath('userData',${JSON.stringify(join(directory, 'profile'))});
        app.whenReady().then(async()=>{
          const native={isEncryptionAvailable:()=>true,getSelectedStorageBackend:()=> 'gnome_libsecret',
            encryptString:value=>Buffer.from(value).map(byte=>byte^0xaa),
            decryptString:value=>value.map(byte=>byte^0xaa).toString('utf8')};
          const origin=process.env.WM_FIXTURE_URL,root=${JSON.stringify(join(directory, 'connections'))};
          const vault=new HostTaskCredentialVault(native,process.platform,${JSON.stringify(join(directory, 'vault'))});
          vault.setSession(origin,process.env.WM_FIXTURE_OWNER,Date.now()+300000);
          const rendererUrl=${JSON.stringify(rendererUrl)};
          const window=new BrowserWindow({show:false,webPreferences:{preload:${JSON.stringify(preload)},contextIsolation:true,nodeIntegration:false}});
          const connections=new FlowConnections(root,native,async()=>{throw new Error('No OAuth in fixture');});
          const api=new FlowPlatformClient(origin+'/mcp',process.env.WM_FIXTURE_OWNER);
          let pending=null,lastSettings=null,lastSave=null;
          const read=connections.readSettings.bind(connections);
          connections.readSettings=async(origin,id)=>{
            const settings=await read(origin,id);lastSettings=settings;
            if(pending&&pending.id===id) {
              const edit=pending;pending=null;
              const saved=await api.documents.update('Connection',id,settings.revision,edit.spec);
              if(edit.oauth)await api.documents.authState(id,saved.metadata.resourceVersion,true);
            }
            return settings;
          };
          const configure=connections.configure.bind(connections);
          connections.configure=async(origin,input)=>{lastSave=input;return configure(origin,input);};
          const saveWM=connections.saveWorkingMemory.bind(connections);
          connections.saveWorkingMemory=async(origin,input)=>{lastSave=input;return saveWM(origin,input);};
          const service=registerFlowPlatform({ipc:ipcMain,dialog:{},getWindow:()=>window,
            getEnvironment:()=>({mcpUrl:origin+'/mcp',displayName:'Disposable fixture'}),rendererUrl,vault,
            platform:process.platform,connections,provider:()=> 'docker'});
          const evaluate=code=>window.webContents.executeJavaScript(code);
          const wait=async code=>{const end=Date.now()+10000;while(Date.now()<end){
            if(await evaluate(code))return;await new Promise(resolve=>setTimeout(resolve,20));}
            throw new Error(code+' '+await evaluate('document.body.innerText'));};
          try {
            await window.loadURL(rendererUrl);await wait("typeof showConnection==='function'");
            await assert.rejects(evaluate("workingMemory.readConnectionSettings('not-a-uuid')"),/uuid/i);
            for(const oauth of [true,false]) {
              const id=oauth?(await api.documents.create('Connection',{name:'Old OAuth',concurrency:2,minIntervalMs:123,
                oauth:{clientId:'public-client',authorizationUrl:'https://accounts.google.com/o/oauth2/v2/auth',
                  tokenUrl:'https://oauth2.googleapis.com/token',scopes:'old.scope'}})).metadata.id
                :await api.provisionWorkingMemoryConnection();
              let before=await api.documents.read('Connection',id);
              if(oauth)before=await api.documents.authState(id,before.metadata.resourceVersion,true);
              else before=await api.documents.update('Connection',id,before.metadata.resourceVersion,
                {name:'Old WM',concurrency:2,minIntervalMs:123});
              const accountVault=new NativeInstanceCredentialVault(native,process.platform,join(root,id));
              const secret=JSON.stringify({accessToken:'synthetic-access',refreshToken:'synthetic-refresh',
                clientSecret:'synthetic-secret',expiresAt:Date.now()+3600000});
              if(oauth)await accountVault.save(origin,secret);
              pending={id,oauth,spec:{name:'Concurrent edit',concurrency:4,minIntervalMs:456,
                ...(oauth?{oauth:{...before.spec.oauth,scopes:'new.scope'}}:{})}};
              await evaluate("showConnection("+JSON.stringify(id)+")");
              await wait("document.querySelector('[aria-label=\\"Connection name\\"]')?.value==="+JSON.stringify(before.spec.name));
              assert.equal(await evaluate("document.querySelector('[aria-label=\\"Queue concurrency\\"]').value"),'2');
              assert.equal(await evaluate("document.querySelector('[aria-label=\\"Queue start interval\\"]').value"),'123');
              assert.equal(lastSettings.revision,before.metadata.resourceVersion);
              assert.equal(lastSettings.clientId,oauth?'public-client':before.spec.workingMemory.clientId);
              assert.equal(lastSettings.connected,true);
              if(oauth)assert.equal(await evaluate("Array.from(document.querySelectorAll('label')).find(l=>l.textContent==='Scopes').querySelector('input').value"),'old.scope');
              const concurrent=await api.documents.read('Connection',id);
              assert.ok(concurrent.metadata.resourceVersion>before.metadata.resourceVersion);
              await evaluate(\`(()=>{const input=document.querySelector('[aria-label="Connection name"]');
                input.value='Harmless rename';input.dispatchEvent(new Event('input',{bubbles:true}));})()\`);
              await wait("!document.querySelector('[aria-label=\\"Save Connection\\"]').disabled");
              await evaluate("document.querySelector('[aria-label=\\"Save Connection\\"]').click()");
              await wait("!!document.querySelector('[role=\\"alert\\"]')||Array.from(document.querySelectorAll('[role=\\"status\\"]')).some(p=>p.textContent==='Connection settings saved.')");
              assert.equal(lastSave.revision,before.metadata.resourceVersion);
              assert.match(await evaluate("document.querySelector('[role=\\"alert\\"]')?.textContent||''"),/Conflict/);
              if(oauth)assert.equal(lastSave.scopes,'old.scope');
              assert.deepEqual(await api.documents.read('Connection',id),concurrent);
              if(oauth) {
                assert.equal(await accountVault.read(origin),secret);
                assert.deepEqual(await connections.access(origin,id),{id,accessToken:'synthetic-access'});
              }
              await new Promise(resolve=>setTimeout(resolve,3200));
              assert.equal(await evaluate("document.querySelector('[aria-label=\\"Connection name\\"]').value"),'Harmless rename');
              assert.equal(await evaluate("document.querySelector('[aria-label=\\"Save Connection\\"]').disabled"),false);
              await evaluate("showConnection("+JSON.stringify(id)+")");
              await wait("document.querySelector('[aria-label=\\"Connection name\\"]')?.value==='Concurrent edit'");
              assert.equal(await evaluate("document.querySelector('[aria-label=\\"Queue concurrency\\"]').value"),'4');
              assert.equal(await evaluate("document.querySelector('[aria-label=\\"Queue start interval\\"]').value"),'456');
              assert.equal(lastSettings.revision,concurrent.metadata.resourceVersion);
              if(oauth)assert.equal(lastSettings.scopes,'new.scope');
              assert.doesNotMatch(JSON.stringify(lastSettings),/synthetic-access|synthetic-refresh|synthetic-secret/);
            }
            const other=new BrowserWindow({show:false,webPreferences:{preload:${JSON.stringify(preload)},contextIsolation:true,nodeIntegration:false}});
            try {await other.loadURL(rendererUrl);
              await assert.rejects(other.webContents.executeJavaScript("workingMemory.readConnectionSettings("+JSON.stringify(lastSettings.id)+")"),/trusted desktop main frame/i);
            }finally{other.destroy();}
            console.log('WM_NATIVE_CONNECTION_SETTINGS:passed');
          }finally{service.stop();window.destroy();await api.dispose();}
          app.exit(0);
        }).catch(error=>{console.error(error);app.exit(1);});
      `);
      await build({ entryPoints: [entry], outfile: launcher, bundle: true, platform: 'node', format: 'cjs', external: ['electron'] });
      const { stdout } = await promisify(execFile)(executable, [launcher], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '', WM_FIXTURE_URL: server.url, WM_FIXTURE_OWNER: owner.token },
        timeout: 45000, maxBuffer: 1024 * 1024,
      });
      expect(stdout).toContain('WM_NATIVE_CONNECTION_SETTINGS:passed');
    } finally { await vite.close(); await server.close(); store.close(); await rm(directory, { recursive: true, force: true }); }
  }, 60000);

it.skipIf(process.platform === 'linux' && !process.env.DISPLAY)(
  'keeps native startup and WM approval generic and deletes only confirmed idle flows through canonical MCP CAS', async () => {
    await loadKinds();
    const directory = await mkdtemp(join(tmpdir(), 'wm-flow-delete-native-'));
    const store = openStore(':memory:');
    const owner = await new InstanceIdentity(store.db).initialize('synthetic native flow delete owner password');
    const server = await startServer({ store, port: 0 });
    const executable: unknown = createRequire(import.meta.url)('electron');
    if (typeof executable !== 'string') throw new Error('Development Electron is unavailable.');
    const entry = join(directory, 'main.ts'), launcher = join(directory, 'main.cjs');
    const preload = join(directory, 'preload.cjs'), page = join(directory, 'index.html');
    try {
      await writeFile(preload, `const {contextBridge,ipcRenderer}=require('electron');
        contextBridge.exposeInMainWorld('fixture',{
          operation:operation=>ipcRenderer.invoke('flows:operation',operation),
          delete:(id,revision)=>ipcRenderer.invoke('flows:delete',id,revision),
          provision:()=>ipcRenderer.invoke('flows:provision-working-memory'),
          list:()=>ipcRenderer.invoke('flows:runner-connections')
        });`);
      await writeFile(page, '<!doctype html><title>Disposable Flow deletion fixture</title>');
      await writeFile(entry, `
        import {app,BrowserWindow,ipcMain} from 'electron';
        import assert from 'node:assert/strict';
        import {pathToFileURL} from 'node:url';
        import {registerFlowPlatform} from ${JSON.stringify(fileURLToPath(new URL('../src/main/flowPlatform.ts', import.meta.url)))};
        import {FlowConnections} from ${JSON.stringify(fileURLToPath(new URL('../src/main/flowConnections.ts', import.meta.url)))};
        import {HostTaskCredentialVault} from ${JSON.stringify(fileURLToPath(new URL('../src/main/hostTaskBroker.ts', import.meta.url)))};
        app.setPath('userData',${JSON.stringify(join(directory, 'profile'))});
        app.whenReady().then(async()=>{
          const native={isEncryptionAvailable:()=>false,encryptString:()=>{throw new Error('No fixture secrets');},
            decryptString:()=>{throw new Error('No fixture vault reads');}};
          const origin=process.env.WM_FIXTURE_URL;
          const vault=new HostTaskCredentialVault(native,process.platform,${JSON.stringify(join(directory, 'vault'))});
          vault.setSession(origin,process.env.WM_FIXTURE_OWNER,Date.now()+300000);
          const rendererUrl=pathToFileURL(${JSON.stringify(page)}).href;
          const window=new BrowserWindow({show:false,webPreferences:{preload:${JSON.stringify(preload)},contextIsolation:true,nodeIntegration:false}});
          const connections=new FlowConnections(${JSON.stringify(join(directory, 'connections'))},native,async()=>{throw new Error('No OAuth');});
          let response=0;const confirmations=[];
          const service=registerFlowPlatform({ipc:ipcMain,
            dialog:{showMessageBox:async(_window,options)=>{confirmations.push(options);return {response};}},
            getWindow:()=>window,getEnvironment:()=>({mcpUrl:origin+'/mcp',displayName:'Disposable fixture'}),
            rendererUrl,vault,platform:process.platform,connections,provider:()=> 'docker'});
          const evaluate=code=>window.webContents.executeJavaScript(code);
          try {
            await window.loadURL(rendererUrl);
            await new Promise(resolve=>setTimeout(resolve,2200));
            const fresh=await evaluate("fixture.operation({action:'snapshot'})");
            assert.deepEqual(fresh.flows,[]);assert.deepEqual(fresh.runners,[]);assert.deepEqual(fresh.connections,[]);
            assert.deepEqual(await evaluate("fixture.list()"),[]);
            await evaluate("fixture.provision()");
            const approved=await evaluate("fixture.operation({action:'snapshot'})");
            assert.deepEqual(approved.flows,[]);assert.deepEqual(approved.runners,[]);
            assert.equal(approved.topicTypes.some(type=>type.label==='Email'),false);
            assert.equal((await evaluate("fixture.list()")).length,1);
            const created=await evaluate("fixture.operation({action:'flow-create'})");
            const flow=created.flows[0], runner=created.runners[0];
            assert.equal(created.flows.length,1);assert.equal(created.runners.length,1);
            assert.equal(flow.definition.enabled,false);assert.equal(runner.publishedVersion,null);
            const remove=()=>evaluate("fixture.delete("+JSON.stringify(flow.id)+","+flow.revision+")");
            assert.equal(await remove(),false);
            assert.equal((await evaluate("fixture.operation({action:'snapshot'})")).flows.length,1);
            assert.deepEqual(confirmations[0].buttons,['Cancel','Delete']);
            assert.equal(confirmations[0].defaultId,0);assert.equal(confirmations[0].cancelId,0);
            response=1;
            const renamed=await evaluate("fixture.operation("+JSON.stringify({action:'flow-save',id:flow.id,revision:flow.revision,
              definition:{...flow.definition,name:'Renamed fixture'}})+")");
            await assert.rejects(remove(),/version|changed|conflict/i);
            const saved=renamed.flows[0];
            assert.equal(await evaluate("fixture.delete("+JSON.stringify(saved.id)+","+saved.revision+")"),true);
            const deleted=await evaluate("fixture.operation({action:'snapshot'})");
            assert.deepEqual(deleted.flows,[]);assert.deepEqual(deleted.runners,created.runners);
            assert.deepEqual(deleted.connections,created.connections);
            await new Promise(resolve=>setTimeout(resolve,2200));
            assert.deepEqual((await evaluate("fixture.operation({action:'snapshot'})")).flows,[]);
            const pending=await evaluate("fixture.operation({action:'flow-create'})");
            const blocked=pending.flows[0];
            await evaluate("fixture.operation("+JSON.stringify({action:'enqueue',id:blocked.id})+")");
            const before=await evaluate("fixture.operation({action:'snapshot'})");
            await assert.rejects(evaluate("fixture.delete("+JSON.stringify(blocked.id)+","+blocked.revision+")"),/pending flow items/i);
            assert.deepEqual(await evaluate("fixture.operation({action:'snapshot'})"),before);
            console.log('WM_NATIVE_FLOW_DELETE:passed');
          } finally {service.stop();window.destroy();}
          app.exit(0);
        }).catch(error=>{console.error(error);app.exit(1);});
      `);
      await build({ entryPoints: [entry], outfile: launcher, bundle: true, platform: 'node', format: 'cjs', external: ['electron'] });
      const { stdout } = await promisify(execFile)(executable, [launcher], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '', WM_FIXTURE_URL: server.url, WM_FIXTURE_OWNER: owner.token },
        timeout: 30000, maxBuffer: 1024 * 1024,
      });
      expect(stdout).toContain('WM_NATIVE_FLOW_DELETE:passed');
    } finally { await server.close(); store.close(); await rm(directory, { recursive: true, force: true }); }
  }, 40000);

it.skipIf(process.env.WM_TEST_RUNNER_CONTAINER !== '1')('uses real native IPC and a disposable container to create Email in Inbox through the named connection', async () => {
  await loadKinds();
  const directory = await mkdtemp(join(tmpdir(), 'wm-runner-native-'));
  const store = openStore(':memory:');
  const owner = await new InstanceIdentity(store.db).initialize('synthetic native WM runner owner password');
  const server = await startServer({ store, port: 0 });
  createGmailFlowFixture(store);
  const setup = new FlowPlatformClient(`${server.url}/mcp`, owner.token);
  try {
    const gmail = await setup.documents.create('Connection', { name: 'Gmail', oauth: {
      clientId: '', authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token', scopes: 'https://www.googleapis.com/auth/gmail.readonly',
    } });
    await setup.request({ action: 'gmail-bootstrap', connectionId: gmail.metadata.id });
  } finally { await setup.dispose(); }
  const executable: unknown = createRequire(import.meta.url)('electron');
  if (typeof executable !== 'string') throw new Error('Development Electron is unavailable.');
  const entry = join(directory, 'main.ts'), launcher = join(directory, 'main.cjs'), preload = join(directory, 'preload.cjs');
  const page = join(directory, 'index.html');
  let tag: string | undefined;
  try {
    await writeFile(preload, `const {contextBridge,ipcRenderer}=require('electron');
      contextBridge.exposeInMainWorld('fixture',{
        provision:()=>ipcRenderer.invoke('flows:provision-working-memory'),
        snapshot:()=>ipcRenderer.invoke('flows:operation',{action:'snapshot'}),
        save:(id,revision,definition)=>ipcRenderer.invoke('flows:operation',{action:'runner-save',id,revision,definition}),
        stage:(id,version)=>ipcRenderer.invoke('flows:stage',id,version),
        test:(id,version,input)=>ipcRenderer.invoke('flows:test',id,version,input),
        list:()=>ipcRenderer.invoke('flows:runner-connections')
      });`);
    await writeFile(page, '<!doctype html><title>Disposable runner fixture</title><p>Isolated Working Memory connection test</p>');
    await writeFile(entry, `
      import {app,BrowserWindow,ipcMain,dialog} from 'electron';
      import assert from 'node:assert/strict';
      import {pathToFileURL} from 'node:url';
      import {registerFlowPlatform} from ${JSON.stringify(fileURLToPath(new URL('../src/main/flowPlatform.ts', import.meta.url)))};
      import {FlowConnections} from ${JSON.stringify(fileURLToPath(new URL('../src/main/flowConnections.ts', import.meta.url)))};
      import {HostTaskCredentialVault} from ${JSON.stringify(fileURLToPath(new URL('../src/main/hostTaskBroker.ts', import.meta.url)))};
      app.setPath('userData',${JSON.stringify(join(directory, 'profile'))});
      app.whenReady().then(async()=>{
        const native={isEncryptionAvailable:()=>false,encryptString:()=>{throw new Error('No fixture secrets may be saved');},
          decryptString:()=>{throw new Error('No fixture vault reads');}};
        const origin=process.env.WM_FIXTURE_URL, vault=new HostTaskCredentialVault(native,process.platform,${JSON.stringify(join(directory, 'vault'))});
        vault.setSession(origin,process.env.WM_FIXTURE_OWNER,Date.now()+300000);
        const rendererUrl=pathToFileURL(${JSON.stringify(page)}).href;
        const window=new BrowserWindow({show:false,webPreferences:{preload:${JSON.stringify(preload)},contextIsolation:true,nodeIntegration:false}});
        const connections=new FlowConnections(${JSON.stringify(join(directory, 'connections'))},native,async()=>{throw new Error('No OAuth browser sign-in in fixture');});
        const service=registerFlowPlatform({ipc:ipcMain,dialog,getWindow:()=>window,
          getEnvironment:()=>({mcpUrl:origin+'/mcp',displayName:'Disposable fixture'}),rendererUrl,vault,
          platform:process.platform,connections,provider:()=> 'docker'});
        try {
          await window.loadURL(rendererUrl);
          const result=await window.webContents.executeJavaScript(\`(async()=>{
            const connection=await fixture.provision();
            const snapshot=await fixture.snapshot();
            const runner=snapshot.runners.find(r=>r.name==='Document creation');
            const topicTypeId=snapshot.topicTypes.find(type=>type.label==='Email').id;
            let version=runner.versions.at(-1);
            if(version.image || runner.publishedVersion!==null)throw new Error('Provisioning published/built a runner');
            const definition={...version.definition,source:version.definition.source.replace(
              'topicType: workingMemoryFlows.topicTypeId','topicType: '+JSON.stringify(topicTypeId))+
              "\\\\nconst createEmail=module.exports; module.exports=async parameters=>{"+
              "const wm=parameters.workingMemoryFlows;"+
              "if(Object.keys(wm).sort().join(',')!=='create,id,inboxId,read,topicTypeId,update')throw new Error('Unexpected connection API');"+
              "if(wm.topicTypeId!==undefined)throw new Error('Stage-less tests must not receive a default TopicType');"+
              "const result=await createEmail(parameters),topic=await wm.read(result.items[0].topicId);"+
              "const updated=await wm.update({id:topic.metadata.id,expectedResourceVersion:topic.metadata.resourceVersion,spec:{body:topic.spec.body}});"+
              "if(updated.metadata.id!==topic.metadata.id)throw new Error('Update changed document identity');"+
              "let denied=false;try{await wm.create({kind:'Connection',sourceId:parameters.item.sourceId,spec:{name:'Forbidden'}});}"+
              "catch(error){if(!error.message.includes('Content'))throw error;denied=true;}"+
              "if(!denied)throw new Error('Settings creation was permitted');return result;};"};
            const saved=await fixture.save(runner.id,runner.revision,definition);
            version=saved.runners.find(r=>r.id===runner.id).versions.at(-1);
            const accounts=await fixture.list();
            if(!accounts.some(c=>c.type==='working-memory'&&c.id===connection.id)||!accounts.some(c=>c.name==='Gmail'))
              throw new Error('Named WM or existing Gmail connection is missing');
            await fixture.stage(runner.id,version.version);
            const output=await fixture.test(runner.id,version.version,{item:{sourceId:'native:one',
              title:'Native connection proof',body:'From: fixture@example.invalid\\\\n\\\\nNative container body'},settings:{}});
            if(output.error)throw new Error(output.error+' '+output.logs);
            if(!output.result.items[0].topicId)throw new Error('Container did not forward topicId');
            return {runnerId:runner.id,version:version.version,topicId:output.result.items[0].topicId};
          })()\`);
          assert.ok(result.topicId);
          console.log('WM_NATIVE_PROOF:'+JSON.stringify(result));
        } finally {service.stop();window.destroy();}
        app.exit(0);
      }).catch(error=>{console.error(error.message);app.exit(1);});
    `);
    await build({ entryPoints: [entry], outfile: launcher, bundle: true, platform: 'node', format: 'cjs', external: ['electron'] });
    const result = await promisify(execFile)(executable, [launcher], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '', WM_FIXTURE_URL: server.url, WM_FIXTURE_OWNER: owner.token },
      timeout: 180000, maxBuffer: 1024 * 1024,
    });
    expect(result.stdout).not.toMatch(/wmrc_|Bearer|WM_FIXTURE_OWNER/);
    const proof = JSON.parse(result.stdout.split('WM_NATIVE_PROOF:')[1].trim());
    tag = `wm-runner-${proof.runnerId}:v${proof.version}`;
    const topic = store.getDocument({ kind: 'Topic', id: proof.topicId })!;
    expect(topic.spec).toMatchObject({ title: 'Native connection proof', body: 'From: fixture@example.invalid\n\nNative container body' });
    const type = store.getDocument({ kind: 'TopicType', id: String(topic.spec.topicType) })!;
    expect(type.spec.label).toBe('Email');
    expect((topic.spec.workstreams as string[]).map(id => store.getDocument({ kind: 'Workstream', id })!.spec.title)).toEqual(['Inbox']);
    const runner = projectRunner(store.getDocument({ kind: 'Runner', id: proof.runnerId })!);
    expect(runner.publishedVersion).toBeNull();
    expect(runner.versions.at(-1)!.tested).toBe(true);
    expect(store.db.prepare("SELECT COUNT(*) AS count FROM flow_platform WHERE kind='Item'").get()!.count).toBe(0);
  } finally {
    if (!tag) {
      const runner = store.listDocuments({ kind: 'Runner' }).find(document => document.spec.definition
        && (document.spec.definition as { name: string }).name === 'Document creation');
      if (runner && projectRunner(runner).versions.at(-1)!.image) tag = `wm-runner-${runner.metadata.id}:v${projectRunner(runner).versions.at(-1)!.version}`;
    }
    if (tag) {
      const provider = new ContainerProviderAdapter({ runner: new ExecFileCommandRunner(),
        host: { platform: process.platform, env: process.env, homedir: homedir() } });
      await provider.run(await provider.resolve(), ['image', 'rm', tag], { timeoutMs: 15000 });
    }
    await server.close(); store.close(); await rm(directory, { recursive: true, force: true });
  }
}, 200000);
