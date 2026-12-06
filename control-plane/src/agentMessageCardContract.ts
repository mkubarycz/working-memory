import { z } from 'zod';
import { topicPlacementSchema, type TopicPlacement } from './topicPlacementContract.js';

export const agentMessageCardSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('standard') }).strict(),
  z.object({
    type: z.literal('placement'),
    result: topicPlacementSchema.refine(result => result.state === 'ready', 'Persist only settled placement results.'),
  }).strict(),
]);
export type AgentMessageCard = z.infer<typeof agentMessageCardSchema>;

export const placementCardRefreshInputSchema = z.object({
  id: z.string().min(1).max(256),
  expectedResourceVersion: z.number().int().nonnegative(),
  decision: z.enum(['publish', 'accept']).optional(),
  preview: topicPlacementSchema.optional(),
}).strict().refine(input => input.decision
  ? input.preview?.state === 'ready'
  : input.preview === undefined, 'Explicit placement choices require the captured, ready preview.');
export interface PlacementCardChoice {
  decision: 'publish' | 'accept';
  preview: TopicPlacement;
}

export function placementMeaning(result: TopicPlacement): string {
  const selected = result.suggestions[0];
  return JSON.stringify(selected ? {
    parent: selected.parent?.id ?? null,
    workstream: selected.workstream.id,
    parentRelationship: selected.parentRelationship,
    workstreamRelationship: selected.workstreamRelationship,
    parentConfidence: selected.parentConfidence?.level ?? null,
    workstreamConfidence: selected.workstreamConfidence?.level ?? null,
    confidence: selected.confidence.level,
    evidence: selected.evidence,
    limited: result.limited,
  } : null);
}
