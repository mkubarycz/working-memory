export interface ExpandableTreeNode {
  id: string;
  children?: readonly ExpandableTreeNode[];
}

export function parseWorkstreamExpansion(value: string | null): Record<string, boolean> {
  if (!value) return {};
  try {
    const candidate: unknown = JSON.parse(value);
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      console.warn('Invalid saved workstream expansion preferences.');
      return {};
    }
    return Object.fromEntries(
      Object.entries(candidate).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean'),
    );
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    console.warn('Unable to read saved workstream expansion preferences:', error);
    return {};
  }
}

export function setNodeAndChildrenExpanded(
  expanded: Set<string>,
  node: ExpandableTreeNode,
): void {
  expanded.add(node.id);
  for (const child of node.children ?? []) expanded.add(child.id);
}

export function setSubtreeExpanded(
  expanded: Set<string>,
  node: ExpandableTreeNode,
  isExpanded: boolean,
): void {
  if (isExpanded) {
    expanded.add(node.id);
  } else {
    expanded.delete(node.id);
  }

  for (const child of node.children ?? []) {
    setSubtreeExpanded(expanded, child, isExpanded);
  }
}