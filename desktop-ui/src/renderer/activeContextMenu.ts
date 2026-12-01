import type { PanelAction } from '../../../shared/panelData';
import type { DocumentVM } from './documents/types';
import { toIpcPayload } from '../preload/ipcPayload';

export interface ActiveMoveTarget {
  id: string;
  title: string;
}

export type ActiveContextMenuItem =
  | {
      kind: 'create-child';
      title: 'Add Child...';
      icon: 'add';
      enabled: boolean;
      topic: string;
    }
  | {
      kind: 'focus';
      title: string;
      icon: 'pin' | 'pinned';
      enabled: boolean;
      topic: string;
    }
  | {
      kind: 'action';
      title: string;
      icon: string;
      enabled: boolean;
      action: PanelAction;
    }
  | {
      kind: 'move' | 'copy';
      title: 'Move to...' | 'Copy to...';
      icon: 'arrow-swap' | 'copy';
      enabled: boolean;
      topic: string;
      targets: ActiveMoveTarget[];
    };

export function topicIdFromOpenUri(openUri: string): string {
  try {
    const segment = new URL(openUri).pathname.split('/').at(-1) ?? '';
    return decodeURIComponent(segment.replace(/\.working-memory$/, ''));
  } catch {
    return '';
  }
}

export function activeContextMenuItems(
  actions: PanelAction[] = [],
  topic?: {
    topic: string;
    focused: boolean;
    sourceWorkstream: string;
    moveTargets: ActiveMoveTarget[];
    editable?: boolean;
  },
): ActiveContextMenuItem[] {
  const items: ActiveContextMenuItem[] = [];
  if (topic) {
    items.push({
      kind: 'create-child',
      title: 'Add Child...',
      icon: 'add',
      enabled: topic.editable !== false && Boolean(topic.topic) && Boolean(topic.sourceWorkstream),
      topic: topic.topic,
    });
    items.push({
      kind: 'focus',
      title: topic.focused ? 'Remove from Focus' : 'Add to Focus',
      icon: topic.focused ? 'pinned' : 'pin',
      enabled: topic.editable !== false && Boolean(topic.topic) && Boolean(topic.sourceWorkstream),
      topic: topic.topic,
    });
    const targets = topic.moveTargets.filter((target, index, all) =>
      target.id && target.id !== topic.sourceWorkstream && all.findIndex(item => item.id === target.id) === index);
    items.push({
      kind: 'move',
      title: 'Move to...',
      icon: 'arrow-swap',
      enabled: topic.editable !== false && Boolean(topic.topic),
      topic: topic.topic,
      targets,
    });
    items.push({
      kind: 'copy',
      title: 'Copy to...',
      icon: 'copy',
      enabled: topic.editable !== false && Boolean(topic.topic),
      topic: topic.topic,
      targets,
    });
  }
  return items.concat(actions.filter((action) => action.command !== 'workingMemory.topic.addToWorkstream').map((action) => ({
    kind: 'action' as const,
    title: action.title,
    icon: action.icon || 'arrow-swap',
    enabled: action.enabled !== false
      && topic?.editable !== false
      && !(topic && !topic.sourceWorkstream && action.command === 'workingMemory.topic.removeFromWorkstream'),
    action,
  })));
}

export interface RowContextMenu {
  x: number;
  y: number;
  workstream: string;
  items: ActiveContextMenuItem[];
}

export function invokeActiveAction(
  invokeAction: (workstream: string, command: string, args: unknown[]) => Promise<DocumentVM>,
  workstream: string,
  action: PanelAction,
): Promise<DocumentVM> {
  return invokeAction(workstream, action.command, toIpcPayload(action.args ?? []));
}