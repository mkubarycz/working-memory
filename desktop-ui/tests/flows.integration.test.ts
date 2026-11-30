import { expect, it } from 'vitest';
import { ContainerProviderAdapter } from '../src/main/containerProvider';
import { ExecFileCommandRunner } from '../src/main/dockerContainerService';
import { ContainerRunner } from '../src/main/containerRunner';
import { FlowPlatform } from '../../control-plane/src/flows';
import { loadKinds } from '../../control-plane/src/kinds/loader';
import { openStore } from '../../control-plane/src/store';
import { gmailSource, gmailReadSource, gmailIndexedSource, passThroughSource } from '../../control-plane/src/flowTemplates';
import type { FlowLease, FlowSnapshot, RunnerVersion } from '../../shared/flows';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createGmailFlowFixture } from '../../control-plane/tests/flowConfigFixture';

it.skipIf(process.env.WM_TEST_RUNNER_CONTAINER !== '1')('executes a versioned pass-through container pipeline without implicit Topics and quarantines real runner failures', async () => {
  await loadKinds();
  const store = openStore(':memory:');
  const service = new ContainerRunner(new ContainerProviderAdapter({
    runner: new ExecFileCommandRunner(), host: { platform: process.platform, env: process.env, homedir: homedir() },
  }));
  const platform = new FlowPlatform(store);
  createGmailFlowFixture(store);
  const snapshot = () => platform.operate({ action: 'snapshot' }) as FlowSnapshot;
  try {
    const initial = snapshot();
    for (const runner of initial.runners) {
      let version = runner.versions[0];
      if (runner.id === initial.runners[0].id || runner.name === 'Read email') {
        platform.operate({ action: 'runner-save', id: runner.id, revision: runner.revision, definition: {
          ...version.definition, ingestMode: 'direct', source: runner.name === 'Read email' ? passThroughSource
            : `module.exports = async () => {
              const email={sourceId:'synthetic-mail',title:'Container proof',
                body:'From: fixture@example.invalid\\nSubject: Container proof\\n\\nSynthetic message body'};
              return {items:[email,email]};
            };`,
        } });
        version = snapshot().runners.find(item => item.id === runner.id)!.versions.at(-1)!;
      }
      const staged = await service.stage(runner.id, version);
      platform.operate({ action: 'runner-image', id: runner.id, version: version.version, hash: version.hash, image: staged.image, logs: staged.logs });
      const tested = await service.execute({ ...version, image: staged.image }, { item: {}, settings: {} });
      expect(tested.error).toBeUndefined();
      platform.operate({ action: 'runner-tested', id: runner.id, version: version.version, image: staged.image, passed: true, logs: tested.logs });
      platform.operate({ action: 'runner-publish', id: runner.id, version: version.version,
        revision: snapshot().runners.find(item => item.id === runner.id)!.revision });
    }
    platform.operate({ action: 'enqueue', id: initial.flows[0].id });
    for (let index = 0; index < initial.flows[0].definition.stages.length; index++) {
      const lease = platform.operate({ action: 'process-claim', flowId: initial.flows[0].id,
        stageId: initial.flows[0].definition.stages[index].id }) as FlowLease;
      expect(lease).toBeTruthy();
      const result = await service.execute(lease.runner, { item: lease.item.payload, settings: lease.stage.settings });
      expect(result.error).toBeUndefined();
      platform.operate({ action: 'complete', id: lease.item.id, token: lease.token, ...result });
      expect((platform.operate({ action: 'snapshot', flowId: lease.item.flowId, stageId: lease.stage.id }) as FlowSnapshot).items).toHaveLength(0);
    }
    const emailType = snapshot().topicTypes.find(type => type.label === 'Email')!;
    const emails = store.listDocuments({ kind: 'Topic' }).filter(topic => topic.spec.topicType === emailType.id);
    expect(emails).toHaveLength(0);
    expect(snapshot().items.find(item => item.stageId === initial.flows[0].definition.stages.at(-1)!.id)?.payload.body)
      .toContain('Synthetic message body');
    expect(snapshot().items.every(item => item.state === 'succeeded')).toBe(true);
    const dedup = initial.flows[0].definition.stages.find(stage => stage.name === 'Deduplication')!;
    const duplicates = () => platform.snapshot({ flowId: initial.flows[0].id, stageId: dedup.id, deadLetterQueue: 'Duplicates' }).items;
    expect(duplicates()).toHaveLength(1);
    platform.operate({ action: 'enqueue', id: initial.flows[0].id });
    const repeated = platform.operate({ action: 'process-claim', flowId: initial.flows[0].id,
      stageId: initial.flows[0].definition.stages[0].id }) as FlowLease;
    const repeatedResult = await service.execute(repeated.runner, { item: repeated.item.payload, settings: repeated.stage.settings });
    expect(repeatedResult.error).toBeUndefined();
    platform.operate({ action: 'complete', id: repeated.item.id, token: repeated.token, ...repeatedResult });
    expect(duplicates()).toHaveLength(2);
    expect(duplicates().every(item => item.error === null && item.bugId === null)).toBe(true);
    expect(snapshot().items.filter(item => item.state === 'queued')).toHaveLength(0);
    expect(store.listDocuments({ kind: 'Topic' })).toHaveLength(0);

    const failing: RunnerVersion = { version: 1, image: null, hash: 'fixture',
      definition: { name: 'Failure fixture', description: '', timeoutMs: 3000,
        source: "module.exports = async () => { console.error('Failure context'); throw new Error('Deliberate fixture failure'); };" } };
    const staged = await service.stage(randomUUID(), failing);
    const failed = await service.execute({ ...failing, image: staged.image }, { item: {} });
    expect(failed.error).toBeTruthy();
    expect(failed.logs).toContain('Failure context');
  } finally { store.close(); }
}, 180000);

