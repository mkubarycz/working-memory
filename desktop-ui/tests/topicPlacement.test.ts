import { describe, expect, it } from 'vitest';
import { compile } from 'svelte/compiler';
import { readFileSync } from 'node:fs';
import { placementApplyInput, placementBugContext } from '../src/renderer/documents/topicPlacementActions';
import type { TopicPlacement } from '../../control-plane/src/topicPlacementContract';
import { topicPlacementSchema } from '../../control-plane/src/topicPlacementContract';

const result: TopicPlacement = {
  state: 'ready', sourceVersion: 3, limited: false,
  suggestions: [{
    parent: { id: 'parent', title: 'Parent', resourceVersion: 5 },
    workstream: { id: 'ws', title: 'Workstream', resourceVersion: 7 },
    similarity: 0.8, confidence: { level: 'high', reason: 'Supporting evidence' },
    parentConfidence: { level: 'high', reason: 'Strong parent content evidence' },
    workstreamConfidence: { level: 'low', reason: 'Weak workstream content evidence' },
    parentRelationship: 'proposed', workstreamRelationship: 'proposed',
    excerpt: 'Embedding evidence', evidence: 'parent-membership',
  }],
};
describe('topic placement UI actions', () => {
  it('passes captured versions instead of silently applying a newer selection', () => {
    expect(placementApplyInput('topic', result, result.suggestions[0])).toEqual({
      id: 'topic', expectedResourceVersion: 3,
      parent: { id: 'parent', resourceVersion: 5 }, workstream: { id: 'ws', resourceVersion: 7 },
    });
  });
  it('captures the selected suggestion and failed-apply context through existing search reporting', () => {
    const report = placementBugContext({ id: 'topic', title: 'Topic', resourceVersion: 3 },
      result, result.suggestions[0], 'Conflict: parent changed', false);
    expect(report.trace[0]).toMatchObject({ status: 'error', error: 'Conflict: parent changed',
      arguments: { selectedSuggestion: result.suggestions[0], result } });
    expect(report.context?.document).toEqual({ id: 'topic', title: 'Topic', kind: 'Topic' });
    expect(report.supportingEvidence).toContain('Suggested parent: Parent');
    expect(report.supportingEvidence).toContain('Suggested workstream: Workstream');
    expect(report.supportingEvidence).toContain('Parent confidence: high - Strong parent content evidence');
    expect(report.supportingEvidence).toContain('Workstream confidence: low - Weak workstream content evidence');
    expect(report.supportingEvidence).toContain('Supporting evidence');
    expect(report.supportingEvidence).toContain('Evidence: parent belongs to this workstream.');
    expect(report.supportingEvidence).toContain('Embedding evidence');
    expect(placementBugContext({ id: 'topic', title: 'Topic', resourceVersion: 3 }, null, null, '', true).loading).toBe(true);
  });
  it('preserves structural evidence without relabeling neighbor similarity as parent similarity', () => {
    const selected = { ...result.suggestions[0], similarity: 0.1,
      confidence: { level: 'medium' as const, reason: 'Authored neighborhood support: 2 of 2 similar organized topics. Not a probability.' } };
    const report = placementBugContext({ id: 'topic', title: 'Topic', resourceVersion: 3 }, result, selected, '', false);
    expect(report.supportingEvidence).toContain('Parent similarity: 0.10');
    expect(report.supportingEvidence).toContain(selected.confidence.reason);
    expect(report.trace[0].arguments).toMatchObject({ selectedSuggestion: selected });
  });
  it('explains a workstream-only recommendation and limited indexing without inventing a parent', () => {
    const selected = { ...result.suggestions[0], parent: null, parentConfidence: null, parentRelationship: null };
    const report = placementBugContext({ id: 'topic', title: 'Topic', resourceVersion: 3 },
      { ...result, limited: true }, selected, '', false);
    expect(report.supportingEvidence).toContain('Suggested parent: No new parent recommended');
    expect(report.supportingEvidence).not.toContain('Parent confidence:');
    expect(report.supportingEvidence).toContain('Only the first 32,000 body characters were indexed.');
  });
  it('marks legacy independent confidence unavailable rather than copying the joint confidence', () => {
    const { parentConfidence, workstreamConfidence, parentRelationship, workstreamRelationship, ...legacy } = result.suggestions[0];
    const compatible = topicPlacementSchema.parse({ ...result, suggestions: [legacy] });
    expect(compatible.suggestions[0]).toMatchObject({ parentConfidence: null, workstreamConfidence: null,
      parentRelationship: null, workstreamRelationship: null,
      confidence: result.suggestions[0].confidence });
    const report = placementBugContext({ id: 'topic', title: 'Topic', resourceVersion: 3 },
      compatible, compatible.suggestions[0], '', false);
    expect(report.supportingEvidence).toContain('Parent confidence: unavailable from this backend');
    expect(report.supportingEvidence).toContain('Workstream confidence: unavailable from this backend');
  });
  it.each(['parent', 'workstream'] as const)('reports a current %s as authored rather than uncertain evidence, while retaining CAS references', relation => {
    const selected = { ...result.suggestions[0],
      ...(relation === 'parent' ? { parentRelationship: 'current' as const, parentConfidence: null }
        : { workstreamRelationship: 'current' as const, workstreamConfidence: null }) };
    const report = placementBugContext({ id: 'topic', title: 'Topic', resourceVersion: 3 }, result, selected, '', false);
    const label = relation === 'parent' ? 'Parent' : 'Workstream';
    expect(report.supportingEvidence).toContain(`${label} relationship: Current - already authored`);
    expect(report.supportingEvidence).not.toContain(`${label} confidence:`);
    expect(placementApplyInput('topic', result, selected)).toEqual(placementApplyInput('topic', result, result.suggestions[0]));
  });
  it('compiles the production placement component with explicit selection/apply and shared reporting', () => {
    const source = readFileSync(new URL('../src/renderer/documents/TopicPlacement.svelte', import.meta.url), 'utf8');
    expect(() => compile(source, { filename: 'TopicPlacement.svelte', generate: 'client' })).not.toThrow();
  });
});
