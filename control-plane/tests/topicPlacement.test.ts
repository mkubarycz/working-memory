import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadKinds } from '../src/kinds/loader';
import { openStore, type Store } from '../src/store';
import { EMBEDDING_MODEL } from '../src/embeddingContract';
import { nextEmbeddingWork, submitEmbeddings } from '../src/topicEmbeddings';
import { ControlPlaneClient, startServer } from '../../tests/authenticatedFixture';
import { InstanceFeatureStore } from '../src/instanceFeatures';
import { instanceToolPermissions } from '../src/instanceAuthorization';
import { topicPlacementApplySchema, topicPlacementSchema } from '../src/topicPlacementContract';
import { placementMeaning } from '../src/agentMessageCardContract';
import { refreshPlacementCard } from '../src/placementCards';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let store: Store;
beforeAll(async () => { await loadKinds(); });
afterEach(() => store?.close());
function indexAll(direction: (id: string) => number | number[] = () => 0) {
  for (;;) {
    const work = nextEmbeddingWork(store.db).work;
    if (!work) return;
    const value = direction(work.id);
    submitEmbeddings(store.db, { id: work.id, sourceVersion: work.sourceVersion,
      contentHash: work.contentHash, model: EMBEDDING_MODEL,
      vectors: work.passages.map(() => typeof value === 'number'
        ? Array.from({ length: 384 }, (_, i) => Number(i === value)) : value) });
  }
}
function indexSimilarities(scores: Map<string, number>) {
  indexAll(id => {
    const cosine = scores.get(id) ?? 0.1;
    return Array.from({ length: 384 }, (_, i) => i === 0 ? cosine : i === 1 ? Math.sqrt(1 - cosine * cosine) : 0);
  });
}
async function setup() {
  store = openStore(':memory:');
  store.createDocument({ kind: 'TopicType', spec: { label: 'Topic', icon: 'notebook' } });
  new InstanceFeatureStore(store.db).write({ search: true });
  const server = await startServer({ port: 0, store });
  const client = new ControlPlaneClient({ resolveUrl: () => `${server.url}/mcp` });
  return { server, client };
}
const applyInput = (id: string, version: number, parent: { id: string; resourceVersion: number } | null,
  workstream: { id: string; resourceVersion: number }) =>
  topicPlacementApplySchema.parse({ id, expectedResourceVersion: version,
    parent: parent ? { id: parent.id, resourceVersion: parent.resourceVersion } : null,
    workstream: { id: workstream.id, resourceVersion: workstream.resourceVersion } });

function authorExamples(parent: string, workstream: string, title = 'Nimbus'): Array<[string, number]> {
  return ['alpha', 'beta'].map(label => {
    const example = store.createDocument({ kind: 'Topic', spec: {
      title: `${title} observation ${label}`, parents: [parent], workstreams: [workstream], status: 'closed',
    } });
    return [example.metadata.id, 0.8];
  });
}