it.skipIf(process.env.WM_TEST_RUNNER_CONTAINER !== '1')('fans Gmail IDs out and reads message bodies in a separate container execution', async () => {
  const functionModule = (source: string) => `const actual = { exports: {} }; new Function('module', ${JSON.stringify(source)})(actual);
module.exports = async parameters => {
  global.fetch = async (url, options) => {
    if(options.method && options.method !== 'GET') throw new Error('Mailbox mutations are forbidden.');
    if (options.headers.Authorization !== 'Bearer synthetic-token') throw new Error('Missing token injection');
    const parsed = new URL(url), path = parsed.pathname;
    const reading = ${source === gmailReadSource};
    if (!reading && path.endsWith('/messages/one') && (parsed.searchParams.get('format') !== 'metadata'
      || parsed.searchParams.get('metadataHeaders') !== 'Subject')) throw new Error('Listing must only request Subject metadata.');
    if (!reading && path.includes('/attachments/')) throw new Error('Listing must not fetch a body.');
    let data;
    if (path.endsWith('/profile')) data = {emailAddress:'fixture@example.invalid'};
    else if (path.endsWith('/attachments/body')) data = {data:Buffer.from('Full body from attachment').toString('base64url')};
    else if (path.endsWith('/messages/one')) data = {id:'one',labelIds:['INBOX'],payload:{
      headers:[{name:'Subject',value:'Synthetic subject'},{name:'From',value:'sender@example.invalid'}],
      mimeType:'text/plain',body:{attachmentId:'body'}}};
    else { if (!String(url).includes('pageToken=previous-page')) throw new Error('Pagination missing');
      data = {messages:[{id:'one'}],nextPageToken:'next-page'}; }
    return {ok:true,json:async()=>data};
  };
  return actual.exports(parameters);
};`;
  const service = new ContainerRunner(new ContainerProviderAdapter({
    runner: new ExecFileCommandRunner(), host: { platform: process.platform, env: process.env, homedir: homedir() },
  }));
  const version: RunnerVersion = { version: 1, image: null, hash: 'fixture', definition: {
    name: 'Gmail protocol fixture', description: '', timeoutMs: 30000, source: functionModule(gmailSource),
  } };
  const staged = await service.stage(randomUUID(), version);
  const output = await service.execute({ ...version, image: staged.image }, {
    item: { pageToken: 'previous-page' }, settings: { query: 'in:inbox newer_than:7d', batchSize: 10 },
    gmail: { id: 'fixture-account', accessToken: 'synthetic-token' },
  });
  expect(output.error).toBeUndefined();
  expect(output.result!.items[0]).not.toHaveProperty('body');
  expect(output.result).toMatchObject({ nextCursor: 'next-page', items: [{
    sourceId: 'fixture-account:one', messageId: 'one',
    title: 'Synthetic subject',
  }] });
  const readVersion = { ...version, definition: { ...version.definition, source: functionModule(gmailReadSource) } };
  const readImage = await service.stage(randomUUID(), readVersion);
  const detail = await service.execute({ ...readVersion, image: readImage.image }, {
    item: output.result!.items[0], settings: {}, gmail: { id: 'fixture-account', accessToken: 'synthetic-token' },
  });
  expect(detail.error).toBeUndefined();
  expect(detail.result).toMatchObject({ items: [{
    sourceId: 'fixture-account:one', title: 'Synthetic subject',
    body: 'Subject: Synthetic subject\nFrom: sender@example.invalid\n\nFull body from attachment',
  }] });
}, 90000);

