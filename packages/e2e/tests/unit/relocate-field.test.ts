import { describe, expect, it } from 'vitest';
import type { SemanticNode } from '../../src/engine/surface.ts';
import { describePlacement, relocateDescriptor } from '../../src/cache/relocate.ts';
import { parentsOf } from '../../src/agent/actions.ts';
import { redactedNodes } from '../helpers/redacted.ts';

function form(labels: string[], offset = 0, extra: Partial<SemanticNode> = {}) {
  const ref = (id: string) => ({ id, revision: 'r' });
  const clickable: NonNullable<SemanticNode['states']> & { readonly clickable: boolean } = { clickable: true };
  const rows = labels.flatMap((text, i): SemanticNode[] => {
    const rect = { x: 0, y: i * 60, width: 50, height: 20 };
    return [
      { ref: ref('label' + i), text, rect: { ...rect, y: rect.y + offset }, ...extra },
      { ref: ref('input' + i), states: clickable, attributes: { class: 'select' }, rect: { ...rect, x: 70 } },
    ];
  });
  const nodes = redactedNodes([{ ref: ref('form'), role: 'form', children: rows }, ...rows]);
  return { nodes, placement: describePlacement(nodes.get('input0')!, nodes, parentsOf(nodes)) };
}

describe('form field keys', () => {
  it('uses the label across a reorder and fails closed on a missing or duplicate field', () => {
    const { placement } = form(['Email', 'Phone']);
    expect(placement).toEqual({ within: 'field:  Email' });
    const target = { domClass: 'select', ...placement };
    expect(relocateDescriptor(target, form(['Phone', 'Email']).nodes)).toEqual({ kind: 'found', id: 'input1' });
    expect(relocateDescriptor(target, form(['Phone', 'Fax']).nodes)).toMatchObject({ failure: 'target-not-found' });
    expect(relocateDescriptor(target, form(['Email', 'Email']).nodes)).toMatchObject({ failure: 'target-ambiguous' });
  });

  it('keeps prior placement on ambiguous, unlabelled, interactive, oversized or cross-row text', () => {
    const prior = { position: { index: 0, of: 2 } };
    expect(form(['Phone', 'Phone']).placement).toEqual(prior);
    expect(form(['', 'Phone']).placement).toEqual(prior);
    expect(form(['a'.repeat(80), 'Phone']).placement).toEqual(prior);
    expect(form(['Audio', 'Video'], 0, { role: 'button' }).placement).toEqual(prior);
    expect(form(['Audio', 'Video'], 25).placement).toEqual(prior);
    expect(form(['Audio']).placement).toEqual({});
    expect(relocateDescriptor({ domClass: 'select', ...prior }, form(['Phone', 'Email']).nodes))
      .toEqual({ kind: 'found', id: 'input0' });
  });

  it('accepts an explicit label beside a wrapped control without layout boxes', () => {
    const ref = (id: string) => ({ id, revision: 'r' });
    const clickable: NonNullable<SemanticNode['states']> & { readonly clickable: boolean } = { clickable: true };
    const fields = ['Audio', 'Video'].flatMap((text, i) => {
      const label = { ref: ref('l' + i), text, role: 'label' };
      const input = { ref: ref('c' + i), states: clickable, attributes: { class: 'toggle' } };
      const wrapper = { ref: ref('w' + i), children: [input] };
      return [{ ref: ref('f' + i), role: 'form', children: [label, wrapper] }, label, input, wrapper];
    });
    const nodes = redactedNodes(fields);
    expect(describePlacement(nodes.get('c0')!, nodes, parentsOf(nodes))).toEqual({ within: 'field:  Audio' });
  });
});
