import type { DesktopApi } from '../shared/contracts';

export interface TopicDragSource {
  id: string;
  sourceWorkstream: string;
}

export interface TopicTransferRequest extends TopicDragSource {
  targetWorkstream: string;
  move: boolean;
}

export interface NewWorkstreamTransferDraft extends TopicDragSource {
  title: string;
  targetWorkstream: string;
  move: boolean;
}

export function newWorkstreamTitleForTopic(title: string): string {
  const suffix = ' Workstream';
  const prefix = title.slice(0, 120 - suffix.length).replace(/[\uD800-\uDBFF]$/, '');
  return prefix + suffix;
}

export async function transferTopicToNewWorkstream(
  draft: NewWorkstreamTransferDraft,
  api: Pick<DesktopApi, 'createWorkstream'>,
  transfer: (request: TopicTransferRequest) => Promise<void>,
): Promise<void> {
  if (!draft.targetWorkstream) {
    const workstream = await api.createWorkstream(draft.title);
    draft.targetWorkstream = workstream.id;
    draft.title = workstream.title;
  }
  try {
    await transfer({
      id: draft.id,
      sourceWorkstream: draft.sourceWorkstream,
      targetWorkstream: draft.targetWorkstream,
      move: draft.move,
    });
  } catch (reason) {
    throw new Error(
      `Workstream "${draft.title}" was created, but the topic could not be ${draft.move ? 'moved' : 'copied'}. ` +
      `Retry to ${draft.move ? 'move' : 'copy'} it to the same workstream. ${reason instanceof Error ? reason.message : String(reason)}`,
    );
  }
}

export interface TopicTransferRefreshCandidate {
  kind: string;
  id?: string | null;
}

export interface TopicTransferRefreshTarget {
  kind: 'topic' | 'workstream';
  identifier: string;
  key: string;
}

export function planTopicTransfer(
  source: TopicDragSource | null,
  targetWorkstream: string,
  move: boolean,
): TopicTransferRequest | null {
  if (!source?.id || !targetWorkstream || source.sourceWorkstream === targetWorkstream) {
    return null;
  }
  return { id: source.id, sourceWorkstream: source.sourceWorkstream, targetWorkstream, move };
}

export function topicTransferRefreshTargets(
  documents: TopicTransferRefreshCandidate[],
  sourceWorkstream: string,
  targetWorkstream: string,
  selectedPinnedWorkstream?: string,
): TopicTransferRefreshTarget[] {
  const targets: TopicTransferRefreshTarget[] = [];
  const seen = new Set<string>();
  for (const document of documents) {
    if (!document.id) continue;
    const key = `${document.kind}:${document.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (document.kind === 'topic') {
      targets.push({ kind: 'topic', identifier: document.id, key: `topic:${document.id}` });
      continue;
    }
    if (document.kind === 'workstream' &&
      (document.id === sourceWorkstream || document.id === targetWorkstream || document.id === selectedPinnedWorkstream)) {
      targets.push({ kind: 'workstream', identifier: document.id, key: `workstream:${document.id}` });
    }
  }
  return targets;
}
