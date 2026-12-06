import { describe, expect, it, vi } from 'vitest';
import {
  parseWorkstreamExpansion,
  setNodeAndChildrenExpanded,
  setSubtreeExpanded,
  type ExpandableTreeNode,
} from '../src/renderer/treeExpansion';

describe('parseWorkstreamExpansion', () => {
  it('keeps explicit expanded and collapsed choices, ignoring invalid entries', () => {
    expect(parseWorkstreamExpansion('{"open":true,"closed":false,"invalid":"false"}'))
      .toEqual({ open: true, closed: false });
    expect(parseWorkstreamExpansion(null)).toEqual({});
  });

  it('reports corrupt preferences and falls back to default expansion', () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const value of ['{', 'null', '[]', 'false']) {
        expect(parseWorkstreamExpansion(value)).toEqual({});
      }
      expect(warning).toHaveBeenCalledTimes(4);
    } finally {
      warning.mockRestore();
    }
  });
});

const tree: ExpandableTreeNode = {
  id: 'workstream',
  children: [
    {
      id: 'topics-group',
      children: [
        {
          id: 'parent-topic',
          children: [{ id: 'child-topic', children: [{ id: 'leaf-topic' }] }],
        },
      ],
    },
  ],
};

describe('setSubtreeExpanded', () => {
  it('expands every descendant of a workstream', () => {
    const expanded = new Set<string>();

    setSubtreeExpanded(expanded, tree, true);

    expect([...expanded]).toEqual([
      'workstream',
      'topics-group',
      'parent-topic',
      'child-topic',
      'leaf-topic',
    ]);
  });

  it('collapses the entire subtree without disturbing unrelated state', () => {
    const expanded = new Set(['other', 'workstream', 'topics-group', 'parent-topic', 'child-topic']);

    setSubtreeExpanded(expanded, tree, false);

    expect([...expanded]).toEqual(['other']);
  });
});

describe('setNodeAndChildrenExpanded', () => {
  it('opens a workstream and its Topics group without expanding nested topic branches', () => {
    const expanded = new Set(['other']);

    setNodeAndChildrenExpanded(expanded, tree);

    expect([...expanded]).toEqual(['other', 'workstream', 'topics-group']);
  });
});