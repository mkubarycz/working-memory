import { describe, expect, it, vi } from 'vitest';
import { topicDropMoves } from '../src/renderer/resourceDrag';
import {
  newWorkstreamTitleForTopic,
  transferTopicToNewWorkstream,
  planTopicTransfer,
  topicTransferRefreshTargets,
  type NewWorkstreamTransferDraft,
  type TopicTransferRequest,
} from '../src/renderer/topicTransfer';

describe('topic transfer drag planning', () => {
  it('moves by default and copies with a platform copy modifier at drop time', () => {
    const source = { id: 'parent', sourceWorkstream: 'source' };
    const event = { altKey: false, ctrlKey: false, metaKey: false };
    expect(planTopicTransfer(source, 'target', topicDropMoves(event))).toEqual({
      ...source, targetWorkstream: 'target', move: true,
    });
    for (const modifier of ['altKey', 'ctrlKey', 'metaKey'] as const) {
      expect(planTopicTransfer(source, 'target', topicDropMoves({ ...event, [modifier]: true }))).toEqual({
        ...source, targetWorkstream: 'target', move: false,
      });
    }
  });

  describe('moving to a new workstream', () => {
    it.each([
      ['Topic title', 'Topic title'],
      ['a'.repeat(109), 'a'.repeat(109)],
      ['a'.repeat(120), 'a'.repeat(109)],
      ['a'.repeat(108) + '\u{1F680}' + 'b'.repeat(10), 'a'.repeat(108)],
      ['a'.repeat(107) + '\u{1F680}' + 'b'.repeat(11), 'a'.repeat(107) + '\u{1F680}'],
    ])('names the destination from the topic without splitting a surrogate pair: %s', (title, prefix) => {
      expect(newWorkstreamTitleForTopic(title)).toBe(prefix + ' Workstream');
      expect(newWorkstreamTitleForTopic(title).length).toBeLessThanOrEqual(120);
    });

    function draft(move = true): NewWorkstreamTransferDraft {
      return { id: 'parent', sourceWorkstream: 'source', title: 'Edited workstream name', targetWorkstream: '', move };
    }

    it.each([true, false])('creates the named workstream then transfers with move=%s', async move => {
      const value = draft(move);
      const createWorkstream = vi.fn().mockResolvedValue({ id: 'new-target', title: value.title });
      const transfer = vi.fn<(request: TopicTransferRequest) => Promise<void>>().mockResolvedValue();
      await transferTopicToNewWorkstream(value, { createWorkstream }, transfer);
      expect(createWorkstream).toHaveBeenCalledExactlyOnceWith('Edited workstream name');
      expect(transfer).toHaveBeenCalledExactlyOnceWith({
        id: 'parent', sourceWorkstream: 'source', targetWorkstream: 'new-target', move,
      });
    });

    it.each([true, false])('reuses the created workstream after a failed transfer with move=%s', async move => {
      const value = draft(move);
      const createWorkstream = vi.fn().mockResolvedValue({ id: 'new-target', title: value.title });
      const transfer = vi.fn<(request: TopicTransferRequest) => Promise<void>>()
        .mockRejectedValueOnce(new Error('Backend unavailable')).mockResolvedValue();
      await expect(transferTopicToNewWorkstream(value, { createWorkstream }, transfer))
        .rejects.toThrow(`Retry to ${move ? 'move' : 'copy'} it to the same workstream.`);
      expect(value.targetWorkstream).toBe('new-target');
      await transferTopicToNewWorkstream(value, { createWorkstream }, transfer);
      expect(createWorkstream).toHaveBeenCalledTimes(1);
      expect(transfer).toHaveBeenCalledTimes(2);
    });

    it('does not move the topic when creating the workstream fails', async () => {
      const value = draft();
      const createWorkstream = vi.fn().mockRejectedValue(new Error('Backend unavailable'));
      const transfer = vi.fn<(request: TopicTransferRequest) => Promise<void>>();
      await expect(transferTopicToNewWorkstream(value, { createWorkstream }, transfer)).rejects.toThrow('Backend unavailable');
      expect(value.targetWorkstream).toBe('');
      expect(transfer).not.toHaveBeenCalled();
    });
  });

  it('rejects missing and same-workstream targets', () => {
    expect(planTopicTransfer(null, 'target', false)).toBeNull();
    expect(planTopicTransfer({ id: 'parent', sourceWorkstream: 'source' }, 'source', false)).toBeNull();
  });

  it('adds an unassigned topic tree without inventing a source workstream', () => {
    expect(planTopicTransfer({ id: 'parent', sourceWorkstream: '' }, 'target', true)).toEqual({
      id: 'parent', sourceWorkstream: '', targetWorkstream: 'target', move: true,
    });
  });

  it('refreshes open topics and both affected workstreams without touching unrelated documents', () => {
    expect(topicTransferRefreshTargets([
      { kind: 'topic', id: 'parent' },
      { kind: 'topic', id: 'child' },
      { kind: 'workstream', id: 'source' },
      { kind: 'workstream', id: 'target' },
      { kind: 'workstream', id: 'source' },
      { kind: 'workstream', id: 'selected-backlog' },
      { kind: 'workstream', id: 'unrelated' },
      { kind: 'Config', id: 'runner' },
    ], 'source', 'target', 'selected-backlog')).toEqual([
      { kind: 'topic', identifier: 'parent', key: 'topic:parent' },
      { kind: 'topic', identifier: 'child', key: 'topic:child' },
      { kind: 'workstream', identifier: 'source', key: 'workstream:source' },
      { kind: 'workstream', identifier: 'target', key: 'workstream:target' },
      { kind: 'workstream', identifier: 'selected-backlog', key: 'workstream:selected-backlog' },
    ]);
  });
});