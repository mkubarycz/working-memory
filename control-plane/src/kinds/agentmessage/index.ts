import { z } from 'zod';
import type { KindModule } from '../base.js';
import { Base } from '../base.js';
import { asError, asText } from '../toolResult.js';
import { AGENT_MESSAGE_KIND, agentMessageSpec, persistedAgentMessageSpec, agentMessagePatch } from './spec.js';

const guidance = 'Agent Messages preserve Markdown source. Use attention=true only for a human decision or intervention. ' +
  'Every message requires your registered agent_id: look up your name with ws-agent-read, register with ws-agent-create if needed, and remember/reuse metadata.id. ' +
  'Completion/PR notices are informational (attention=false); avoid progress chatter. Approval messages are requests for human review, ' +
  'NEVER authority or permission to execute. For one-time reminders use category=reminder, due_at in Unix seconds, and a specific recommended_action. ' +
  'Reminder attention is server-owned: due open reminders require attention; resolve stops it; reopen reactivates it if due. ' +
  'Snooze moves the deadline into the future and reopens the same reminder. Message lifecycle never changes topic lifecycle.';
const tool1InputSchema = z.object({
          id: z.string().optional(), includeDeleted: z.boolean().optional(),
          query: z.string().optional(), limit: z.number().int().positive().optional(),
          offset: z.number().int().nonnegative().optional(),
          expectedSnapshotVersion: z.number().int().nonnegative().optional(),
          category: agentMessageSpec.shape.category.optional(),
          status: z.enum(['open', 'resolved']).optional(),
          attention: z.boolean().optional(),
        }).strict();

const wsAgentMessageUpdateInputSchema = z.object({ id: z.string(), expectedResourceVersion: z.number().int(), spec: agentMessagePatch }).strict();

const tool2InputSchema = z.object({ id: z.string(), expectedResourceVersion: z.number().int(), attention: z.boolean().optional() }).strict();

const wsAgentMessageSnoozeInputSchema = z.object({
        id: z.string(), expectedResourceVersion: z.number().int(),
        due_at: agentMessageSpec.shape.due_at.unwrap(),
      }).strict();

const tool3InputSchema = z.object({ id: z.string(), expectedResourceVersion: z.number().int().optional(), restore: z.boolean().optional() }).strict();


