import dagre from '@dagrejs/dagre';
import type { FlowStage } from '../../../shared/flows';

export const FLOW_NODE_WIDTH = 160;
export const FLOW_NODE_HEIGHT = 84;

export function layoutFlowStages(stages: FlowStage[], direction: 'LR' | 'TB' = 'LR'): Map<string, { x: number; y: number }> {
  const graph = new dagre.graphlib.Graph();
  graph.setGraph({ rankdir: direction, ranksep: 24, nodesep: 24, marginx: 12, marginy: 12 });
  graph.setDefaultEdgeLabel(() => ({}));
  for (const stage of stages) graph.setNode(stage.id, { width: FLOW_NODE_WIDTH, height: FLOW_NODE_HEIGHT });
  for (const stage of stages) if (stage.next) graph.setEdge(stage.id, stage.next);
  dagre.layout(graph);
  return new Map(stages.map(stage => {
    const node = graph.node(stage.id);
    return [stage.id, { x: node.x - FLOW_NODE_WIDTH / 2, y: node.y - FLOW_NODE_HEIGHT / 2 }];
  }));
}