it.skipIf(process.env.WM_TEST_RUNNER_CONTAINER !== '1')('runs one real synthetic ingest batch and exactly five individually requested read items while paused', async () => {
  await loadKinds();
  const store = openStore(':memory:'), platform = new FlowPlatform(store);
  createGmailFlowFixture(store);
  const service = new ContainerRunner(new ContainerProviderAdapter({
    runner: new ExecFileCommandRunner(), host: { platform: process.platform, env: process.env, homedir: homedir() },
  }));
  try {
    const initial = platform.snapshot(), flow = initial.flows[0], runner = initial.runners[0];
    platform.operate({ action: 'runner-save', id: runner.id, revision: runner.revision, definition: {
      ...runner.versions[0].definition, ingestMode: 'direct', connections: [],
      source: `module.exports = async ({item,settings}) => ({items: settings.ingest
        ? Array.from({length:settings.batchSize},(_,index)=>({sourceId:'synthetic-'+index,title:'Synthetic '+index}))
        : [item]});`,
    } });
    const version = platform.snapshot().runners[0].versions.at(-1)!;
    const staged = await service.stage(runner.id, version);
    platform.operate({ action: 'runner-image', id: runner.id, version: version.version, hash: version.hash, image: staged.image });
    platform.operate({ action: 'runner-publish', id: runner.id, version: version.version,
      revision: platform.snapshot().runners[0].revision });
    flow.definition.stages = flow.definition.stages.slice(0, 2);
    const [ingest, read] = flow.definition.stages;
    ingest.settings = { ingest: true, batchSize: 10 };
    read.runnerId = runner.id; read.next = null;
    platform.operate({ action: 'flow-save', id: flow.id, revision: flow.revision, definition: flow.definition });
    const run = async (stageId: string) => {
      const lease = platform.operate({ action: 'process-claim', flowId: flow.id, stageId }) as FlowLease;
      const output = await service.execute(lease.runner, { item: lease.item.payload, settings: lease.stage.settings });
      expect(output.error).toBeUndefined();
      platform.operate({ action: 'complete', id: lease.item.id, token: lease.token, ...output });
      expect(platform.operate({ action: 'claim' })).toBeNull();
      return lease.item.id;
    };
    await run(ingest.id);
    const queued = () => platform.snapshot().items.filter(item => item.stageId === read.id && item.state === 'queued');
    expect(queued()).toHaveLength(10);
    const ids = new Set<string>();
    for (let count = 1; count <= 5; count++) {
      ids.add(await run(read.id));
      expect(queued()).toHaveLength(10 - count);
    }
    expect(ids.size).toBe(5);
  } finally { store.close(); }
}, 120000);

