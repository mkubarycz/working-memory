import type { DocumentEnvelope, Store } from './store.js';
import { agentMessageCardSchema, placementCardRefreshInputSchema, placementMeaning } from './agentMessageCardContract.js';
import { applyTopicPlacement, prepareTopicPlacement, suggestTopicPlacement } from './topicPlacement.js';
import type { TopicPlacement } from './topicPlacementContract.js';
import { normalizeAgentName } from './kinds/agent/spec.js';

export interface PlacementCardRefresh {
  result: TopicPlacement;
  message: DocumentEnvelope | null;
  decision?: 'publish' | 'accept';
}
const PLACEMENT_AGENT_NAME = 'Working Memory placement';

export function refreshPlacementCard(store: Store, raw: unknown, enabled: boolean): PlacementCardRefresh {
  const input = placementCardRefreshInputSchema.parse(raw);
  return store.transaction(() => {
    if (input.decision && !enabled) throw new Error('Search and Embeddings must still be enabled. Refresh the preview.');
    const result = input.preview ?? suggestTopicPlacement(store, { id: input.id }, enabled);
    const source = store.getDocument({ id: input.id, kind: 'Topic' });
    if (!source) throw new Error('That topic is no longer available.');
    if (result.sourceVersion !== input.expectedResourceVersion || source.metadata.resourceVersion !== input.expectedResourceVersion) {
      throw new Error('Conflict: the topic changed. Refresh it before requesting placement.');
    }
    const key = `topic-placement:${input.id}`;
    const row = store.db.prepare(`SELECT id FROM resources WHERE kind = 'AgentMessage'
      AND json_extract(spec, '$.dedupe_key') = ?
      ORDER BY (deleted_at IS NULL AND json_extract(spec, '$.status') != 'resolved') DESC,
        created_at DESC, rowid DESC LIMIT 1`).get(key);
    const existing = row ? store.getDocument({ id: String(row.id), includeDeleted: true }) : null;
    if (existing && (existing.spec.topics as string[]).join() !== input.id) {
      throw new Error('Placement card identity conflicts with another source Topic.');
    }
    const previous = existing ? agentMessageCardSchema.safeParse(existing.spec.card) : null;
    if (existing && (!previous?.success || previous.data.type !== 'placement'
      || normalizeAgentName(String(existing.spec.agent_name)) !== normalizeAgentName(PLACEMENT_AGENT_NAME))) {
      throw new Error('Placement card identity is owned by another message. Its authored content was not changed.');
    }
    if (result.state !== 'ready') return { result, message: existing };
    const captured = result.suggestions[0];
    const applyInput = captured ? {
      id: input.id, expectedResourceVersion: result.sourceVersion,
      parent: captured.parent ? { id: captured.parent.id, resourceVersion: captured.parent.resourceVersion } : null,
      workstream: { id: captured.workstream.id, resourceVersion: captured.workstream.resourceVersion },
    } : null;
    if (input.decision && applyInput) prepareTopicPlacement(store, applyInput);
    if (input.decision === 'accept') {
      if (!applyInput) throw new Error('There is no new placement recommendation to accept.');
      applyTopicPlacement(store, applyInput);
      const closed = existing && existing.metadata.deletedAt === null && existing.spec.status !== 'resolved'
        ? store.updateDocument({ id: existing.metadata.id, expectedResourceVersion: existing.metadata.resourceVersion,
          spec: { ...existing.spec, status: 'resolved', attention: false } })
        : existing;
      return { result, message: closed, decision: 'accept' };
    }
    const settled = { ...result, suggestions: result.suggestions.slice(0, 1) };
    const card = agentMessageCardSchema.parse({ type: 'placement', result: settled });
    const closed = existing && (existing.metadata.deletedAt !== null || existing.spec.status === 'resolved');
    if (!input.decision && closed && previous?.success && previous.data.type === 'placement' && placementMeaning(previous.data.result) === placementMeaning(settled)) {
      return { result, message: existing };
    }
    if (!input.decision && !existing && !settled.suggestions.length) return { result, message: null };
    if (!input.decision && closed && !settled.suggestions.length) return { result, message: existing };
    const selected = settled.suggestions[0];
    const title = selected ? 'Placement suggestion' : 'No placement recommended';
    const description = selected
      ? `Parent: ${selected.parent?.title ?? 'No parent recommended'}\n\nWorkstream: ${selected.workstream.title}\n\n`
        + `Parent confidence: ${selected.parentConfidence?.level ?? selected.parentRelationship ?? 'Unavailable'}\n\n`
        + `Workstream confidence: ${selected.workstreamConfidence?.level ?? selected.workstreamRelationship ?? 'Unavailable'}\n\n`
        + selected.excerpt
      : 'No new placement justified by authored evidence. You can place the topic manually.';
    if (existing && !closed) {
      if (JSON.stringify(existing.spec.card) === JSON.stringify(card) && existing.spec.description === description
        && existing.spec.title === title) {
        return { result, message: existing, ...(input.decision ? { decision: input.decision } : {}) };
      }
      return { result, ...(input.decision ? { decision: input.decision } : {}), message: store.updateDocument({
        id: existing.metadata.id, expectedResourceVersion: existing.metadata.resourceVersion,
        spec: { ...existing.spec, card, title, description },
      }) };
    }
    const name = PLACEMENT_AGENT_NAME;
    const agentRow = store.db.prepare(`SELECT id FROM resources WHERE kind = 'Agent' AND deleted_at IS NULL
      AND lower(trim(json_extract(spec, '$.name'))) = ?`).get(name.toLowerCase());
    const agent = agentRow ? store.getDocument({ id: String(agentRow.id) }) : store.createDocument({
      kind: 'Agent', spec: { name, description: 'Application-generated, advisory Topic placement cards.' },
    });
    if (!agent) throw new Error('The placement application agent is unavailable.');
    return { result, ...(input.decision ? { decision: input.decision } : {}), message: store.createDocument({ kind: 'AgentMessage', spec: {
      agent_id: agent.metadata.id, title, description,
      category: 'request', severity: 'info', attention: false,
      recommended_action: 'Review the recommendation and explicitly Apply it if appropriate.',
      topics: [input.id], relations: [], dedupe_key: key, card,
    } }) };
  });
}
