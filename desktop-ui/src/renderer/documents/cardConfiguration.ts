import type { AgentMessageCard } from '../../../../control-plane/src/agentMessageCardContract';
import type { AgentMessageVM } from './types';
import type { TopicPlacement } from '../../../../control-plane/src/topicPlacementContract';

export type CardView = 'topic' | 'workstream' | 'history';
export interface CardTypeConfiguration {
  label: string;
  compactTitle: string | null;
  actions: 'lifecycle' | 'placement';
  primary: 'accept' | null;
  toolbarLimit: 3;
  visibleIn: readonly CardView[];
}
export const CARD_CONFIGURATION = {
  standard: { label: 'Agent message', compactTitle: null, actions: 'lifecycle', primary: null, toolbarLimit: 3, visibleIn: ['topic', 'workstream', 'history'] },
  placement: { label: 'Placement suggestion', compactTitle: 'Placement', actions: 'placement', primary: 'accept', toolbarLimit: 3, visibleIn: ['topic', 'history'] },
} as const satisfies Record<AgentMessageCard['type'], CardTypeConfiguration>;

export interface PlacementCardState {
  result: TopicPlacement | null;
  // Undefined defers to the collection; null is an authoritative absence.
  message: AgentMessageVM | null | undefined;
  loading: boolean;
  applying: boolean;
  error: string;
  notice: string;
  checksStopped: boolean;
  autoLoad: boolean;
  editable: boolean;
  saved: boolean;
  acceptDisabledReason: string;
  refresh: () => Promise<void>;
  apply: () => Promise<void>;
  report: () => void;
}