it.skipIf(process.env.WM_TEST_RUNNER_CONTAINER !== '1')('indexes real runner metadata pages before handing off oldest titled messages without mailbox writes', async () => {
  await loadKinds();
  const store = openStore(':memory:');
  const platform = new FlowPlatform(store);
  createGmailFlowFixture(store);
  const service = new ContainerRunner(new ContainerProviderAdapter({
    runner: new ExecFileCommandRunner(), host: { platform: process.platform, env: process.env, homedir: homedir() },
  }));
  try {
    const initial = platform.snapshot(), runner = initial.runners[0], flow = initial.flows[0];
    flow.definition.stages[0].settings.batchSize = 2;
    platform.operate({ action: 'flow-save', id: flow.id, revision: flow.revision, definition: flow.definition });
    const source = `const actual={exports:{}};new Function('module',${JSON.stringify(gmailIndexedSource)})(actual);
module.exports=async parameters=>{
  global.fetch=async (url,options)=>{
    if(options.method && options.method!=='GET') throw new Error('Mailbox writes are forbidden in this fixture.');
    if(options.headers.Authorization!=='Bearer synthetic-token') throw new Error('Missing token');
    const parsed=new URL(url),scan=parameters.item.indexScan;let data;
    if(parsed.pathname.endsWith('/messages')){
      if(!parsed.searchParams.get('q').includes('in:inbox') || !parsed.searchParams.get('q').includes('after:')) throw new Error('Missing captured query window');
      data=parsed.searchParams.has('pageToken')?{messages:[{id:'oldest'}]}:{messages:[{id:'newer'},{id:'older'},{id:'deleted'}],nextPageToken:'next'};
    }else{
      if(parsed.searchParams.get('format')!=='metadata'||parsed.searchParams.get('metadataHeaders')!=='Subject') throw new Error('Missing metadata request');
      const id=parsed.pathname.split('/').at(-1);
      if(id==='deleted') return {ok:false,status:404};
      const offset=id==='oldest'?100:id==='older'?200:300;
      data={id,internalDate:String(scan.windowStart+offset),payload:{headers:[{name:'Subject',value:'Title '+id}]}};
    }
    return {ok:true,status:200,json:async()=>data};
  };
  return actual.exports(parameters);
};`;
    platform.operate({ action: 'runner-save', id: runner.id, revision: runner.revision,
      definition: { ...runner.versions[0].definition, source } });
    let updated = platform.snapshot().runners[0], version = updated.versions.at(-1)!;
    const staged = await service.stage(runner.id, version);
    platform.operate({ action: 'runner-image', id: runner.id, version: version.version, hash: version.hash, image: staged.image });
    platform.operate({ action: 'runner-tested', id: runner.id, version: version.version, image: staged.image, passed: true });
    updated = platform.snapshot().runners[0];
    platform.operate({ action: 'runner-publish', id: runner.id, version: version.version, revision: updated.revision });
    platform.operate({ action: 'enqueue', id: flow.id });
    for (let page = 0; page < 2; page++) {
      const lease = platform.operate(page === 0 ? { action: 'process-claim', flowId: flow.id,
        stageId: flow.definition.stages[0].id } : { action: 'claim' }) as FlowLease;
      const result = await service.execute(lease.runner, { item: lease.item.payload, settings: lease.stage.settings,
        gmail: { id: 'fixture', accessToken: 'synthetic-token' } });
      expect(result.error).toBeUndefined();
      expect(result.result?.indexPage?.entries.every(entry => typeof entry.payload.title === 'string')).toBe(true);
      platform.operate({ action: 'complete', id: lease.item.id, token: lease.token, ...result });
      if (page === 0) expect(platform.snapshot().items.filter(item => item.stageId === flow.definition.stages[1].id)).toHaveLength(0);
    }
    const queued = platform.snapshot().items.filter(item => item.stageId === flow.definition.stages[1].id);
    expect(queued.map(item => item.payload.title).sort()).toEqual(['Title older', 'Title oldest']);
  } finally { store.close(); }
}, 120000);