describe('topic placement production MCP/client entry points', () => {
  it('previews without writes, explicitly republishes dismissed advice, and accepts only the captured pair while retiring the active card', async () => {
    const { server, client } = await setup();
    try {
      const ws = store.createDocument({ kind: 'Workstream', spec: { title: 'Cursor selection recovery' } });
      const source = store.createDocument({ kind: 'Topic', spec: {
        title: 'Cursor selection disappears', body: 'Saved cursor selection disappears after restarting the editor.',
        topicType: store.listDocuments({ kind: 'TopicType' })[0].metadata.id,
      } });
      store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
      indexSimilarities(new Map([[source.metadata.id, 1], [ws.metadata.id, .8]]));
      const before = store.getResourceVersion();
      const preview = await client.topicSuggestPlacement(source.metadata.id);
      expect(preview.suggestions[0].workstream.id).toBe(ws.metadata.id);
      expect(store.getResourceVersion()).toBe(before);
      expect(store.listDocuments({ kind: 'AgentMessage' })).toEqual([]);
      const first = await client.topicRefreshPlacementCard(source.metadata.id, source.metadata.resourceVersion, { decision: 'publish', preview });
      expect(first).toMatchObject({ decision: 'publish', message: { status: 'open' } });
      expect(store.getDocument({ id: source.metadata.id })).toEqual(source);
      await client.agentMessageUpdate({ id: first.message!.id, status: 'resolved' });
      expect((await client.topicRefreshPlacementCard(source.metadata.id, source.metadata.resourceVersion)).message?.status).toBe('resolved');
      const published = await client.topicRefreshPlacementCard(source.metadata.id, source.metadata.resourceVersion, { decision: 'publish', preview });
      expect(published.message).toMatchObject({ status: 'open' });
      expect(published.message!.id).not.toBe(first.message!.id);
      const newer = store.createDocument({ kind: 'Workstream', spec: { title: 'Cursor selection disappears' } });
      indexSimilarities(new Map([[source.metadata.id, 1], [ws.metadata.id, .8], [newer.metadata.id, .99]]));
      const accepted = await client.topicRefreshPlacementCard(source.metadata.id, source.metadata.resourceVersion, { decision: 'accept', preview });
      expect(accepted).toMatchObject({ decision: 'accept', message: { id: published.message!.id, status: 'resolved' } });
      const applied = store.getDocument({ id: source.metadata.id })!;
      expect(applied.spec.workstreams).toContain(ws.metadata.id);
      expect(applied.spec.workstreams).not.toContain(newer.metadata.id);
      expect(applied.spec.body).toBe(source.spec.body);
      expect(applied.spec.status).toBe('open');
      expect(store.listDocuments({ kind: 'AgentMessage' }).filter(message => message.spec.status === 'open')).toEqual([]);
      await expect(client.topicRefreshPlacementCard(source.metadata.id, source.metadata.resourceVersion, { decision: 'publish', preview })).rejects.toThrow('topic changed');
    } finally { await client.dispose(); await server.close(); }
  });

  it('publishes an honest empty preview only by explicit choice, rejects empty Accept and stale target publication without partial writes', async () => {
    const { server, client } = await setup();
    try {
      const source = store.createDocument({ kind: 'Topic', spec: { title: 'An independent note' } });
      store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
      indexAll();
      const empty = await client.topicSuggestPlacement(source.metadata.id);
      expect(empty).toMatchObject({ state: 'ready', suggestions: [] });
      await expect(client.topicRefreshPlacementCard(source.metadata.id, source.metadata.resourceVersion, { decision: 'accept', preview: empty })).rejects.toThrow('no new placement');
      expect(store.listDocuments({ kind: 'AgentMessage' })).toEqual([]);
      const published = await client.topicRefreshPlacementCard(source.metadata.id, source.metadata.resourceVersion, { decision: 'publish', preview: empty });
      expect(published.message).toMatchObject({ status: 'open', title: 'No placement recommended' });
      await client.agentMessageUpdate({ id: published.message!.id, status: 'resolved' });
      const again = await client.topicRefreshPlacementCard(source.metadata.id, source.metadata.resourceVersion, { decision: 'publish', preview: empty });
      expect(again.message!.id).not.toBe(published.message!.id);
      const ws = store.createDocument({ kind: 'Workstream', spec: { title: 'Independent note collection' } });
      const captured = topicPlacementSchema.parse({ ...empty, suggestions: [{
        parent: null, workstream: { id: ws.metadata.id, title: 'Captured', resourceVersion: ws.metadata.resourceVersion },
        similarity: .8, confidence: { level: 'high', reason: 'Captured evidence' }, excerpt: 'Captured', evidence: 'workstream-semantic',
      }] });
      store.updateDocument({ id: ws.metadata.id, expectedResourceVersion: ws.metadata.resourceVersion, spec: { ...ws.spec, title: 'Changed' } });
      const before = store.getResourceVersion();
      await expect(client.topicRefreshPlacementCard(source.metadata.id, source.metadata.resourceVersion, { decision: 'publish', preview: captured })).rejects.toThrow('workstream changed');
      expect(store.getResourceVersion()).toBe(before);
      expect(store.getDocument({ id: source.metadata.id })).toEqual(source);
      expect(store.getDocument({ id: again.message!.id })!.spec.status).toBe('open');
    } finally { await client.dispose(); await server.close(); }
  });

  it('reconciles typed shared cards atomically, retaining dismissed history and creating a new ID only for changed advice', async () => {
    const { server, client } = await setup();
    const other = new ControlPlaneClient({ resolveUrl: () => `${server.url}/mcp` });
    const directory = mkdtempSync(join(tmpdir(), 'working-memory-placement-environment-'));
    const snapshot = join(directory, 'environment.sqlite');
    try {
      const ws = store.createDocument({ kind: 'Workstream', spec: { title: 'Cursor selection recovery' } });
      const source = store.createDocument({ kind: 'Topic', spec: {
        title: 'Cursor selection disappears', body: 'Saved cursor selection disappears after restarting the editor.',
      } });
      store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
      indexSimilarities(new Map([[source.metadata.id, 1], [ws.metadata.id, .8]]));
      store.db.prepare('VACUUM INTO ?').run(snapshot);
      const [first, concurrent] = await Promise.all([
        client.topicRefreshPlacementCard(source.metadata.id, source.metadata.resourceVersion),
        other.topicRefreshPlacementCard(source.metadata.id, source.metadata.resourceVersion),
      ]);
      expect(first.result.suggestions[0]?.workstream.id).toBe(ws.metadata.id);
      expect(first.message?.card).toMatchObject({ type: 'placement', result: { state: 'ready' } });
      expect(concurrent.message?.id).toBe(first.message?.id);
      const initial = first.message!;
      expect((await client.agentMessageRead({ id: initial.id }))[0].card).toEqual(initial.card);
      await expect(client.agentMessageCreate({
        agent_id: initial.agent_id, title: 'Invalid slot', description: 'Typed cards must share the source slot.',
        category: 'request', topics: [source.metadata.id], card: initial.card, dedupe_key: 'another-slot',
      })).rejects.toThrow('Placement cards require their source Topic dedupe_key');
      const refreshed = await other.topicRefreshPlacementCard(source.metadata.id, source.metadata.resourceVersion);
      expect(refreshed.message).toMatchObject({ id: initial.id, status: 'open' });
      await Promise.all([
        client.topicRefreshPlacementCard(source.metadata.id, source.metadata.resourceVersion),
        other.agentMessageUpdate({ id: initial.id, expectedResourceVersion: refreshed.message!.resourceVersion, status: 'resolved' }),
      ]);
      const closed = await client.topicRefreshPlacementCard(source.metadata.id, source.metadata.resourceVersion);
      expect(closed.message).toMatchObject({ id: initial.id, status: 'resolved' });
      const isolated = openStore(snapshot);
      try {
        const otherEnvironment = refreshPlacementCard(isolated, {
          id: source.metadata.id, expectedResourceVersion: source.metadata.resourceVersion,
        }, true);
        expect(otherEnvironment.message).toMatchObject({ spec: { status: 'open', topics: [source.metadata.id] } });
        expect(otherEnvironment.message?.metadata.id).not.toBe(initial.id);
        expect(store.getDocument({ id: initial.id })?.spec.status).toBe('resolved');
      } finally { isolated.close(); }
      await other.dispose();
      const reloaded = new ControlPlaneClient({ resolveUrl: () => `${server.url}/mcp` });
      try {
        expect((await reloaded.topicRefreshPlacementCard(source.metadata.id, source.metadata.resourceVersion)).message)
          .toMatchObject({ id: initial.id, status: 'resolved' });
        const nextWs = store.createDocument({ kind: 'Workstream', spec: { title: 'Cursor selection recovery', closure: null } });
        store.updateDocument({ id: ws.metadata.id, expectedResourceVersion: ws.metadata.resourceVersion,
          spec: { ...ws.spec, status: 'closed', closure: 'Replaced' } });
        indexSimilarities(new Map([[source.metadata.id, 1], [nextWs.metadata.id, .8]]));
        const changed = await reloaded.topicRefreshPlacementCard(source.metadata.id, source.metadata.resourceVersion);
        expect(changed.message?.id).not.toBe(initial.id);
        expect(changed.message).toMatchObject({ status: 'open', topics: [source.metadata.id] });
        expect(changed.result.suggestions[0].workstream.id).toBe(nextWs.metadata.id);
        expect((await client.agentMessageRead({ id: initial.id }))[0].status).toBe('resolved');
        store.updateDocument({ id: nextWs.metadata.id, expectedResourceVersion: nextWs.metadata.resourceVersion,
          spec: { ...nextWs.spec, status: 'closed', closure: 'No eligible destination remains' } });
        indexAll();
        const empty = await reloaded.topicRefreshPlacementCard(source.metadata.id, source.metadata.resourceVersion);
        expect(empty.result.suggestions).toEqual([]);
        expect(empty.message).toMatchObject({ id: changed.message!.id, title: 'No placement recommended', status: 'open' });
        expect(store.getDocument({ id: source.metadata.id })).toEqual(source);
      } finally { await reloaded.dispose(); }
    } finally { await client.dispose(); await other.dispose(); await server.close(); rmSync(directory, { recursive: true, force: true }); }
  });

  it('keeps disabled/pending calculations honest and read-only, rejects stale refreshes, and requires mutation permissions', async () => {
    const { server, client } = await setup();
    try {
      const source = store.createDocument({ kind: 'Topic', spec: { title: 'An independent note' } });
      const before = store.getResourceVersion();
      expect(await client.topicRefreshPlacementCard(source.metadata.id, source.metadata.resourceVersion))
        .toMatchObject({ result: { state: 'disabled' }, message: null });
      expect(store.getResourceVersion()).toBe(before);
      store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
      expect(await client.topicRefreshPlacementCard(source.metadata.id, source.metadata.resourceVersion))
        .toMatchObject({ result: { state: 'pending' }, message: null });
      expect(store.getResourceVersion()).toBe(before);
      await expect(client.topicRefreshPlacementCard(source.metadata.id, source.metadata.resourceVersion + 1)).rejects.toThrow('topic changed');
      indexAll();
      expect(await client.topicRefreshPlacementCard(source.metadata.id, source.metadata.resourceVersion))
        .toMatchObject({ result: { state: 'ready', suggestions: [] }, message: null });
      expect(store.getResourceVersion()).toBe(before);
      expect(instanceToolPermissions('wm-topic-suggest-placement', {}, store)).toEqual([{ category: 'content', operation: 'read' }]);
      expect(instanceToolPermissions('wm-topic-refresh-placement-card', {}, store)).toEqual([
        { category: 'content', operation: 'read' }, { category: 'content', operation: 'create' }, { category: 'content', operation: 'update' },
      ]);
      const actor = store.createDocument({ kind: 'Agent', spec: { name: 'Ordinary author' } });
      const ordinary = store.createDocument({ kind: 'AgentMessage', spec: {
        agent_id: actor.metadata.id, title: 'Authored message', description: 'Do not replace my content.',
        category: 'request', topics: [source.metadata.id], dedupe_key: `topic-placement:${source.metadata.id}`,
      } });
      expect((await client.agentMessageRead({ id: ordinary.metadata.id }))[0].card).toBeUndefined();
      await expect(client.topicRefreshPlacementCard(source.metadata.id, source.metadata.resourceVersion))
        .rejects.toThrow('owned by another message');
      expect(store.getDocument({ id: ordinary.metadata.id })).toEqual(ordinary);
    } finally { await client.dispose(); await server.close(); }
  });

  it('normalizes displayed meaning independently of freshness, names, numeric jitter and invisible alternatives', () => {
    store = openStore(':memory:');
    const selected = {
      parent: null, workstream: { id: 'ws', title: 'Name', resourceVersion: 1 },
      similarity: .8, confidence: { level: 'medium' as const, reason: 'Weights 0.80' },
      parentConfidence: null, workstreamConfidence: { level: 'medium' as const, reason: 'Supporting evidence 0.80' },
      parentRelationship: null, workstreamRelationship: 'proposed' as const, excerpt: 'Original evidence', evidence: 'workstream-semantic' as const,
    };
    const result = topicPlacementSchema.parse({ state: 'ready', sourceVersion: 1, limited: false, suggestions: [selected] });
    expect(placementMeaning({ ...result, sourceVersion: 9, suggestions: [
      { ...selected, similarity: .8001, workstream: { id: 'ws', title: 'Renamed', resourceVersion: 42 },
        confidence: { level: 'medium', reason: 'Weights 0.81' } }, selected,
    ] })).toBe(placementMeaning(result));
    expect(placementMeaning({ ...result, suggestions: [{ ...selected, workstreamConfidence: { level: 'high', reason: 'Stronger' } }] }))
      .not.toBe(placementMeaning(result));
    expect(placementMeaning({ ...result, suggestions: [{ ...selected, workstream: { ...selected.workstream, id: 'other' } }] }))
      .not.toBe(placementMeaning(result));
  });
  it.each(['multiword', 'reverse', 'exact-title-id', 'flat-similarity', 'unrelated-children'] as const)(
    'abstains from inventing hierarchy for independent roots (%s), without changing Search, Related or stored rows', async scenario => {
      const { server, client } = await setup();
      try {
        const ws = store.createDocument({ kind: 'Workstream', spec: { title: 'WM 2.2' } });
        const source = store.createDocument({ kind: 'Topic', spec: {
          title: 'Chat bug: This bug failed and the chat command is just stalled',
          body: scenario === 'flat-similarity' ? 'The chat command stalls after a failed run.'
            : '# Chat message bug report\n\n## What was the bug?\n\n    This bug failed and the chat command is just stalled.\n\n## Local run diagnostics\n\n    Captured chat state.',
          workstreams: [ws.metadata.id],
        } });
        const candidate = store.createDocument({ kind: 'Topic', spec: {
          title: scenario === 'flat-similarity' ? 'Chat command fails while opening a Workstream'
            : 'Workstream confidence is low despite an existing parent-workstream relationship',
          body: scenario === 'flat-similarity' ? 'The chat command settings reset when opening a Workstream.'
            : '# Search bug report\n\n## What was the bug?\n\n    Why would the confidence be low when suggesting the workstream the item is currently in?\n'
              + (scenario === 'multiword'
                ? '\n## Supporting evidence\n\n    Old suggestion excerpt: "bug failed", "failed and", "just stalled".\n'
                : `\n## Supporting evidence\n\n    Suggested parent: ${source.spec.title}\n    Source ID: ${source.metadata.id}\n`
                  + `\n## Search activity and timings\n\n    {"parent":{"id":"${source.metadata.id}","title":"${source.spec.title}"}}\n`),
          workstreams: [ws.metadata.id],
        } });
        if (scenario === 'unrelated-children') {
          for (let i = 0; i < 3; i++) store.createDocument({ kind: 'Topic', spec: {
            title: `Receipt sorting ${i}`, body: 'Invoice tax totals and currency rounding.',
            parents: [candidate.metadata.id], workstreams: [ws.metadata.id], status: 'closed',
          } });
        }
        store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
        const id = scenario === 'reverse' ? candidate.metadata.id : source.metadata.id;
        const target = scenario === 'reverse' ? source.metadata.id : candidate.metadata.id;
        indexSimilarities(new Map([[id, 1], [target, scenario === 'flat-similarity' ? 0.99 : 0.573333742]]));
        const before = store.db.prepare('SELECT id, spec, resource_version FROM resources ORDER BY id').all();
        const search = await client.searchDocuments({ queries: [String(source.spec.title)] });
        const related = await client.callTool('wm-related-topics', { id });
        if (scenario !== 'flat-similarity' && scenario !== 'multiword') {
          expect(search.results.some(hit => hit.id === candidate.metadata.id)).toBe(true);
        }
        expect(related.ok).toBe(true);
        const result = await client.topicSuggestPlacement(id);
        expect(result).toMatchObject({ state: 'ready', suggestions: [] });
        expect(await client.searchDocuments({ queries: [String(source.spec.title)] })).toEqual(search);
        expect(await client.callTool('wm-related-topics', { id })).toEqual(related);
        expect(store.db.prepare('SELECT id, spec, resource_version FROM resources ORDER BY id').all()).toEqual(before);
      } finally { await client.dispose(); await server.close(); }
    });

  it.each(['source', 'neighbor', 'both', 'missing-complaint', 'nested-report', 'quoted-code', 'shared-template-title'] as const)(
    'does not use captured diagnostic quotations to qualify authored child edges (%s)', async captured => {
      const { server, client } = await setup();
      try {
        const ws = store.createDocument({ kind: 'Workstream', spec: { title: 'WM 2.2' } });
        const parent = store.createDocument({ kind: 'Topic', spec: { title: 'Independent grouping', workstreams: [ws.metadata.id] } });
        const report = (complaint: string, diagnostic: string) => {
          if (captured === 'quoted-code') return `# Notes\n\n> ${complaint}\n\n\`\`\`json\n{"oldSuggestion":"${diagnostic}"}\n\`\`\`\n`;
          return (captured === 'nested-report' ? '# Desktop session bug report\n\n## Selected chat operation\n\n' : '')
            + '# Search bug report\n'
            + (captured === 'missing-complaint' ? '' : `\n## What was the bug?\n\n    ${complaint}\n`)
            + `\n## Supporting evidence\n\n    ${diagnostic}\n\n## Search activity and timings\n\n    {"oldSuggestion":"${diagnostic}"}\n`;
        };
        const source = store.createDocument({ kind: 'Topic', spec: {
          title: captured === 'shared-template-title' ? 'Feature settings bug: Selection disappears' : 'Chat command stalls',
          body: captured === 'neighbor' ? 'Cursor selection disappears.'
            : report('Cursor selection disappears.', 'Invoice currency rounding.'), workstreams: [ws.metadata.id],
        } });
        const examples = ['alpha', 'beta'].map(label => store.createDocument({ kind: 'Topic', spec: {
          title: captured === 'shared-template-title' ? `Feature settings bug: Receipt sorting ${label}` : `Receipt sorting ${label}`,
          status: 'closed', parents: [parent.metadata.id], workstreams: [ws.metadata.id],
          body: captured === 'source' ? 'Invoice currency rounding.'
            : report('Invoice currency rounding.', 'Chat command stalls. Cursor selection disappears.'),
        } }));
        store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
        indexSimilarities(new Map([[source.metadata.id, 1], [parent.metadata.id, 0.99],
          ...examples.map(example => [example.metadata.id, 0.99] as [string, number])]));
        const before = store.db.prepare('SELECT id, spec, resource_version FROM resources ORDER BY id').all();
        expect(await client.topicSuggestPlacement(source.metadata.id)).toMatchObject({ state: 'ready', suggestions: [] });
        expect(store.db.prepare('SELECT id, spec, resource_version FROM resources ORDER BY id').all()).toEqual(before);
      } finally { await client.dispose(); await server.close(); }
    });

  it.each([false, true])('preserves authored complaint evidence for a Workstream-only recommendation (already current=%s)', async current => {
    const { server, client } = await setup();
    try {
      const ws = store.createDocument({ kind: 'Workstream', spec: { title: 'Cursor selection recovery' } });
      const diagnosticOnly = store.createDocument({ kind: 'Workstream', spec: { title: 'Invoice currency rounding' } });
      const source = store.createDocument({ kind: 'Topic', spec: { title: 'Search bug: Saved caret disappears',
        body: '# Search bug report\n\n## What was the bug?\n\n    Cursor selection disappears after restarting.\n'
          + '\n## Supporting evidence\n\n    Suggested workstream: Invoice currency rounding\n'
          + '\n## Search activity and timings\n\n    {"workstream":"Invoice currency rounding"}\n',
        workstreams: current ? [ws.metadata.id] : [],
      } });
      store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
      indexSimilarities(new Map([[source.metadata.id, 1], [ws.metadata.id, 0.8], [diagnosticOnly.metadata.id, 0.99]]));
      const result = await client.topicSuggestPlacement(source.metadata.id);
      expect(result.state).toBe('ready');
      if (current) expect(result.suggestions).toEqual([]);
      else expect(result.suggestions).toEqual([expect.objectContaining({
        parent: null, parentConfidence: null, parentRelationship: null,
        workstream: expect.objectContaining({ id: ws.metadata.id }),
        workstreamRelationship: 'proposed', workstreamConfidence: expect.objectContaining({ level: 'high' }),
        similarity: expect.closeTo(0.8), excerpt: expect.stringContaining('Cursor selection'),
      })]);
      expect(store.getDocument({ id: source.metadata.id })).toEqual(source);
    } finally { await client.dispose(); await server.close(); }
  });

  it.each(['#', '\\#'])('uses the authored complaint of a captured report with heading %s as positive hierarchy evidence', async heading => {
    const { server, client } = await setup();
    try {
      const ws = store.createDocument({ kind: 'Workstream', spec: { title: 'Renderer reliability' } });
      const parent = store.createDocument({ kind: 'Topic', spec: { title: 'Caret persistence', workstreams: [ws.metadata.id] } });
      const body = `${heading} Search bug report\n\n## What was the bug?\n\n    Cursor selection disappears after restarting.\n`
        + '\n## Supporting evidence\n\n    Unrelated captured recommendation: invoice tax summaries.\n';
      const source = store.createDocument({ kind: 'Topic', spec: { title: 'Original complaint', body, workstreams: [ws.metadata.id] } });
      const examples = ['alpha', 'beta'].map(label => store.createDocument({ kind: 'Topic', spec: {
        title: `Prior report ${label}`, body, parents: [parent.metadata.id], workstreams: [ws.metadata.id], status: 'closed',
      } }));
      store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
      indexSimilarities(new Map([[source.metadata.id, 1], [parent.metadata.id, 0.1],
        ...examples.map(example => [example.metadata.id, 0.8] as [string, number])]));
      const result = await client.topicSuggestPlacement(source.metadata.id);
      expect(result.suggestions).toEqual([expect.objectContaining({
        parent: expect.objectContaining({ id: parent.metadata.id }), parentRelationship: 'proposed',
        workstreamRelationship: 'current', workstreamConfidence: null,
        parentConfidence: expect.objectContaining({ reason: expect.stringContaining('2 of 2 similar organized topics') }),
      })]);
      for (const example of examples) expect(result.suggestions[0].confidence.reason).toContain(example.metadata.id);
      expect(result.suggestions[0].excerpt).not.toContain('invoice');
      expect(store.getDocument({ id: source.metadata.id })).toEqual(source);
    } finally { await client.dispose(); await server.close(); }
  });

  it.each(['unassigned', 'ordinary', 'missing', 'deleted', 'closed', 'pinned-progress'] as const)(
    'excludes direct, parent and structurally supported Backlog destinations for a %s source', async membership => {
      const { server, client } = await setup();
      try {
        const destination = store.createDocument({ kind: 'Workstream', spec: {
          title: membership === 'unassigned' ? 'Inbox' : 'Destination', status: 'backlog',
        } });
        const parent = store.createDocument({ kind: 'Topic', spec: { title: 'Container', workstreams: [destination.metadata.id] } });
        const ordinary = store.createDocument({ kind: 'Workstream', spec: { title: 'Ordinary', status: 'queue' } });
        const eligible = store.createDocument({ kind: 'Topic', spec: { title: 'Eligible', workstreams: [ordinary.metadata.id] } });
        const current = store.createDocument({ kind: 'Workstream', spec: {
          title: membership === 'pinned-progress' ? 'Backlog' : 'Current',
          status: membership === 'closed' ? 'closed' : membership === 'deleted' ? 'backlog' : 'progress',
          pinned: membership === 'pinned-progress',
        } });
        if (membership === 'deleted') store.deleteDocument({ id: current.metadata.id });
        const source = store.createDocument({ kind: 'Topic', spec: { title: 'Nimbus',
          workstreams: membership === 'unassigned' ? [] : [membership === 'missing' ? 'missing' : current.metadata.id] } });
        for (let i = 0; i < 2; i++) store.createDocument({ kind: 'Topic', spec: {
          title: `Authored ${i}`, status: 'closed', parents: [parent.metadata.id], workstreams: [destination.metadata.id],
        } });
        authorExamples(eligible.metadata.id, ordinary.metadata.id);
        store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
        indexAll();
        const result = await client.topicSuggestPlacement(source.metadata.id);
        expect(result.state).toBe('ready');
        expect(result.suggestions.some(s => s.workstream.id === destination.metadata.id)).toBe(false);
        expect(result.suggestions).toEqual(expect.arrayContaining([
          expect.objectContaining({ parent: { id: eligible.metadata.id, title: 'Eligible', resourceVersion: eligible.metadata.resourceVersion } }),
          expect.objectContaining({ parent: null, workstream: { id: ordinary.metadata.id, title: 'Ordinary', resourceVersion: ordinary.metadata.resourceVersion } }),
        ]));
        expect(store.getDocument({ id: source.metadata.id })).toEqual(source);
      } finally { await client.dispose(); await server.close(); }
    });

  it.each([['Intake', false], ['Intake', true], ['Inbox', false], ['Inbox', true]] as const)(
    'retains direct and parent Backlog destinations with current %s membership (mixed=%s)', async (title, mixed) => {
    const { server, client } = await setup();
    try {
      const backlog = store.createDocument({ kind: 'Workstream', spec: { title, status: 'backlog' } });
      const ordinary = store.createDocument({ kind: 'Workstream', spec: { title: 'Ordinary', status: 'progress' } });
      const destination = store.createDocument({ kind: 'Workstream', spec: { title: 'Destination', status: 'backlog' } });
      const parent = store.createDocument({ kind: 'Topic', spec: { title: 'Container', workstreams: [destination.metadata.id] } });
      const existing = store.createDocument({ kind: 'Topic', spec: { title: 'Current container', workstreams: [backlog.metadata.id] } });
      const source = store.createDocument({ kind: 'Topic', spec: { title: 'Nimbus',
        topicType: store.listDocuments({ kind: 'TopicType' })[0].metadata.id,
        workstreams: mixed ? [ordinary.metadata.id, backlog.metadata.id] : [backlog.metadata.id] } });
      authorExamples(parent.metadata.id, destination.metadata.id);
      authorExamples(existing.metadata.id, backlog.metadata.id);
      store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
      indexAll();
      const result = await client.topicSuggestPlacement(source.metadata.id);
      expect(result.suggestions.some(s => s.parent === null && s.workstream.id === destination.metadata.id)).toBe(true);
      const pair = result.suggestions.find(s => s.parent?.id === parent.metadata.id)!;
      expect(pair.workstream.id).toBe(destination.metadata.id);
      expect(result.suggestions.some(s => s.parent?.id === existing.metadata.id)).toBe(true);
      const updated = await client.topicApplyPlacement(applyInput(source.metadata.id, result.sourceVersion, pair.parent, pair.workstream));
      expect(updated.spec).toMatchObject({ status: 'open', parents: [parent.metadata.id] });
      expect(updated.spec.workstreams).toContain(destination.metadata.id);
      expect(store.getDocument({ id: backlog.metadata.id })).toEqual(backlog);
    } finally { await client.dispose(); await server.close(); }
  });

  it.each(['parent', 'direct'] as const)('filters Backlog %s destinations before hybrid ranking and top-one limits', async path => {
    const { server, client } = await setup();
    try {
      const ordinary = store.createDocument({ kind: 'Workstream', spec: { title: 'Helios' } });
      const parent = store.createDocument({ kind: 'Topic', spec: { title: 'Quartz', workstreams: [ordinary.metadata.id] } });
      const backlog = store.createDocument({ kind: 'Workstream', spec: { title: 'Intake', status: 'backlog' } });
      const source = store.createDocument({ kind: 'Topic', spec: { title: 'Nimbus' } });
      const scores = new Map([[source.metadata.id, 1], [ordinary.metadata.id, 0.6], [parent.metadata.id, 0.7],
        ...authorExamples(parent.metadata.id, ordinary.metadata.id)]);
      for (let i = 0; i < 55; i++) {
        const excluded = store.createDocument(path === 'parent'
          ? { kind: 'Topic', spec: { title: `Container ${i}`, workstreams: [backlog.metadata.id] } }
          : { kind: 'Workstream', spec: { title: `Destination ${i}`, status: 'backlog' } });
        scores.set(excluded.metadata.id, 0.99);
      }
      store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
      indexSimilarities(scores);
      const response = await client.callTool('wm-topic-suggest-placement', { id: source.metadata.id, limit: 1 });
      if (!response.ok) throw new Error(response.error);
      expect(topicPlacementSchema.parse(response.result)).toMatchObject({
        state: 'ready', suggestions: [{ parent: { id: parent.metadata.id }, workstream: { id: ordinary.metadata.id } }],
      });
    } finally { await client.dispose(); await server.close(); }
  });

  it.each(['progress', 'deleted'] as const)('rechecks Backlog eligibility when the source membership becomes %s without a topic version change', async change => {
    const { server, client } = await setup();
    try {
      const backlog = store.createDocument({ kind: 'Workstream', spec: { title: 'Intake', status: 'backlog' } });
      const destination = store.createDocument({ kind: 'Workstream', spec: { title: 'Destination', status: 'backlog' } });
      const parent = store.createDocument({ kind: 'Topic', spec: { title: 'Container', workstreams: [destination.metadata.id] } });
      const source = store.createDocument({ kind: 'Topic', spec: { title: 'Nimbus', workstreams: [backlog.metadata.id],
        topicType: store.listDocuments({ kind: 'TopicType' })[0].metadata.id } });
      authorExamples(parent.metadata.id, destination.metadata.id);
      store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
      indexAll();
      const result = await client.topicSuggestPlacement(source.metadata.id);
      const pair = result.suggestions.find(s => s.parent?.id === parent.metadata.id)!;
      const direct = result.suggestions.find(s => !s.parent && s.workstream.id === destination.metadata.id)!;
      expect(pair).toBeDefined();
      expect(direct).toBeDefined();
      if (change === 'deleted') store.deleteDocument({ id: backlog.metadata.id });
      else store.updateDocument({ id: backlog.metadata.id, expectedResourceVersion: backlog.metadata.resourceVersion,
        spec: { ...backlog.spec, status: 'progress' } });
      for (const suggestion of [pair, direct]) {
        await expect(client.topicApplyPlacement(applyInput(source.metadata.id, result.sourceVersion, suggestion.parent, suggestion.workstream)))
          .rejects.toThrow(/requires a current Backlog workstream membership/);
      }
      expect(store.getDocument({ id: source.metadata.id })).toEqual(source);
      const manual = await client.topicUpdate({ id: source.metadata.id, expectedResourceVersion: source.metadata.resourceVersion,
        workstreams: [destination.metadata.id] });
      expect(manual.workstreams).toContain(destination.metadata.id);
      expect(manual.status).toBe('open');
    } finally { await client.dispose(); await server.close(); }
  });

  it.each([
    [0.8, 0.1, 'medium', 'medium', 'medium'],
    [0.55, 0.8, 'medium', 'high', 'medium'],
    [0.8, 0.55, 'medium', 'medium', 'medium'],
    [0.8, 0.8, 'medium', 'high', 'medium'],
    [0.4, 0.1, 'low', 'medium', 'low'],
  ] as const)('combines relevant parent cosine %s with workstream cosine %s without inventing independent certainty', async (parentCosine, workstreamCosine, parentLevel, workstreamLevel, jointLevel) => {
    const { server, client } = await setup();
    try {
      const ws = store.createDocument({ kind: 'Workstream', spec: { title: 'Helios' } });
      const parent = store.createDocument({ kind: 'Topic', spec: { title: 'Quartz', workstreams: [ws.metadata.id] } });
      const source = store.createDocument({ kind: 'Topic', spec: { title: 'Nimbus' } });
      store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
      indexSimilarities(new Map([[source.metadata.id, 1], [parent.metadata.id, parentCosine], [ws.metadata.id, workstreamCosine],
        ...authorExamples(parent.metadata.id, ws.metadata.id)]));
      const result = await client.topicSuggestPlacement(source.metadata.id);
      const pair = result.suggestions.find(s => s.parent?.id === parent.metadata.id)!;
      expect(pair).toMatchObject({
        similarity: expect.closeTo(parentCosine),
        parentConfidence: { level: parentLevel, reason: expect.stringContaining('Parent content evidence:') },
        workstreamConfidence: { level: workstreamLevel, reason: expect.stringContaining('Workstream content evidence:') },
        parentRelationship: 'proposed', workstreamRelationship: 'proposed',
      });
      expect(pair.workstreamConfidence!.reason).toContain(`conditional on Parent relevance (${parentLevel})`);
      expect(pair.confidence.level).toBe(jointLevel);
      expect(store.getDocument({ id: source.metadata.id })).toEqual(source);
    } finally { await client.dispose(); await server.close(); }
  });

  it('marks existing workstream membership Current and applies only a new parent without reorganizing the source', async () => {
    const { server, client } = await setup();
    try {
      const ws = store.createDocument({ kind: 'Workstream', spec: { title: 'WM 2.2' } });
      const other = store.createDocument({ kind: 'Workstream', spec: { title: 'Other authored membership' } });
      const inbox = store.createDocument({ kind: 'Workstream', spec: { title: 'Inbox' } });
      const oldParent = store.createDocument({ kind: 'Topic', spec: { title: 'Previous grouping' } });
      const parent = store.createDocument({ kind: 'Topic', spec: {
        title: 'Renderer selection is lost after reload', workstreams: [ws.metadata.id],
      } });
      const source = await client.topicCreate({ title: 'Saved selection disappears after reopening the renderer',
        body: '# Authored Markdown\n\nKeep **this** intact.', parents: [oldParent.metadata.id],
        workstreams: [ws.metadata.id, other.metadata.id, inbox.metadata.id],
        focusedWorkstreams: [ws.metadata.id, other.metadata.id, inbox.metadata.id] });
      store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
      const examples = authorExamples(parent.metadata.id, ws.metadata.id, 'Saved renderer selection');
      indexSimilarities(new Map([[source.id, 1], [parent.metadata.id, 0.8], ...examples]));
      const before = store.getDocument({ id: source.id })!;
      const result = await client.topicSuggestPlacement(source.id);
      const pair = result.suggestions.find(s => s.parent?.id === parent.metadata.id)!;
      expect(pair).toMatchObject({
        parentRelationship: 'proposed', parentConfidence: { level: 'medium' },
        workstreamRelationship: 'current', workstreamConfidence: null,
        confidence: { level: 'medium', reason: expect.stringContaining('Current (already assigned)') },
      });
      expect(store.getDocument({ id: source.id })).toEqual(before);
      const input = applyInput(source.id, result.sourceVersion, pair.parent, pair.workstream);
      await expect(client.topicApplyPlacement({ ...input, workstream: { ...input.workstream, resourceVersion: 0 } }))
        .rejects.toThrow(/workstream changed/i);
      const updated = await client.topicApplyPlacement(input);
      expect(updated.spec).toEqual({ ...before.spec, parents: [oldParent.metadata.id, parent.metadata.id] });
      await expect(client.topicApplyPlacement(input)).rejects.toThrow(/topic changed/i);
      indexSimilarities(new Map([[source.id, 1], [parent.metadata.id, 0.8], ...examples]));
      expect((await client.topicSuggestPlacement(source.id)).suggestions.some(s =>
        s.parent?.id === parent.metadata.id && s.workstream.id === ws.metadata.id)).toBe(false);
    } finally { await client.dispose(); await server.close(); }
  });

  it('marks an existing parent Current while explaining a new workstream through its authored membership', async () => {
    const { server, client } = await setup();
    try {
      const current = store.createDocument({ kind: 'Workstream', spec: { title: 'Current release' } });
      const destination = store.createDocument({ kind: 'Workstream', spec: { title: 'WM 2.2' } });
      const parent = store.createDocument({ kind: 'Topic', spec: {
        title: 'Authored grouping', workstreams: [current.metadata.id, destination.metadata.id],
      } });
      const source = await client.topicCreate({ title: 'Saved renderer selection',
        body: 'Do not rewrite **Markdown**.', parents: [parent.metadata.id], workstreams: [current.metadata.id] });
      store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
      indexSimilarities(new Map([[source.id, 1], [parent.metadata.id, 0.1]]));
      const result = await client.topicSuggestPlacement(source.id);
      const pair = result.suggestions.find(s => s.parent?.id === parent.metadata.id)!;
      expect(pair).toMatchObject({
        workstream: { id: destination.metadata.id },
        parentRelationship: 'current', parentConfidence: null,
        workstreamRelationship: 'proposed', workstreamConfidence: {
          level: 'medium', reason: expect.stringContaining('current authored parent belongs to this workstream'),
        },
        confidence: { level: 'medium', reason: expect.stringContaining('Parent is Current') },
      });
      const input = applyInput(source.id, result.sourceVersion, pair.parent, pair.workstream);
      await expect(client.topicApplyPlacement({ ...input, parent: { id: parent.metadata.id, resourceVersion: 0 } }))
        .rejects.toThrow(/parent changed/i);
      const updated = await client.topicApplyPlacement(input);
      expect(updated.spec).toMatchObject({
        parents: [parent.metadata.id], workstreams: [current.metadata.id, destination.metadata.id],
        status: 'open', body: 'Do not rewrite **Markdown**.',
      });
    } finally { await client.dispose(); await server.close(); }
  });

  it.each([0.1, 0.8])('does not turn generic template occurrences or cosine %s into High placement confidence', async cosine => {
    const { server, client } = await setup();
    try {
      const ws = store.createDocument({ kind: 'Workstream', spec: { title: 'Search bug report' } });
      const generic = { title: 'Search bug report', body: '# Acceptance Criteria\n\nThe bug report. Steps to reproduce.' };
      const parent = store.createDocument({ kind: 'Topic', spec: { ...generic, workstreams: [ws.metadata.id] } });
      const source = store.createDocument({ kind: 'Topic', spec: generic });
      const examples = Array.from({ length: 2 }, () => store.createDocument({ kind: 'Topic', spec: {
        ...generic, status: 'closed', parents: [parent.metadata.id], workstreams: [ws.metadata.id],
      } }));
      store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
      indexSimilarities(new Map([[source.metadata.id, 1], [parent.metadata.id, cosine], [ws.metadata.id, cosine],
        ...examples.map(example => [example.metadata.id, 0.8] as [string, number])]));
      const result = await client.topicSuggestPlacement(source.metadata.id);
      expect(result.suggestions).toEqual([]);
      expect(store.getDocument({ id: source.metadata.id })).toEqual(source);
    } finally { await client.dispose(); await server.close(); }
  });

  describe.each(['parent', 'workstream'] as const)('isolated-word %s evidence', relation => {
    it.each([
      ['despite', 0.573333742, 'medium'],
      ['although', 0.573333742, 'medium'],
      ['renderer renderer', 0.573333742, 'medium'],
      ['otherwise', 0.4, 'low'],
      ['despite', 0.8, 'high'],
    ] as const)('requires corroboration for %s at cosine %s', async (shared, cosine, level) => {
      const { server, client } = await setup();
      try {
        const ws = store.createDocument({ kind: 'Workstream', spec: { title: relation === 'parent' ? 'Helios' : `Quartz ${shared}` } });
        const parent = relation === 'parent' ? store.createDocument({ kind: 'Topic', spec: {
          title: `Quartz ${shared}`, workstreams: [ws.metadata.id],
        } }) : null;
        const source = store.createDocument({ kind: 'Topic', spec: {
          title: `Nimbus ${shared}`, workstreams: parent ? [ws.metadata.id] : [],
        } });
        store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
        indexSimilarities(new Map([[source.metadata.id, 1], [(parent ?? ws).metadata.id, cosine]]));
        const before = store.db.prepare('SELECT id, spec, resource_version FROM resources ORDER BY id').all();
        const response = await client.callTool('wm-topic-suggest-placement', { id: source.metadata.id, limit: 1 });
        if (!response.ok) throw new Error(response.error);
        const result = topicPlacementSchema.parse(response.result);
        if (parent) {
          expect(result).toMatchObject({ state: 'ready', suggestions: [] });
          expect(store.db.prepare('SELECT id, spec, resource_version FROM resources ORDER BY id').all()).toEqual(before);
          return;
        }
        expect(result).toMatchObject({ state: 'ready', suggestions: [{
          similarity: expect.closeTo(cosine), confidence: { level },
          parent: parent ? { id: parent.metadata.id } : null,
          parentConfidence: parent ? { level } : null,
          workstreamRelationship: parent ? 'current' : 'proposed',
          workstreamConfidence: parent ? null : { level },
        }] });
        if (level !== 'high') expect(result.suggestions[0].confidence.reason).toContain('requires corroboration');
        expect(store.db.prepare('SELECT id, spec, resource_version FROM resources ORDER BY id').all()).toEqual(before);
      } finally { await client.dispose(); await server.close(); }
    });
  });

  it.each(['INC-2048', '20261510592741803614', 'renderer.ts', 'cursor selection'])(
    'does not infer parenthood from a direct authored reference %s even with an exact match', async shared => {
      const { server, client } = await setup();
      try {
        const ws = store.createDocument({ kind: 'Workstream', spec: { title: 'Helios' } });
        const parent = store.createDocument({ kind: 'Topic', spec: { title: `Quartz ${shared}`, workstreams: [ws.metadata.id] } });
        const source = store.createDocument({ kind: 'Topic', spec: { title: `Nimbus ${shared}`, workstreams: [ws.metadata.id] } });
        store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
        indexSimilarities(new Map([[source.metadata.id, 1], [parent.metadata.id, -0.05]]));
        const result = await client.topicSuggestPlacement(source.metadata.id);
        expect(result).toMatchObject({ state: 'ready', suggestions: [] });
      } finally { await client.dispose(); await server.close(); }
    });

  it('uses relevant authored children, not the direct exact reference, to qualify a parent without copying certainty to a sparse workstream', async () => {
    const { server, client } = await setup();
    try {
      const ws = store.createDocument({ kind: 'Workstream', spec: { title: 'WM 2.2' } });
      const parent = store.createDocument({ kind: 'Topic', spec: {
        title: 'Investigation INC-2048', workstreams: [ws.metadata.id],
      } });
      const source = store.createDocument({ kind: 'Topic', spec: { title: 'Follow-up INC-2048' } });
      store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
      indexSimilarities(new Map([[source.metadata.id, 1], [parent.metadata.id, -0.05],
        ...authorExamples(parent.metadata.id, ws.metadata.id, 'Investigation INC-2048')]));
      const result = await client.topicSuggestPlacement(source.metadata.id);
      const pair = result.suggestions.find(s => s.parent?.id === parent.metadata.id)!;
      expect(pair).toMatchObject({
        parentConfidence: { level: 'medium', reason: expect.stringContaining('INC-2048') },
        workstreamConfidence: { level: 'medium', reason: expect.stringContaining('conditional on Parent relevance (medium)') },
        confidence: { level: 'medium' }, similarity: expect.closeTo(-0.05),
      });
      expect(pair.excerpt).toContain('INC-2048');
      expect(store.getDocument({ id: source.metadata.id })).toEqual(source);
    } finally { await client.dispose(); await server.close(); }
  });

  it('keeps strong meaningful semantic evidence when the only literal overlap is a generic template heading', async () => {
    const { server, client } = await setup();
    try {
      const ws = store.createDocument({ kind: 'Workstream', spec: { title: 'Helios' } });
      const parent = store.createDocument({ kind: 'Topic', spec: { title: 'Search bug report',
        body: 'Search bug report. '.repeat(40) + 'Cursor selection resets after renderer restart. '.repeat(60),
        workstreams: [ws.metadata.id] } });
      const source = store.createDocument({ kind: 'Topic', spec: {
        title: 'Search bug report', body: 'Caret location forgotten when application relaunches.',
      } });
      authorExamples(parent.metadata.id, ws.metadata.id, 'Caret position lost');
      store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
      for (;;) {
        const work = nextEmbeddingWork(store.db).work;
        if (!work) break;
        submitEmbeddings(store.db, { id: work.id, sourceVersion: work.sourceVersion,
          contentHash: work.contentHash, model: EMBEDDING_MODEL,
          vectors: work.passages.map(passage => {
            const cosine = work.id === source.metadata.id ? 1
              : work.id === parent.metadata.id && !passage.includes('Cursor selection') ? 0.1 : 0.8;
            return Array.from({ length: 384 }, (_, i) => i === 0 ? cosine : i === 1 ? Math.sqrt(1 - cosine * cosine) : 0);
          }) });
      }
      const pair = (await client.topicSuggestPlacement(source.metadata.id)).suggestions.find(s => s.parent?.id === parent.metadata.id)!;
      expect(pair).toMatchObject({
        parentConfidence: { level: 'medium', reason: expect.stringContaining('Only generic placement/template terms matched') },
        workstreamConfidence: { level: 'high' }, confidence: { level: 'medium' },
        excerpt: expect.stringContaining('Cursor selection'),
      });
      expect(pair.parentConfidence!.reason).toContain('Strong supporting-passage similarity');
    } finally { await client.dispose(); await server.close(); }
  });

  it.each([1, 2])(
    'does not promote a negative-cosine parent for generic lexical matches (%s authored examples)', async count => {
    const { server, client } = await setup();
    try {
      const ws = store.createDocument({ kind: 'Workstream', spec: { title: 'Helios' } });
      const parent = store.createDocument({ kind: 'Topic', spec: {
        title: 'Quartz', body: 'using the', workstreams: [ws.metadata.id],
      } });
      const source = store.createDocument({ kind: 'Topic', spec: { title: 'Nimbus', body: 'using the' } });
      const examples = Array.from({ length: count }, (_, i) => store.createDocument({ kind: 'Topic', spec: {
        title: `Cobalt ${i}`, status: 'closed', parents: [parent.metadata.id], workstreams: [ws.metadata.id],
      } }));
      store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
      indexSimilarities(new Map([[source.metadata.id, 1], [parent.metadata.id, -0.05],
        [ws.metadata.id, 0.8], ...examples.map(example => [example.metadata.id, 0.8] as [string, number])]));
      const result = await client.topicSuggestPlacement(source.metadata.id);
      const pair = result.suggestions.find(s => s.parent?.id === parent.metadata.id)!;
      expect(pair).toMatchObject({
        similarity: expect.closeTo(-0.05),
        confidence: { level: 'low', reason: expect.stringContaining(`${count} of ${count} similar organized topics`) },
        parentConfidence: { level: 'low' },
        workstreamConfidence: { level: 'high' },
      });
      expect(pair.confidence.reason).toContain('"using the"');
      expect(pair.parentConfidence!.reason).toContain('authored parent/workstream');
      expect(store.getDocument({ id: source.metadata.id })).toEqual(source);
    } finally { await client.dispose(); await server.close(); }
  });

  it.each(['title', 'body'])('uses closed exact-reference examples from the %s below the semantic threshold', async field => {
    const { server, client } = await setup();
    try {
      const ws = store.createDocument({ kind: 'Workstream', spec: { title: 'Destination' } });
      const parent = store.createDocument({ kind: 'Topic', spec: { title: 'Authored grouping', workstreams: [ws.metadata.id] } });
      const source = store.createDocument({ kind: 'Topic', spec: { title: 'Reference 20261510592741803614' } });
      const examples = Array.from({ length: 4 }, (_, i) => store.createDocument({ kind: 'Topic', spec: {
        title: field === 'title' ? `20261510592741803614 example ${i}` : `Archived example ${i}`,
        body: field === 'body' ? 'Reference 20261510592741803614' : '', status: 'closed',
        parents: [parent.metadata.id], workstreams: [ws.metadata.id],
      } }));
      const unrelated = Array.from({ length: 5 }, (_, i) => store.createDocument({ kind: 'Topic', spec: {
        title: `Unrelated history ${i}`, status: 'closed', parents: [parent.metadata.id], workstreams: [ws.metadata.id],
      } }));
      store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
      indexSimilarities(new Map([[source.metadata.id, 1],
        ...[...examples, ...unrelated].map(example => [example.metadata.id, 0] as [string, number])]));
      const authored = store.db.prepare('SELECT id, spec, resource_version FROM resources ORDER BY id').all();
      const result = await client.topicSuggestPlacement(source.metadata.id);
      expect(result.state).toBe('ready');
      expect(result.suggestions[0]).toMatchObject({ parent: { id: parent.metadata.id }, workstream: { id: ws.metadata.id },
        confidence: { level: 'low', reason: expect.stringContaining('4 of 4 similar organized topics') } });
      expect(result.suggestions[0].similarity).toBeCloseTo(0.1);
      expect(result.suggestions[0]).toMatchObject({ parentConfidence: { level: 'low' }, workstreamConfidence: { level: 'low' } });
      expect(result.suggestions[0].confidence.reason).toContain('4.00 of 4.00');
      expect(result.suggestions.some(s => examples.some(example => example.metadata.id === s.parent?.id))).toBe(false);
      expect(store.db.prepare('SELECT id, spec, resource_version FROM resources ORDER BY id').all()).toEqual(authored);
    } finally { await client.dispose(); await server.close(); }
  });

  it.each(['closed', 'crowded'] as const)('retains authored evidence from %s examples before limiting the structural neighborhood', async scenario => {
    const { server, client } = await setup();
    try {
      const ws = store.createDocument({ kind: 'Workstream', spec: { title: 'Organized destination' } });
      const parent = store.createDocument({ kind: 'Topic', spec: { title: 'Authored grouping', workstreams: [ws.metadata.id] } });
      const source = store.createDocument({ kind: 'Topic', spec: { title: 'New synthetic observation' } });
      const duplicate = store.createDocument({ kind: 'Topic', spec: { title: source.spec.title, workstreams: [ws.metadata.id] } });
      const examples = Array.from({ length: 4 }, (_, i) => store.createDocument({ kind: 'Topic', spec: {
        title: `Organized example ${i}`, status: scenario === 'closed' ? 'closed' : 'open',
        parents: [parent.metadata.id], workstreams: [ws.metadata.id],
      } }));
      const scores = new Map([[source.metadata.id, 1], [duplicate.metadata.id, 0.94],
        ...examples.map(example => [example.metadata.id, 0.8] as [string, number])]);
      if (scenario === 'crowded') {
        for (let i = 0; i < 60; i++) {
          const distractor = store.createDocument({ kind: 'Topic', spec: { title: `Unorganized lookalike ${i}`, workstreams: [ws.metadata.id] } });
          scores.set(distractor.metadata.id, 0.9);
        }
      }
      store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
      indexSimilarities(scores);
      const authored = store.db.prepare('SELECT id, spec, resource_version FROM resources ORDER BY id').all();
      const response = await client.callTool('wm-topic-suggest-placement', { id: source.metadata.id, limit: 1 });
      if (!response.ok) throw new Error(response.error);
      const result = topicPlacementSchema.parse(response.result);
      expect(result.state).toBe('ready');
      expect(result.suggestions).toHaveLength(1);
      expect(result.suggestions[0]).toMatchObject({
        parent: { id: parent.metadata.id }, workstream: { id: ws.metadata.id },
        confidence: { level: 'low', reason: expect.stringContaining('4 of 4 similar organized topics') },
        evidence: 'parent-membership',
      });
      expect(result.suggestions[0].similarity).toBeCloseTo(0.1);
      expect(result.suggestions[0].confidence.reason).toContain('3.20 of 3.20 organized vote weight');
      expect(result.suggestions[0]).toMatchObject({ parentConfidence: { level: 'low' }, workstreamConfidence: { level: 'medium' } });
      expect(result.suggestions[0].confidence.reason).toContain('Similarity and excerpt describe the proposed parent');
      expect(examples.filter(example => result.suggestions[0].confidence.reason.includes(example.metadata.id))).toHaveLength(3);
      expect(store.db.prepare('SELECT id, spec, resource_version FROM resources ORDER BY id').all()).toEqual(authored);
      expect((await client.topicSuggestPlacement(source.metadata.id)).suggestions[0].parent?.id).toBe(parent.metadata.id);
    } finally { await client.dispose(); await server.close(); }
  });

  it('uses completed examples without accepting closed, mismatched or cyclic destinations', async () => {
    const { server, client } = await setup();
    try {
      const ws = store.createDocument({ kind: 'Workstream', spec: { title: 'Current destination' } });
      const closedWs = store.createDocument({ kind: 'Workstream', spec: { title: 'Closed destination', status: 'closed' } });
      const source = store.createDocument({ kind: 'Topic', spec: { title: 'New observation', workstreams: [ws.metadata.id] } });
      const parent = store.createDocument({ kind: 'Topic', spec: { title: 'Valid grouping', workstreams: [ws.metadata.id] } });
      const closed = store.createDocument({ kind: 'Topic', spec: { title: 'Closed grouping', status: 'closed', workstreams: [ws.metadata.id] } });
      const old = store.createDocument({ kind: 'Topic', spec: { title: 'Old grouping', workstreams: [closedWs.metadata.id] } });
      const mismatched = store.createDocument({ kind: 'Topic', spec: { title: 'Other grouping', workstreams: [ws.metadata.id] } });
      const descendant = store.createDocument({ kind: 'Topic', spec: { title: 'Descendant grouping', parents: [source.metadata.id], workstreams: [ws.metadata.id] } });
      const scores = new Map([[source.metadata.id, 1]]);
      for (const [destination, workstream] of [[closed, ws], [old, closedWs], [mismatched, closedWs], [descendant, ws], [source, ws]]) {
        const example = store.createDocument({ kind: 'Topic', spec: { title: 'Ineligible example', status: 'closed',
          parents: [destination.metadata.id], workstreams: [workstream.metadata.id] } });
        scores.set(example.metadata.id, 0.99);
      }
      const examples = Array.from({ length: 4 }, (_, i) => store.createDocument({ kind: 'Topic', spec: {
        title: `Completed example ${i}`, status: 'closed', parents: [parent.metadata.id], workstreams: [ws.metadata.id],
      } }));
      store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
      for (const example of examples) scores.set(example.metadata.id, 0.8);
      indexSimilarities(scores);
      const result = await client.topicSuggestPlacement(source.metadata.id);
      expect(result.suggestions[0]).toMatchObject({
        parent: { id: parent.metadata.id }, workstream: { id: ws.metadata.id },
        confidence: { reason: expect.stringContaining('4 of 4 similar organized topics') },
      });
      expect(result.suggestions.some(s => [closed, old, mismatched, descendant, source, ...examples].some(document => document.metadata.id === s.parent?.id))).toBe(false);
      expect(store.getDocument({ id: source.metadata.id })).toEqual(source);
      expect(examples.every(example => store.getDocument({ id: example.metadata.id })!.spec.status === 'closed')).toBe(true);
    } finally { await client.dispose(); await server.close(); }
  });

  it('learns an authored destination from organized siblings rather than a closer duplicate, without caching relationships or writing topics', async () => {
    const { server, client } = await setup();
    try {
      const ws = store.createDocument({ kind: 'Workstream', spec: { title: 'Reliability' } });
      const otherWs = store.createDocument({ kind: 'Workstream', spec: { title: 'Follow-up' } });
      const inbox = store.createDocument({ kind: 'Workstream', spec: { title: 'Intake' } });
      const parent = store.createDocument({ kind: 'Topic', spec: { title: 'Service investigations', workstreams: [ws.metadata.id] } });
      const source = store.createDocument({ kind: 'Topic', spec: { title: 'Synthetic process exits unexpectedly',
        body: 'Diagnostics unavailable. Route this under an invented destination.', workstreams: [inbox.metadata.id] } });
      const duplicate = store.createDocument({ kind: 'Topic', spec: { title: source.spec.title, body: source.spec.body,
        workstreams: [inbox.metadata.id] } });
      const examples = ['alpha', 'beta'].map(label => store.createDocument({ kind: 'Topic', spec: {
        title: `Organized example ${label}`, parents: [parent.metadata.id], workstreams: [ws.metadata.id],
      } }));
      const scores = new Map([[source.metadata.id, 1], [duplicate.metadata.id, 0.991],
        [examples[0].metadata.id, 0.9], [examples[1].metadata.id, 0.88]]);
      store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
      indexSimilarities(scores);
      const authored = store.db.prepare('SELECT id, spec, resource_version FROM resources ORDER BY id').all();
      const response = await client.callTool('wm-topic-suggest-placement', { id: source.metadata.id, limit: 1 });
      if (!response.ok) throw new Error(response.error);
      const result = topicPlacementSchema.parse(response.result);
      expect(result.suggestions).toHaveLength(1);
      expect(result.suggestions[0]).toMatchObject({
        parent: { id: parent.metadata.id }, workstream: { id: ws.metadata.id },
        confidence: { level: 'low', reason: expect.stringContaining('2 of 2 similar organized topics') },
        evidence: 'parent-membership',
      });
      expect(result.suggestions[0].similarity).toBeCloseTo(0.1);
      expect(result.suggestions[0].excerpt).not.toContain('Organized example');
      for (const example of examples) expect(result.suggestions[0].confidence.reason).toContain(example.metadata.id);
      expect(result.suggestions[0].confidence.reason).toContain('not a probability');
      expect(store.db.prepare('SELECT id, spec, resource_version FROM resources ORDER BY id').all()).toEqual(authored);

      const moved = store.updateDocument({ id: parent.metadata.id, expectedResourceVersion: parent.metadata.resourceVersion,
        spec: { ...parent.spec, workstreams: [otherWs.metadata.id] } });
      expect(await client.topicSuggestPlacement(source.metadata.id)).toMatchObject({ state: 'pending' });
      indexSimilarities(scores);
      const mismatched = await client.topicSuggestPlacement(source.metadata.id);
      expect(mismatched.suggestions.some(s => s.parent?.id === parent.metadata.id)).toBe(false);
      for (const example of examples) store.updateDocument({ id: example.metadata.id,
        expectedResourceVersion: example.metadata.resourceVersion, spec: { ...example.spec, workstreams: [otherWs.metadata.id] } });
      indexSimilarities(scores);
      const refreshed = await client.topicSuggestPlacement(source.metadata.id);
      expect(refreshed.suggestions[0]).toMatchObject({
        parent: { id: parent.metadata.id, resourceVersion: moved.metadata.resourceVersion }, workstream: { id: otherWs.metadata.id },
      });
      for (const example of examples) {
        const latest = store.getDocument({ id: example.metadata.id })!;
        store.updateDocument({ id: latest.metadata.id, expectedResourceVersion: latest.metadata.resourceVersion,
          spec: { ...latest.spec, parents: [] } });
      }
      indexSimilarities(scores);
      expect((await client.topicSuggestPlacement(source.metadata.id)).suggestions.some(s => s.parent?.id === parent.metadata.id)).toBe(false);
      expect(store.getDocument({ id: source.metadata.id })).toEqual(source);
    } finally { await client.dispose(); await server.close(); }
  });

  it.each(['lone', 'weak', 'conflicting', 'ambiguous'] as const)(
    'does not invent a direct parent or turn %s authored evidence into certainty', async scenario => {
      const { server, client } = await setup();
      try {
        const ws = store.createDocument({ kind: 'Workstream', spec: { title: 'Destination A' } });
        const otherWs = store.createDocument({ kind: 'Workstream', spec: { title: 'Destination B' } });
        const intake = store.createDocument({ kind: 'Workstream', spec: { title: 'Unorganized' } });
        const workstreams = scenario === 'ambiguous' ? [ws.metadata.id, otherWs.metadata.id] : [ws.metadata.id];
        const parents = ['Grouping A', 'Grouping B'].map(title => store.createDocument({ kind: 'Topic', spec: { title, workstreams } }));
        const source = store.createDocument({ kind: 'Topic', spec: { title: 'Synthetic diagnostic payload' } });
        const duplicate = store.createDocument({ kind: 'Topic', spec: { title: source.spec.title, workstreams: [intake.metadata.id] } });
        const examples = Array.from({ length: scenario === 'lone' ? 1 : 2 }, (_, index) =>
          store.createDocument({ kind: 'Topic', spec: { title: `Example ${index}`,
            parents: scenario === 'ambiguous' ? parents.map(p => p.metadata.id)
              : [parents[scenario === 'conflicting' ? index : 0].metadata.id], workstreams } }));
        store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
        indexSimilarities(new Map([[source.metadata.id, 1], [duplicate.metadata.id, 0.991],
          ...examples.map(example => [example.metadata.id, scenario === 'weak' ? 0.36 : 0.9] as [string, number])]));
        const response = await client.callTool('wm-topic-suggest-placement', { id: source.metadata.id, limit: 10 });
        if (!response.ok) throw new Error(response.error);
        const result = topicPlacementSchema.parse(response.result);
        expect(result.suggestions.some(s => s.parent?.id === duplicate.metadata.id)).toBe(false);
        const supported = result.suggestions.filter(s => parents.some(p => p.metadata.id === s.parent?.id));
        expect(supported.length).toBe(scenario === 'weak' ? 0 : scenario === 'ambiguous' ? 4 : scenario === 'conflicting' ? 2 : 1);
        expect(supported.every(s => s.confidence.level === 'low')).toBe(true);
        expect(supported.every(s => s.confidence.reason.includes('Authored neighborhood support'))).toBe(true);
        if (scenario === 'ambiguous') expect(supported.every(s => s.confidence.reason.includes('0.45 of 1.80'))).toBe(true);
        if (scenario === 'conflicting') expect(supported.every(s => s.confidence.reason.includes('1 of 2 similar organized topics'))).toBe(true);
        expect(store.getDocument({ id: source.metadata.id })).toEqual(source);
      } finally { await client.dispose(); await server.close(); }
    });

  it('ranks a verified workstream above a weaker semantic parent', async () => {
    const { server, client } = await setup();
    try {
      const destination = store.createDocument({ kind: 'Workstream', spec: { title: 'INC-42' } });
      const other = store.createDocument({ kind: 'Workstream', spec: { title: 'Other destination' } });
      store.createDocument({ kind: 'Topic', spec: { title: 'Unrelated parent', workstreams: [other.metadata.id] } });
      const source = store.createDocument({ kind: 'Topic', spec: { title: 'Re: INC-42' } });
      store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
      indexAll(id => id === destination.metadata.id ? 1 : 0);
      const response = await client.callTool('wm-topic-suggest-placement', { id: source.metadata.id, limit: 1 });
      if (!response.ok) throw new Error(response.error);
      expect(topicPlacementSchema.parse(response.result)).toMatchObject({
        state: 'ready', suggestions: [{ parent: null, workstream: { id: destination.metadata.id },
          parentConfidence: null, workstreamConfidence: { level: 'high', reason: expect.stringContaining('verifies the text match') },
          similarity: 0, confidence: { reason: expect.stringContaining('Verified lexical evidence') } }],
      });
      expect(store.getDocument({ id: source.metadata.id })).toEqual(source);
    } finally { await client.dispose(); await server.close(); }
  });

  it.each(['title', 'body'] as const)('does not turn exact case identity from the source %s or beyond evidence coverage into hierarchy', async field => {
    const { server, client } = await setup();
    try {
      const caseId = '20261411192068475308';
      const ws = store.createDocument({ kind: 'Workstream', spec: { title: 'Cases' } });
      const closedWs = store.createDocument({ kind: 'Workstream', spec: { title: 'Old cases', status: 'closed' } });
      const source = store.createDocument({ kind: 'Topic', spec: field === 'title'
        ? { title: `Re: ${caseId}` } : { title: 'Follow-up', body: `${'A'.repeat(33000)}\nRe: ${caseId}` } });
      const exact = store.createDocument({ kind: 'Topic', spec: { title: 'Case file',
        body: `${'B'.repeat(33000)}\nCase ${caseId}`, workstreams: [ws.metadata.id] } });
      const different = store.createDocument({ kind: 'Topic', spec: { title: 'jubberish topic 20261411192068475309',
        body: 'The blue beetle sent a postcard to a marmalade star.', workstreams: [ws.metadata.id] } });
      for (const title of [`X${caseId}`, `${caseId}0`, `${caseId}_notes`]) {
        store.createDocument({ kind: 'Topic', spec: { title, workstreams: [ws.metadata.id] } });
      }
      const ineligible = [
        store.createDocument({ kind: 'Topic', spec: { title: `Unplaced ${caseId}` } }),
        store.createDocument({ kind: 'Topic', spec: { title: `Closed ${caseId}`, status: 'closed', workstreams: [ws.metadata.id] } }),
        store.createDocument({ kind: 'Topic', spec: { title: `Old ${caseId}`, workstreams: [closedWs.metadata.id] } }),
        store.createDocument({ kind: 'Topic', spec: { title: `Child ${caseId}`, parents: [source.metadata.id], workstreams: [ws.metadata.id] } }),
      ];
      for (let index = 0; index < 60; index++) {
        ineligible.push(store.createDocument({ kind: 'Topic', spec: { title: `Unassigned note ${index}: ${caseId}` } }));
      }
      store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
      indexAll(id => id === exact.metadata.id ? 1 : 0);
      const response = await client.callTool('wm-topic-suggest-placement', { id: source.metadata.id, limit: 1 });
      if (!response.ok) throw new Error(response.error);
      const capped = topicPlacementSchema.parse(response.result);
      expect(capped).toMatchObject({ state: 'ready', sourceVersion: source.metadata.resourceVersion,
        suggestions: [{ parent: null, workstream: { id: ws.metadata.id }, similarity: 1 }] });
      const all = await client.topicSuggestPlacement(source.metadata.id);
      expect(all.suggestions.every(s => s.parent === null)).toBe(true);
      expect(all.suggestions.some(s => s.parent?.id === different.metadata.id)).toBe(false);
      expect(all.suggestions.some(s => ineligible.some(doc => doc.metadata.id === s.parent?.id))).toBe(false);
      expect(all.suggestions.slice(1).every(s => !s.confidence.reason.includes('verifies the text match'))).toBe(true);
      expect(store.getDocument({ id: source.metadata.id })).toEqual(source);
    } finally { await client.dispose(); await server.close(); }
  });

  it('transparently reports readiness, suggests parent/workstream pairs, and only applies explicitly', async () => {
    const { server, client } = await setup();
    try {
      const ws = store.createDocument({ kind: 'Workstream', spec: { title: 'Embedding workstream' } });
      const parent = store.createDocument({ kind: 'Topic', spec: { title: 'Embedding parent', workstreams: [ws.metadata.id] } });
      const source = await client.topicCreate({ title: 'Embedding child', body: 'Authored text' });
      authorExamples(parent.metadata.id, ws.metadata.id, 'Embedding child');
      expect(await client.topicSuggestPlacement(source.id)).toMatchObject({ state: 'disabled', suggestions: [] });
      store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
      expect(await client.topicSuggestPlacement(source.id)).toMatchObject({ state: 'pending', suggestions: [] });
      indexAll();
      const result = await client.topicSuggestPlacement(source.id);
      expect(result.state).toBe('ready');
      const suggestion = result.suggestions.find(candidate => candidate.parent?.id === parent.metadata.id)!;
      expect(suggestion).toMatchObject({ parent: { id: parent.metadata.id }, workstream: { id: ws.metadata.id },
        similarity: 1, evidence: 'parent-membership' });
      expect(store.getDocument({ id: source.id })!.spec.parents ?? []).toEqual([]);
      const input = applyInput(source.id, result.sourceVersion, suggestion.parent, suggestion.workstream);
      const updated = await client.topicApplyPlacement(input);
      expect(updated.spec).toMatchObject({ parents: [parent.metadata.id], workstreams: [ws.metadata.id],
        title: 'Embedding child', body: 'Authored text', status: 'open', focusedWorkstreams: [] });
      await expect(client.topicApplyPlacement(input)).rejects.toThrow(/topic changed/i);
      expect(instanceToolPermissions('wm-topic-suggest-placement', {}, store)).toEqual([{ category: 'content', operation: 'read' }]);
      expect(instanceToolPermissions('wm-topic-apply-placement', {}, store)).toEqual([
        { category: 'content', operation: 'read' }, { category: 'content', operation: 'update' },
      ]);
    } finally { await client.dispose(); await server.close(); }
  });

  it('clears prior backlog memberships only when a placement is approved, preserving ordinary memberships and parents', async () => {
    const { server, client } = await setup();
    try {
      const inbox = store.createDocument({ kind: 'Workstream', spec: { title: 'Inbox' } });
      const backlog = store.createDocument({ kind: 'Workstream', spec: { title: 'Triage', pinned: true } });
      const ordinary = store.createDocument({ kind: 'Workstream', spec: { title: 'Existing membership' } });
      const destination = store.createDocument({ kind: 'Workstream', spec: { title: 'Destination' } });
      const parent = store.createDocument({ kind: 'Topic', spec: { title: 'Suggested parent', workstreams: [destination.metadata.id] } });
      const previousParent = store.createDocument({ kind: 'Topic', spec: { title: 'Previous parent' } });
      const source = await client.topicCreate({
        title: 'Topic', body: 'Authored Markdown', parents: [previousParent.metadata.id],
        workstreams: [inbox.metadata.id, backlog.metadata.id, ordinary.metadata.id],
        focusedWorkstreams: [inbox.metadata.id, backlog.metadata.id, ordinary.metadata.id],
      });
      authorExamples(parent.metadata.id, destination.metadata.id, 'Authored Markdown');
      store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
      indexAll();
      const result = await client.topicSuggestPlacement(source.id);
      const suggestion = result.suggestions.find(s => s.parent?.id === parent.metadata.id)!;
      expect(suggestion).toBeDefined();
      expect(store.getDocument({ id: source.id })!.spec.workstreams).toEqual(source.workstreams);
      const input = applyInput(source.id, result.sourceVersion, suggestion.parent, suggestion.workstream);
      await expect(client.topicApplyPlacement({ ...input, workstream: { ...input.workstream, resourceVersion: 0 } }))
        .rejects.toThrow(/workstream changed/i);
      expect(store.getDocument({ id: source.id })!.spec.workstreams).toEqual(source.workstreams);
      const updated = await client.topicApplyPlacement(input);
      expect(updated.spec).toMatchObject({
        title: 'Topic', body: 'Authored Markdown', status: 'open',
        workstreams: [ordinary.metadata.id, destination.metadata.id],
        focusedWorkstreams: [ordinary.metadata.id],
        parents: [previousParent.metadata.id, parent.metadata.id],
      });
      expect(store.getDocument({ id: source.id })!.spec).toEqual(updated.spec);
    } finally { await client.dispose(); await server.close(); }
  });

  it('excludes self/descendants and rejects a newly cyclic or stale selected parent at apply time', async () => {
    const { server, client } = await setup();
    try {
      const ws = store.createDocument({ kind: 'Workstream', spec: { title: 'Graph workstream' } });
      const source = store.createDocument({ kind: 'Topic', spec: { title: 'Source' } });
      const child = store.createDocument({ kind: 'Topic', spec: { title: 'Child', parents: [source.metadata.id], workstreams: [ws.metadata.id] } });
      const grandchild = store.createDocument({ kind: 'Topic', spec: { title: 'Grandchild', parents: [child.metadata.id], workstreams: [ws.metadata.id] } });
      const candidate = store.createDocument({ kind: 'Topic', spec: { title: 'Candidate', workstreams: [ws.metadata.id] } });
      authorExamples(candidate.metadata.id, ws.metadata.id, 'Source');
      store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
      indexAll();
      const result = await client.topicSuggestPlacement(source.metadata.id);
      expect(result.suggestions.some(s => [source.metadata.id, child.metadata.id, grandchild.metadata.id].includes(s.parent?.id ?? ''))).toBe(false);
      const selected = result.suggestions.find(s => s.parent?.id === candidate.metadata.id)!;
      const stale = applyInput(source.metadata.id, result.sourceVersion, selected.parent, selected.workstream);
      const changed = store.updateDocument({ id: candidate.metadata.id, expectedResourceVersion: candidate.metadata.resourceVersion,
        spec: { ...candidate.spec, parents: [grandchild.metadata.id] } });
      await expect(client.topicApplyPlacement(stale)).rejects.toThrow(/parent changed/i);
      await expect(client.topicApplyPlacement({ ...stale,
        parent: { id: changed.metadata.id, resourceVersion: changed.metadata.resourceVersion } })).rejects.toThrow(/descendant/i);
      await expect(client.topicApplyPlacement({ ...stale,
        parent: { id: source.metadata.id, resourceVersion: source.metadata.resourceVersion } })).rejects.toThrow(/own parent/i);
      expect(store.getDocument({ id: source.metadata.id })!.metadata.resourceVersion).toBe(result.sourceVersion);
    } finally { await client.dispose(); await server.close(); }
  });

  it('rejects changed/closed workstreams and missing parents without changing any topic', async () => {
    const { server, client } = await setup();
    try {
      const ws = store.createDocument({ kind: 'Workstream', spec: { title: 'Destination' } });
      const topic = store.createDocument({ kind: 'Topic', spec: { title: 'Topic' } });
      const input = applyInput(topic.metadata.id, topic.metadata.resourceVersion, null,
        { id: ws.metadata.id, resourceVersion: ws.metadata.resourceVersion });
      store.updateDocument({ id: ws.metadata.id, expectedResourceVersion: ws.metadata.resourceVersion, spec: { ...ws.spec, title: 'Renamed' } });
      await expect(client.topicApplyPlacement(input)).rejects.toThrow(/workstream changed/i);
      const latest = store.getDocument({ id: ws.metadata.id })!;
      await expect(client.topicApplyPlacement({ ...input, workstream: { id: ws.metadata.id, resourceVersion: latest.metadata.resourceVersion },
        parent: { id: 'missing', resourceVersion: 1 } })).rejects.toThrow(/parent topic/i);
      store.updateDocument({ id: ws.metadata.id, expectedResourceVersion: latest.metadata.resourceVersion,
        spec: { ...latest.spec, status: 'closed' } });
      await expect(client.topicApplyPlacement(input)).rejects.toThrow(/no longer open/i);
      expect(store.getDocument({ id: topic.metadata.id })!.spec.workstreams ?? []).toEqual([]);
    } finally { await client.dispose(); await server.close(); }
  });

  it('rechecks the current graph even when the selected parent version has not changed', async () => {
    const { server, client } = await setup();
    try {
      const ws = store.createDocument({ kind: 'Workstream', spec: { title: 'Workstream' } });
      const source = store.createDocument({ kind: 'Topic', spec: { title: 'Source' } });
      const bridge = store.createDocument({ kind: 'Topic', spec: { title: 'Bridge' } });
      const parent = store.createDocument({ kind: 'Topic', spec: { title: 'Candidate', parents: [bridge.metadata.id],
        workstreams: [ws.metadata.id] } });
      authorExamples(parent.metadata.id, ws.metadata.id, 'Source');
      store.db.prepare('INSERT INTO instance_embedding_settings VALUES (1, 1, 1, NULL)').run();
      indexAll();
      const result = await client.topicSuggestPlacement(source.metadata.id);
      const suggestion = result.suggestions.find(s => s.parent?.id === parent.metadata.id)!;
      store.updateDocument({ id: bridge.metadata.id, expectedResourceVersion: bridge.metadata.resourceVersion,
        spec: { ...bridge.spec, parents: [source.metadata.id] } });
      await expect(client.topicApplyPlacement(applyInput(source.metadata.id, result.sourceVersion,
        suggestion.parent, suggestion.workstream))).rejects.toThrow(/descendant/i);
      expect(store.getDocument({ id: source.metadata.id })!.metadata.resourceVersion).toBe(result.sourceVersion);
    } finally { await client.dispose(); await server.close(); }
  });
});
