import { expect, it } from 'vitest';
import { layoutFlowStages, FLOW_NODE_WIDTH, FLOW_NODE_HEIGHT } from '../src/renderer/flowLayout';
import type { FlowStage } from '../../shared/flows';

it('arranges a shuffled pipeline by its edges without overlap or rewriting saved coordinates', () => {
  const stages: FlowStage[] = ['third', 'first', 'second'].map(id => ({
    id, name: id, runnerId: 'runner', concurrency: 1, minIntervalMs: 0, connectionId: null,
    topicTypeId: null, settings: {}, next: id === 'first' ? 'second' : id === 'second' ? 'third' : null,
    x: 0, y: 80,
  }));
  const positions = layoutFlowStages(stages);
  expect(positions.get('second')!.x).toBeGreaterThan(positions.get('first')!.x + FLOW_NODE_WIDTH);
  expect(positions.get('third')!.x).toBeGreaterThan(positions.get('second')!.x + FLOW_NODE_WIDTH);
  expect(stages.every(stage => stage.x === 0 && stage.y === 80)).toBe(true);
  const vertical = layoutFlowStages(stages, 'TB');
  expect(vertical.get('second')!.y).toBeGreaterThan(vertical.get('first')!.y + FLOW_NODE_HEIGHT);
  expect(vertical.get('third')!.y).toBeGreaterThan(vertical.get('second')!.y + FLOW_NODE_HEIGHT);
});