const agentMessage: KindModule = {
  name: AGENT_MESSAGE_KIND,
  descriptor: {
    extends: Base,
    spec: persistedAgentMessageSpec,
    fts: (row) => `${JSON.stringify(Object.fromEntries([
      'category', 'status', 'severity', 'attention', 'due_at', 'recommended_action', 'decision',
      'topics', 'relations', 'agent_id', 'agent_name',
    ].map(key => [key, row.spec[key]])))}\n${row.spec.title}\n${row.spec.description}`,
  },
  registerApi(server, store) {
    server.registerTool('ws-agent-message-create', {
      title: 'Agent Message: Create', description: guidance,
      inputSchema: agentMessageSpec,
    }, async (spec) => {
      try { return asText(store.createDocument({ kind: AGENT_MESSAGE_KIND, spec })); }
      catch (error) { return asError((error as Error).message); }
    });
    for (const name of ['read', 'list']) {
      server.registerTool(`ws-agent-message-${name}`, {
        title: `Agent Message: ${name}`, description: `Read canonical messages; returns {count,messages,totalCount,nextOffset,snapshotVersion}. ` +
          `List order is immutable creation time descending, insertion sequence descending. Restart offset paging after document changes; ` +
          `pass expectedSnapshotVersion from the first response to reject stale pages. includeDeleted also lists deleted history. ${guidance}`,
        inputSchema: tool1InputSchema,
      }, async ({ id, includeDeleted, query, limit, offset = 0, expectedSnapshotVersion, category, status, attention }) => {
        const snapshotVersion = store.getResourceVersion();
        if (expectedSnapshotVersion !== undefined && expectedSnapshotVersion !== snapshotVersion) {
          return asError('AgentMessage paging snapshot changed; restart at offset 0 and use the new snapshotVersion.');
        }
        const one = id ? store.getDocument({ id, includeDeleted }) : null;
        let messages = id ? (one?.kind === AGENT_MESSAGE_KIND ? [one] : [])
          : store.listDocumentsByCreation({ kind: AGENT_MESSAGE_KIND, includeDeleted }).map(({ document }) => document);
        messages = messages.filter((doc) =>
          (category === undefined || doc.spec.category === category) &&
          (status === undefined || doc.spec.status === status) &&
          (attention === undefined || doc.spec.attention === attention) &&
          (!query || JSON.stringify(doc).toLowerCase().includes(query.toLowerCase())));
        const totalCount = messages.length;
        if (!id) messages = messages.slice(offset, limit === undefined ? undefined : offset + limit);
        const nextOffset = !id && offset + messages.length < totalCount ? offset + messages.length : null;
        return asText({ count: messages.length, messages, totalCount, nextOffset, snapshotVersion });
      });
    }
    server.registerTool('ws-agent-message-update', {
      title: 'Agent Message: Update', description: `CAS patch of a live message; deleted messages require explicit restore. ${guidance}`,
      inputSchema: wsAgentMessageUpdateInputSchema,
    }, async ({ id, expectedResourceVersion, spec }) => {
      try {
        const existing = store.getDocument({ id });
        if (existing?.kind !== AGENT_MESSAGE_KIND) throw new Error(`Unknown live AgentMessage: ${id}`);
        return asText(store.updateDocument({ id, expectedResourceVersion, spec: { ...existing.spec, ...spec } }));
      } catch (error) { return asError((error as Error).message); }
    });
    server.registerTool('ws-agent-message-acknowledge', {
      title: 'Agent Message: Acknowledge (retired)',
      description: 'Retired. Leave a message open or use ws-agent-message-resolve to close it. Never substitutes for closing a Topic.',
      inputSchema: tool2InputSchema,
    }, async () => asError('Acknowledgement is retired. Leave the message open or use ws-agent-message-resolve to close the card.'));
    for (const [name, status] of Object.entries({ resolve: 'resolved', reopen: 'open' })) {
      server.registerTool(`ws-agent-message-${name}`, {
        title: `Agent Message: ${name}`, description: guidance,
        inputSchema: tool2InputSchema,
      }, async ({ id, expectedResourceVersion, attention }) => {
        try {
          const existing = store.getDocument({ id });
          if (existing?.kind !== AGENT_MESSAGE_KIND) throw new Error(`Unknown live AgentMessage: ${id}`);
          return asText(store.updateDocument({
            id, expectedResourceVersion,
            spec: { ...existing.spec, status, attention: status === 'open' ? (attention ?? false) : false },
          }));
        } catch (error) { return asError((error as Error).message); }
      });
    }
    server.registerTool('ws-agent-message-snooze', {
      title: 'Agent Message: Snooze', description: `Reschedule a live reminder to a future deadline using CAS; never creates another message. ${guidance}`,
      inputSchema: wsAgentMessageSnoozeInputSchema,
    }, async ({ id, expectedResourceVersion, due_at }) => {
      try {
        const existing = store.getDocument({ id });
        if (existing?.kind !== AGENT_MESSAGE_KIND || existing.spec.category !== 'reminder') {
          throw new Error(`Unknown live reminder AgentMessage: ${id}`);
        }
        if (due_at <= Math.floor(Date.now() / 1000)) throw new Error('Snooze requires a future due_at deadline.');
        return asText(store.updateDocument({
          id, expectedResourceVersion, spec: { ...existing.spec, due_at, status: 'open' },
        }));
      } catch (error) { return asError((error as Error).message); }
    });
    for (const name of ['delete', 'restore']) {
      server.registerTool(`ws-agent-message-${name}`, {
        title: `Agent Message: ${name}`, description: `Explicit soft-${name} of a canonical message. ${guidance}`,
        inputSchema: tool3InputSchema,
      }, async ({ id, expectedResourceVersion, restore }) => {
        try {
          const restoring = name === 'restore' || restore === true;
          const doc = store.getDocument({ id, includeDeleted: restoring });
          if (doc?.kind !== AGENT_MESSAGE_KIND) throw new Error(`Unknown AgentMessage: ${id}`);
          return asText(restoring ? store.restoreDocument({ id }) : store.deleteDocument({ id, expectedResourceVersion }));
        } catch (error) { return asError((error as Error).message); }
      });
    }
  },
};
export default agentMessage;
