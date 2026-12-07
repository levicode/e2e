/** Anchors: the step's delta as relocatable descriptors, both what appeared and what vanished. */

import { describe, expect, it } from 'vitest';
import { deltaEvidenced, deltaMismatch, describeDelta, describeDeltaFromTruncatedStart } from '../../src/cache/anchors.ts';
import { templateValueMatcher } from '../../src/cache/template.ts';
import { MAX_TRACE_ANCHORS } from '../../src/cache/trace.ts';
import type { RedactedNode } from '../../src/agent/observation.ts';
import type { SemanticNode } from '../../src/engine/surface.ts';
import { createRedactor } from '../../src/internal/redact.ts';
import { redactedNodes } from '../helpers/redacted.ts';

function nodes(list: SemanticNode[]): ReadonlyMap<string, RedactedNode> {
  return redactedNodes(list);
}

function node(id: string, fields: Omit<SemanticNode, 'ref'>): SemanticNode {
  return { ref: { id, revision: 'r' }, ...fields };
}

const appeared = (start: ReadonlyMap<string, RedactedNode>, end: ReadonlyMap<string, RedactedNode>) => describeDelta(start, end, false).appeared;
const none = nodes([]);

const heading = node('h', { role: 'heading', name: 'Playbooks' });
const emptyMarker = node('m0', { role: 'status', name: 'Marker', text: 'empty' });
const savedMarker = node('m1', { role: 'status', name: 'Marker', text: 'saved' });
const row = node('r', { role: 'link', name: 'PB-Twin-Alpha', selector: 'a[href="/pb/1"]' });
const toast = node('t', { text: 'Playbook saved' });

describe('describeDeltaFromTruncatedStart', () => {
  const target = { role: 'textbox', name: 'Item ID' };
  const input = node('i', target);
  const oldRows = Array.from({ length: MAX_TRACE_ANCHORS + 2 }, (_, i) => node(`old${i}`, { role: 'listitem', name: `Old row ${i}` }));
  const newRows = Array.from({ length: MAX_TRACE_ANCHORS + 2 }, (_, i) => node(`new${i}`, { role: 'listitem', name: `New row ${i}` }));

  it('keeps announcements, changed controls, and encoded result values ahead of unrelated rows', () => {
    const start = nodes([...oldRows, input, emptyMarker]);
    const end = nodes([
      ...newRows,
      node('filled', { ...target, value: 'item 12' }),
      node('result', { role: 'link', name: 'Result item%2012' }),
      savedMarker,
    ]);
    const delta = describeDeltaFromTruncatedStart(start, end, { targets: [target] }, templateValueMatcher([{ pointer: '/id', value: 'item 12' }]));
    expect(delta?.appeared).toHaveLength(MAX_TRACE_ANCHORS);
    expect(delta?.gone).toHaveLength(MAX_TRACE_ANCHORS);
    expect(delta?.appeared.slice(0, 3)).toEqual([
      { role: 'status', name: 'Marker', text: 'saved' },
      { ...target, value: 'item 12' },
      { role: 'link', name: 'Result item%2012' },
    ]);
    expect(delta?.gone.slice(0, 2)).toEqual([{ role: 'status', name: 'Marker', text: 'empty' }, target]);
  });

  it('prefers result leaves and stable descriptors while retaining a bare template ID and the input echo', () => {
    const id = '1234';
    const bareId = node('bare', { role: 'cell', name: id });
    const timedResult = node('timed', { role: 'link', name: `Item ${id} at 12:34` });
    const namedResult = node('named', { role: 'link', name: `Item ${id}` });
    const filled = node('filled', { ...target, value: id });
    const timedRows = Array.from({ length: MAX_TRACE_ANCHORS }, (_, index) => {
      const cell = node(`cell${index}`, { role: 'cell', name: id });
      return node(`row${index}`, { role: 'row', name: `Item ${id} at 12:34, row ${index}`, children: [cell] });
    });
    const plainRow = node('plain', { role: 'row', name: `Item ${id} details`, children: [namedResult] });
    const end = nodes([...timedRows, timedResult, bareId, filled, plainRow, namedResult]);

    const delta = describeDeltaFromTruncatedStart(nodes([input]), end, { targets: [target] }, templateValueMatcher([{ pointer: '/id', value: id }]));
    expect(delta?.appeared.slice(0, 5)).toEqual([
      { ...target, value: id },
      { role: 'link', name: `Item ${id}` },
      { role: 'row', name: `Item ${id} details` },
      { role: 'link', name: `Item ${id} at 12:34` },
      { role: 'cell', name: id },
    ]);
  });

  it('accepts a changed input only when the complete end proves a separate removal', () => {
    const end = nodes([node('filled', { ...target, value: '42' }), ...newRows]);
    const withoutTemplates = templateValueMatcher([]);
    expect(describeDeltaFromTruncatedStart(nodes([input]), end, { targets: [target] }, withoutTemplates)).toBeUndefined();
    expect(describeDeltaFromTruncatedStart(nodes([input, oldRows[0]!]), end, { targets: [target] }, withoutTemplates)?.gone)
      .toEqual([target, { role: 'listitem', name: 'Old row 0' }]);
  });
});

describe('describeDelta', () => {
  it('keeps what appeared and what vanished, compared by descriptor rather than by id', () => {
    const start = nodes([heading, emptyMarker]);
    const end = nodes([
      // Same heading, freshly minted id: not a delta.
      node('h2', { role: 'heading', name: 'Playbooks' }),
      savedMarker,
      row,
      toast,
    ]);
    expect(describeDelta(start, end, false)).toEqual({
      appeared: [
        { role: 'status', name: 'Marker', text: 'saved' },
        { role: 'link', name: 'PB-Twin-Alpha' },
        { text: 'Playbook saved' },
      ],
      gone: [{ role: 'status', name: 'Marker', text: 'empty' }],
    });
  });

  it('ranks destination controls and headings before plain text banners', () => {
    const banner = Array.from({ length: MAX_TRACE_ANCHORS }, (_, i) => node('n' + i, { text: 'Notice ' + i }));
    const roles = ['button', 'textbox', 'searchbox', 'heading', 'tab', 'link', 'combobox', 'navigation'];
    const controls = roles.map((role) => node(role, { role, name: role, children: [toast] }));
    const end = nodes([...banner, ...controls]);
    expect(describeDelta(none, end, true).appeared.map(anchor => anchor.role)).toEqual(roles);
    expect(describeDelta(none, end, false).appeared).toEqual(banner.map(({ text }) => ({ text })));
  });

  it('checks the departing click and destination landmarks across changes to a shared shell', () => {
    const save = { role: 'button', name: 'Save changes' };
    const shared = node('shared', { text: 'All items' });
    const notice = node('notice', { role: 'link', name: 'View storage notice' });
    const bannerAction = node('banner-action', { role: 'button', name: 'Review plan' });
    const banner = node('banner', { role: 'banner', name: 'Account information', children: [bannerAction] });
    const create = node('create', { role: 'button', name: 'New playbook' });
    const earlier = nodes([shared, node('submit', save)]);
    const notices = Array.from({ length: MAX_TRACE_ANCHORS }, (_, i) => node('link' + i, { role: 'link', name: 'Activity ' + i }));
    const first = nodes([...notices, notice, banner, bannerAction, heading, create]);
    const delta = describeDelta(earlier, first, true, { targets: [save], clicks: [save] });
    expect(delta).toEqual({
      appeared: [{ role: 'heading', name: 'Playbooks' }, { role: 'button', name: 'New playbook' }],
      gone: [save],
    });
    const recorded = { endAnchors: delta.appeared, goneAnchors: delta.gone };
    const next = nodes([shared, heading, create]);
    expect(deltaMismatch(recorded, next, earlier)).toBeUndefined();
    expect(deltaMismatch(recorded, nodes([shared, create]), earlier)?.missing).toContainEqual({ role: 'heading', name: 'Playbooks' });
    expect(deltaMismatch(recorded, nodes([heading, create, node('submit', save)]), earlier)?.present).toEqual([save]);
    const error = node('error', { role: 'alert', text: 'Save failed' });
    expect(deltaMismatch(recorded, nodes([shared, heading, create, error]), earlier)?.unrecordedAlerts).toHaveLength(1);
    const alertBanner = node('notice-area', { role: 'banner', children: [error] });
    expect(describeDelta(earlier, nodes([alertBanner, error, heading]), true, { targets: [save], clicks: [save] }).appeared)
      .toEqual([{ role: 'alert', text: 'Save failed' }, { role: 'heading', name: 'Playbooks' }]);
  });

  it('keeps a recorded alert and a text-only destination when a clicked route has no stable landmark', () => {
    const open = { role: 'link', name: 'Open result' };
    const earlier = nodes([node('open', open), node('shell', { text: 'Workspaces' })]);
    const message = node('message', { text: 'Document archived' });
    const alert = node('alert', { role: 'alert', text: 'Review required' });
    const end = nodes([message, alert]);
    const delta = describeDelta(earlier, end, true, { targets: [open], clicks: [open] });
    expect(delta).toEqual({ appeared: [{ role: 'alert', text: 'Review required' }, { text: 'Document archived' }], gone: [open] });
    expect(deltaMismatch({ endAnchors: delta.appeared }, nodes([message]), earlier)?.missing).toContainEqual({ role: 'alert', text: 'Review required' });
  });

  it('filters removed rows only with a parameterized input and a witnessed outcome', () => {
    const field = { role: 'searchbox', name: 'Filter' };
    const initial = node('field', field);
    const previous = node('old', { text: 'Previous item' });
    const dialog = node('picker', { role: 'dialog', name: 'Picker' });
    const option = node('pick', { role: 'option', name: 'Default' });
    const start = nodes([previous, dialog, option, initial, emptyMarker]);
    const hasTemplateValue = templateValueMatcher([{ pointer: '/term', value: 'Maple' }]);
    const filter = { targets: [field], templateInput: hasTemplateValue };
    const end = nodes([node('field', { ...field, value: 'Maple' }), node('hit', { text: 'Found Maple' })]);
    expect(describeDelta(start, end, false, filter).gone).toEqual([
      { role: 'status', name: 'Marker', text: 'empty' }, field, { role: 'dialog', name: 'Picker' }, { role: 'option', name: 'Default' },
    ]);
    expect(describeDelta(start, end, false, { targets: [field] }).gone).toContainEqual({ text: 'Previous item' });
    expect(describeDelta(nodes([previous]), none, false, filter).gone).toEqual([{ text: 'Previous item' }]);
    const partial = nodes([initial, previous]);
    expect(describeDeltaFromTruncatedStart(partial, end, filter, hasTemplateValue)?.gone).toEqual([field]);
    expect(describeDeltaFromTruncatedStart(partial, nodes([node('field', { ...field, value: 'Maple' })]), filter, hasTemplateValue)).toBeUndefined();
  });

  it('checks a filtered option, its closed filter and a separate result across changes to other rows', () => {
    const target = { text: 'Quinn' };
    const filter = { role: 'searchbox', name: 'Owners', value: 'Quinn' };
    const choice = node('label', target);
    const option = node('option', { role: 'listitem', name: 'Quinn', children: [choice] });
    const old = node('old', { text: 'Earlier document' });
    const start = nodes([node('filter', filter), option, choice, old]);
    const selected = node('selected', { text: 'Quinn' });
    const expected = node('new', { text: 'Runbook' });
    const extra = node('extra', { text: 'Catalog note' });
    const end = nodes([selected, extra, expected]);
    const actions = { targets: [target], clicks: [target], optionParams: [{ pointer: '/owner', value: 'Quinn' }, { pointer: '/document', value: 'Runbook' }] };
    const delta = describeDelta(start, end, false, actions);
    const recorded = { endAnchors: delta.appeared, goneAnchors: delta.gone };
    expect(delta.appeared).toContainEqual(target);
    expect(delta.appeared).toContainEqual({ text: 'Runbook' });
    expect(delta.gone).toContainEqual({ role: 'listitem', name: 'Quinn' });
    expect(deltaMismatch(recorded, nodes([old, selected, expected]), start)).toBeUndefined();
    expect(deltaMismatch(recorded, nodes([node('other', { text: 'Morgan' }), expected]), start)?.missing).toContainEqual(target);
    expect(deltaMismatch(recorded, nodes([selected, extra]), start)?.missing).toContainEqual({ text: 'Runbook' });
    for (const value of ['Quinn', '', 'Morgan']) {
      expect(deltaMismatch(recorded, nodes([selected, expected, node('filter', { ...filter, value })]), start)?.present).toHaveLength(1);
    }
    const error = node('error', { role: 'alert', text: 'Selection rejected' });
    expect(deltaMismatch(recorded, nodes([selected, expected, error]), start)?.unrecordedAlerts).toHaveLength(1);
    const withError = nodes([node('filter', filter), option, choice, old, error]);
    const dismissed = describeDelta(withError, end, false, actions);
    expect(deltaMismatch({ goneAnchors: dismissed.gone }, nodes([selected, expected, error]), withError)?.present)
      .toContainEqual({ role: 'alert', text: 'Selection rejected' });
    // A different click, an open filter or a missing result must keep the conservative delta.
    const wrong = node('outside', { text: 'Apply' });
    const otherClick = { targets: [{ text: 'Apply' }], clicks: [{ text: 'Apply' }], optionParams: actions.optionParams };
    expect(describeDelta(nodes([node('filter', filter), option, choice, old, wrong]), end, false, otherClick).gone).toContainEqual({ text: 'Earlier document' });
    const unrelated = node('link', { role: 'link', name: 'Quinn' });
    const link = { role: 'link', name: 'Quinn' };
    expect(describeDelta(nodes([node('filter', filter), option, choice, old, unrelated]), end, false, { ...actions, targets: [link], clicks: [link] }).gone)
      .toContainEqual({ text: 'Earlier document' });
    expect(describeDelta(start, nodes([selected, expected, node('filter', { ...filter, value: '' })]), false, actions).gone).toContainEqual({ text: 'Earlier document' });
    expect(describeDelta(start, nodes([selected, extra]), false, actions).gone).toContainEqual({ text: 'Earlier document' });
  });

  it('keeps announced outcomes and changed control states on dismissal and rejects unexpected alerts', () => {
    const button = { role: 'button', name: 'Apply' };
    const toggle = { role: 'switch', name: 'Enabled' };
    const start = nodes([node('apply', button), node('switch', toggle), node('old', { role: 'alert', name: 'Pending' })]);
    const end = nodes([toast, node('switch', { ...toggle, states: { checked: true } }), node('ok', { role: 'alert', name: 'Accepted' })]);
    const delta = describeDelta(start, end, false, { targets: [button], clicks: [button] });
    expect(delta.appeared).toEqual([{ role: 'alert', name: 'Accepted' }, { ...toggle, states: ['checked'] }]);
    const trace = { endAnchors: delta.appeared, goneAnchors: delta.gone };
    expect(deltaMismatch(trace, end, start)).toBeUndefined();
    expect(deltaMismatch(trace, nodes([node('switch', toggle), node('other', { role: 'alert', name: 'Rejected' })]), start))
      .toMatchObject({ missing: delta.appeared, unrecordedAlerts: [{ role: 'alert', name: 'Rejected' }] });
    const mixed = describeDelta(start, end, false, { targets: [button] });
    expect(mixed.appeared).toContainEqual({ text: 'Playbook saved' });
    const pressed = nodes([toast, node('apply', { ...button, states: { pressed: true } })]);
    expect(describeDelta(start, pressed, false, { targets: [button], clicks: [button] }).appeared).toContainEqual({ text: 'Playbook saved' });
  });

  it.each([undefined, 'dialog', 'alertdialog'])('keeps dismissal evidence after a full page of disappearing nodes (%s)', (role) => {
    const apply = { role: 'button', name: 'Apply' };
    const container = role === undefined ? [] : [node('dialog', { role, name: 'Options' })];
    const options = Array.from({ length: MAX_TRACE_ANCHORS + 1 }, (_, index) =>
      node('item-' + index, { role: 'status', text: 'Option ' + index }));
    const start = nodes([...options, ...container, node('apply', apply)]);
    const end = nodes([node('summary', { text: 'Selected Maple' })]);
    const delta = describeDelta(start, end, false, { targets: [apply], clicks: [apply] });
    expect(delta.gone).toHaveLength(MAX_TRACE_ANCHORS);
    expect(delta.gone).toContainEqual(apply);
    if (role !== undefined) expect(delta.gone).toContainEqual({ role, name: 'Options' });
    expect(delta.appeared).toEqual([]);
    const trace = { endAnchors: delta.appeared, goneAnchors: delta.gone };
    expect(deltaMismatch(trace, nodes([node('summary', { text: 'Selected Oak' })]), start)).toBeUndefined();
    expect(deltaMismatch(trace, nodes([node('apply', apply)]), start)?.present).toContainEqual(apply);
  });

  it('can witness a dismissed dialog while its trigger remains on screen', () => {
    const trigger = { role: 'link', name: 'Back' };
    const control = node('back', trigger);
    const dialog = { role: 'dialog', name: 'Choose' };
    const before = nodes([control, node('dialog', dialog)]);
    const delta = describeDelta(before, nodes([control, toast]), false, { targets: [trigger], clicks: [trigger] });
    expect(delta).toEqual({ appeared: [], gone: [dialog] });
    const trace = { endAnchors: delta.appeared, goneAnchors: delta.gone };
    expect(deltaEvidenced(trace, before, [trigger])).toBe(true);
    expect(deltaEvidenced(trace, nodes([control]), [trigger])).toBe(false);
    expect(deltaMismatch(trace, before, before)?.present).toEqual([dialog]);
  });

  it('records a removal as what vanished, so a delete has something to check', () => {
    const itemA = node('a', { role: 'listitem', name: 'Item A' });
    const itemB = node('b', { role: 'listitem', name: 'Item B' });
    expect(describeDelta(nodes([heading, itemA, itemB]), nodes([heading, itemB]), false)).toEqual({
      appeared: [],
      gone: [{ role: 'listitem', name: 'Item A' }],
    });
  });

  it('records the states a step set on a control it left on screen', () => {
    const off = node('s1', { role: 'switch', name: 'Email notifications', states: { checked: false, focused: false } });
    const on = node('s2', { role: 'switch', name: 'Email notifications', states: { checked: true, focused: true } });
    // Focus is where the pointer went, not what the step did.
    expect(describeDelta(nodes([heading, off]), nodes([heading, on]), false)).toEqual({
      appeared: [{ role: 'switch', name: 'Email notifications', states: ['checked'] }],
      gone: [{ role: 'switch', name: 'Email notifications' }],
    });
  });

  it('strips the structural selector and drops nodes nothing could relocate', () => {
    const end = nodes([
      row,
      node('icon', { role: 'button', selector: 'tr:nth-child(3) button' }),
      node('blank', { role: 'generic' }),
    ]);
    const anchors = appeared(none, end);
    expect(anchors).toEqual([{ role: 'link', name: 'PB-Twin-Alpha' }]);
    expect(JSON.stringify(anchors)).not.toContain('selector');
  });

  it('deduplicates repeated descriptors and caps each side at the anchor limit in document order', () => {
    const list = Array.from({ length: MAX_TRACE_ANCHORS + 4 }, (_, index) => node(`n${index}`, { role: 'listitem', text: `Row ${index}` }));
    const end = nodes([...list, node('dup', { role: 'listitem', text: 'Row 0' })]);
    const delta = describeDelta(none, end, false);
    expect(delta.appeared).toHaveLength(MAX_TRACE_ANCHORS);
    expect(delta.appeared[0]).toEqual({ role: 'listitem', text: 'Row 0' });
    expect(delta.appeared.at(-1)).toEqual({ role: 'listitem', text: `Row ${MAX_TRACE_ANCHORS - 1}` });
    expect(describeDelta(end, none, false).gone).toEqual(delta.appeared);
  });

  it('records the value a step typed into a field, redacted, and never a secure field\'s', () => {
    const redact = createRedactor(new Map([['token', 'tok_9f8e7d6c5b4a3210']]));
    const empty = node('e0', { role: 'textbox', name: 'Email' });
    const typed = node('e1', { role: 'textbox', name: 'Email', value: 'ada@example.test' });
    const leaked = node('k1', { role: 'textbox', name: 'Key', value: 'tok_9f8e7d6c5b4a3210' });
    const end = redactedNodes([typed, leaked], { redact, redactCut: redact });
    expect(describeDelta(nodes([empty]), end, false)).toEqual({
      appeared: [
        { role: 'textbox', name: 'Email', value: 'ada@example.test' },
        { role: 'textbox', name: 'Key', value: '<secret:token>' },
      ],
      gone: [{ role: 'textbox', name: 'Email' }],
    });
  });

  it('never carries a secure value or secret plaintext', () => {
    const redact = createRedactor(new Map([['password', 'hunter2']]));
    const end = redactedNodes(
      [
        node('pw', { role: 'textbox', name: 'Password', value: 'hunter2', states: { secure: true } }),
        node('echo', { text: 'you typed hunter2' }),
      ],
      { redact, redactCut: redact },
    );
    const anchors = describeDelta(none, end, false).appeared;
    expect(JSON.stringify(anchors)).not.toContain('hunter2');
    expect(anchors).toEqual([
      { role: 'textbox', name: 'Password' },
      { text: 'you typed <secret:password>' },
    ]);
  });

  it('puts announcements first, then leaves, then containers, which only repeat their children', () => {
    // Ten list items, each a container over one text leaf, plus a status line
    // after the list: 21 new descriptors for a cap of 8. The observation index
    // holds parents and children alike, in document order.
    const flattened: SemanticNode[] = [];
    for (let index = 0; index < 10; index += 1) {
      const label = node(`t${index}`, { text: `Todo ${index}` });
      flattened.push(node(`li${index}`, { role: 'listitem', name: `Todo ${index}Delete Todo ${index}`, children: [label] }), label);
    }
    flattened.push(node('status', { role: 'status', text: 'Report ready' }));
    const anchors = appeared(none, nodes(flattened));
    expect(anchors).toHaveLength(MAX_TRACE_ANCHORS);
    // The app's own announcement of the outcome is never what the cap cuts.
    expect(anchors[0]).toEqual({ role: 'status', text: 'Report ready' });
    expect(anchors.slice(1)).toEqual(Array.from({ length: MAX_TRACE_ANCHORS - 1 }, (_, index) => ({ text: `Todo ${index}` })));
  });

  it('does not mistake a re-minted test id for a new node', () => {
    const before = node('t1', { role: 'button', name: 'Start sync', testId: 'toggle-r1-2' });
    const after = node('t2', { role: 'button', name: 'Start sync', testId: 'toggle-r2-2' });
    const effect = node('e', { text: 'Activate plan is on' });
    expect(appeared(nodes([before]), nodes([after, effect]))).toEqual([{ text: 'Activate plan is on' }]);
    // A node only its test id identifies still counts by that id.
    const idOnly = node('x', { role: 'generic', testId: 'spinner' });
    expect(appeared(none, nodes([idOnly]))).toEqual([{ role: 'generic', testId: 'spinner' }]);
  });

  it('skips text that cannot read the same twice while a stable anchor remains', () => {
    const end = nodes([
      heading,
      node('k', { text: 'sk_b1bccf4e03c5_...' }),
      node('c', { text: '6 days 23 hours remaining' }),
      node('d', { text: 'Added Sep 8, 2026' }),
      node('i', { text: '2026-09-08' }),
      node('w', { text: '17:42' }),
      node('q', { text: 'Done in 321ms' }),
      node('s', { text: '11' }),
      node('n', { text: 'Release pipeline' }),
    ]);
    expect(appeared(nodes([heading]), end)).toEqual([{ text: 'Release pipeline' }]);
  });

  it('keeps volatile anchors when nothing stable appeared, so the replay hands off rather than passing blind', () => {
    const end = nodes([heading, node('k', { text: 'sk_b1bccf4e03c5_...' })]);
    expect(appeared(nodes([heading]), end)).toEqual([{ text: 'sk_b1bccf4e03c5_...' }]);
  });

  it('reads an alert whose countdown ticked during the step as the alert that stayed', () => {
    const banner = (id: string, minutes: number) => node(id, { role: 'alert', text: `Session expires in ${String(minutes)} minutes` });
    expect(describeDelta(nodes([heading, banner('a', 5)]), nodes([heading, banner('b', 4), toast]), false)).toEqual({
      appeared: [{ text: 'Playbook saved' }],
      gone: [],
    });
  });

  it('keeps every alert, whatever its text, since a replay is checked for alerts it raised', () => {
    const end = nodes([heading, node('a', { role: 'alert', text: 'Session expires at 17:42' }), node('n', { text: 'Release pipeline' })]);
    expect(appeared(nodes([heading]), end)).toEqual([{ role: 'alert', text: 'Session expires at 17:42' }, { text: 'Release pipeline' }]);
  });

  it('does not mistake progress, versions, short ids, or a named counter for volatile text', () => {
    const end = nodes([
      heading,
      node('a', { text: '3 / 30 steps' }),
      node('b', { text: 'v2.2.1' }),
      node('c', { text: 'E2E workspace 00d8365e' }),
      node('d', { role: 'status', name: 'Counter', text: '1' }),
    ]);
    expect(appeared(nodes([heading]), end)).toHaveLength(4);
  });

  it('keeps a count the step made appear, which is its result, and skips one that only moved or that came with another route, which is the data', () => {
    const imported = nodes([heading, node('i', { role: 'status', text: '3 records imported' }), node('p', { text: 'Showing 1 to 9 of 9 results' })]);
    expect(appeared(nodes([heading]), imported)).toEqual([{ role: 'status', text: '3 records imported' }, { text: 'Showing 1 to 9 of 9 results' }]);
    // The same screen opened by a link: its counts are what the list holds today.
    expect(describeDelta(nodes([heading]), nodes([...imported.values(), node('n', { text: 'Imported records' })]), true).appeared).toEqual([
      { text: 'Imported records' },
    ]);
    // A tally that was there before the step and reads another number after it grows with every run's leftovers.
    const before = nodes([heading, node('c0', { text: '41 items' })]);
    const after = nodes([heading, node('c1', { text: '42 items' }), node('n', { text: 'Item added' })]);
    expect(describeDelta(before, after, false)).toEqual({ appeared: [{ text: 'Item added' }], gone: [{ text: '41 items' }] });
  });

  it('filters formatted quantities on both sides, keeping named values, alerts, and literal outcomes', () => {
    const quantities = ['12,345,678', '456,789.00', '17.25', '0.00', '12万', '1.7亿', '8+', '4.2%',
      '12,345 人', '9次', '99.50元', '1.2万人', '3万+', '2亿+次'];
    const statuses = [node('ok', { role: 'alert', text: '17.25' }), node('level', { role: 'status', name: 'Level', text: '2.50' })];
    const field = node('rate', { role: 'textbox', name: 'Rate', value: '12.50' });
    const literal = node('value', { text: 'Version 1.20 ready' });
    const start = nodes([emptyMarker, ...quantities.map((text, index) => node(String(index), { text }))]);
    const end = nodes([...statuses, field, literal, node('estimate', { role: 'status', text: '98,765' })]);
    expect(describeDelta(start, end, false)).toEqual({
      appeared: [{ role: 'alert', text: '17.25' }, { role: 'status', name: 'Level', text: '2.50' },
        { role: 'textbox', name: 'Rate', value: '12.50' }, { text: 'Version 1.20 ready' }],
      gone: [{ role: 'status', name: 'Marker', text: 'empty' }],
    });
    expect(appeared(none, nodes([node('only', { text: '12,345.00' })]))).toEqual([{ text: '12,345.00' }]);
  });

  it('keeps the acted-on field and switch when surrounding data would fill the cap', () => {
    const field = { role: 'textbox', name: 'Title' };
    const toggle = { role: 'switch', name: 'Notifications' };
    const start = nodes([node('field', field), node('switch', toggle)]);
    const rows = Array.from({ length: MAX_TRACE_ANCHORS }, (_, i) => node(String(i), { text: 'Row ' + String(i) }));
    const value = 'item1234567890';
    const end = nodes([...rows, node('count', { role: 'status', text: '1,234' }),
      node('field', { ...field, value }), node('switch', { ...toggle, states: { checked: true } })]);
    expect(describeDelta(start, end, false, { targets: [field, toggle] }).appeared.slice(0, 2)).toEqual([
      { ...field, value }, { ...toggle, states: ['checked'] },
    ]);
  });

  it('drops a changing bare fraction and destination counters, preserving standalone results and field values', () => {
    const field = { role: 'textbox', name: 'Title' };
    const title = 'x'.repeat(44);
    const section = (count: string, value?: string) => nodes([node('count', { text: count }), node('field', { ...field, value: value ?? '' })]);
    const start = section('0 / 90');
    const end = section('44/90', title);
    expect(describeDelta(start, end, false)).toEqual({ appeared: [{ ...field, value: title }], gone: [field] });
    const fraction = node('progress', { text: '7 / 40' });
    const numericValue = { ...field, value: '4/10' };
    const connected = nodes([fraction, node('title', numericValue), toast]);
    expect(describeDelta(none, connected, true).appeared).toEqual([numericValue, { text: 'Playbook saved' }]);
    expect(appeared(none, connected)).toContainEqual({ text: '7 / 40' });
    expect(describeDelta(nodes([node('previous', { text: '0/40' })]), nodes([fraction]), false).appeared)
      .toEqual([{ text: '7 / 40' }]);
    expect(describeDeltaFromTruncatedStart(start, nodes([...end.values(), savedMarker,
      node('total', { role: 'status', text: '19,876' })]), { targets: [field] }, () => false)?.appeared)
      .toEqual([{ role: 'status', name: 'Marker', text: 'saved' }, { ...field, value: title }]);
  });

  it('treats a localized count on a destination page as data when another anchor holds', () => {
    const count = { text: '找到 20 条记录' };
    const ordinal = { text: '第 3 项设置' };
    const start = nodes([heading]);
    const end = nodes([heading, node('c', count), node('o', ordinal), row]);
    expect(describeDelta(start, end, true).appeared).toEqual([{ role: 'link', name: 'PB-Twin-Alpha' }, ordinal]);
    expect(describeDelta(start, end, false).appeared).toContainEqual(count);
    expect(describeDelta(start, nodes([heading, node('c', count)]), true).appeared).toEqual([count]);
    expect(describeDelta(start, nodes([heading, node('a', { ...count, role: 'alert' }), row]), true).appeared)
      .toContainEqual({ ...count, role: 'alert' });
  });

  describe('a radio the pick replaces with its summary', () => {
    const radio = (id: string, name: string) => node(id, { role: 'radio', name });
    const label = (id: string, text: string) => node(id, { text });
    const deliveryState = (text: string) => node(`state-${text}`, { role: 'status', name: 'Delivery state', text });
    const picker = [radio('r1', 'Standard'), label('l1', 'Standard'), radio('r2', 'Express'), label('l2', 'Express')];
    const start = nodes([heading, ...picker, deliveryState('unset')]);
    const summary = [node('summary', { text: 'Express delivery selected' }), node('change', { role: 'button', name: 'Change delivery' })];
    const end = nodes([heading, ...summary, deliveryState('Express')]);
    const delta = describeDelta(start, end, false);
    const recorded = { endAnchors: delta.appeared, goneAnchors: delta.gone };

    it('holds on the screen it was recorded on, so a faithful replay passes', () => {
      expect(deltaMismatch(recorded, end, start)).toBeUndefined();
    });

    it('records no vanished label that a node left on screen still reads as', () => {
      // The status reads "Express" too: the label is gone, but an anchor of its text alone is not.
      expect(delta.gone).not.toContainEqual({ text: 'Express' });
      expect(delta.gone).toContainEqual({ role: 'radio', name: 'Express' });
      expect(delta.gone).toContainEqual({ text: 'Standard' });
    });

    it('still fails a replay whose pick left the radios on screen', () => {
      expect(deltaMismatch(recorded, start, start)).toBeDefined();
      expect(deltaMismatch(recorded, nodes([heading, ...picker, ...summary, deliveryState('Express')]), start)).toBeDefined();
    });
  });

  it('is empty when nothing changed', () => {
    expect(describeDelta(nodes([heading, emptyMarker]), nodes([heading, emptyMarker]), false)).toEqual({ appeared: [], gone: [] });
  });
});

describe('deltaMismatch', () => {
  const savedAnchor = { role: 'status', name: 'Marker', text: 'saved' };
  const holds = (endAnchors: object[], live: SemanticNode[], start: SemanticNode[] = [], goneAnchors: object[] = []) =>
    deltaMismatch({ endAnchors, goneAnchors }, nodes(live), nodes(start)) === undefined;

  it('requires every recorded field, text included, unlike target relocation', () => {
    // Same named node, different text: the effect is missing, so the anchor is.
    expect(holds([savedAnchor], [heading, emptyMarker])).toBe(false);
    expect(holds([savedAnchor], [heading, savedMarker])).toBe(true);
  });

  it('is presence, not uniqueness', () => {
    const twin = node('m2', { role: 'status', name: 'Marker', text: 'saved' });
    expect(holds([savedAnchor], [savedMarker, twin])).toBe(true);
  });

  it('requires every anchor', () => {
    const rowAnchor = { role: 'link', name: 'PB-Twin-Alpha' };
    expect(holds([savedAnchor, rowAnchor], [savedMarker, row])).toBe(true);
    expect(holds([savedAnchor, rowAnchor], [savedMarker])).toBe(false);
  });

  it('requires every vanished node to be gone again', () => {
    const itemA = node('a', { role: 'listitem', name: 'Item A' });
    expect(holds([], [heading], [heading, itemA], [{ role: 'listitem', name: 'Item A' }])).toBe(true);
    expect(holds([], [heading, itemA], [heading, itemA], [{ role: 'listitem', name: 'Item A' }])).toBe(false);
  });

  it('requires the recorded states, so a switch that stayed off is not the switch turned on', () => {
    const on = { role: 'switch', name: 'Email notifications', states: ['checked'] };
    expect(holds([on], [node('s', { role: 'switch', name: 'Email notifications', states: { checked: true } })])).toBe(true);
    expect(holds([on], [node('s', { role: 'switch', name: 'Email notifications', states: { checked: false } })])).toBe(false);
    // An anchor recorded without a state does not match the control with one either.
    expect(holds([{ role: 'switch', name: 'Email notifications' }], [node('s', { role: 'switch', name: 'Email notifications', states: { checked: true } })])).toBe(false);
  });

  it('fails on an alert the replay raised that the recording never saw, and not on one already there', () => {
    const declined = node('d', { role: 'alert', text: 'Card declined' });
    expect(holds([savedAnchor], [savedMarker, declined])).toBe(false);
    expect(holds([savedAnchor], [savedMarker, declined], [declined])).toBe(true);
    expect(holds([savedAnchor, { role: 'alert', text: 'Card declined' }], [savedMarker, declined])).toBe(true);
  });

  it('reads the volatile parts of an alert as placeholders, both for the recorded one and for one already there', () => {
    const expiring = (id: string, at: string) => node(id, { role: 'alert', text: `Session expires at ${at}` });
    expect(holds([{ role: 'alert', text: 'Session expires at 17:42' }], [expiring('a', '17:45')])).toBe(true);
    expect(holds([savedAnchor], [savedMarker, expiring('a', '17:45')], [expiring('b', '17:44')])).toBe(true);
    expect(holds([{ role: 'alert', text: 'Session expires at 17:42' }], [node('x', { role: 'alert', text: 'Session expired' })])).toBe(false);
  });

  it('forgives a churned test id when the other fields still identify the node', () => {
    const anchor = { role: 'link', name: 'PB-Twin-Alpha', testId: 'row-1a2b' };
    const rerendered = node('r2', { role: 'link', name: 'PB-Twin-Alpha', testId: 'row-9f8e' });
    expect(holds([anchor], [rerendered])).toBe(true);
    expect(holds([{ role: 'listitem', testId: 'row-1a2b' }], [rerendered])).toBe(false);
  });
});

describe('deltaMismatch failures', () => {
  const savedAnchor = { role: 'status', name: 'Marker', text: 'saved' };
  const itemA = node('a', { role: 'listitem', name: 'Item A' });

  it('names each anchor that failed, by the way it failed', () => {
    const rowAnchor = { role: 'link', name: 'PB-Twin-Alpha' };
    const declined = node('d', { role: 'alert', text: 'Card declined' });
    expect(
      deltaMismatch(
        { endAnchors: [savedAnchor, rowAnchor], goneAnchors: [{ role: 'listitem', name: 'Item A' }] },
        nodes([heading, row, itemA, declined]),
        nodes([heading, itemA]),
      ),
    ).toEqual({
      missing: [savedAnchor],
      present: [{ role: 'listitem', name: 'Item A' }],
      unrecordedAlerts: [{ role: 'alert', text: 'Card declined' }],
    });
  });
});

describe('deltaEvidenced', () => {
  const submitted = node('s', { role: 'status', text: 'Submitted' });
  const draft = node('d', { role: 'status', text: 'Draft' });
  const delta = { endAnchors: [{ role: 'status', text: 'Submitted' }], goneAnchors: [{ role: 'status', text: 'Draft' }] };

  it('holds when some recorded change was not already on the screen the replay began on', () => {
    expect(deltaEvidenced(delta, nodes([heading, draft]), [])).toBe(true);
    expect(deltaEvidenced({ endAnchors: [{ role: 'status', text: 'Submitted' }] }, nodes([heading]), [])).toBe(true);
  });

  it('fails when the outcome already showed before the first action, a submit that did nothing', () => {
    expect(deltaEvidenced(delta, nodes([heading, submitted]), [])).toBe(false);
  });

  it('fails for a recording with no delta unless the last action moved the route, leaving no baseline on the end route', () => {
    expect(deltaEvidenced({}, nodes([heading]), [])).toBe(false);
    expect(deltaEvidenced({}, undefined, [])).toBe(true);
  });

  it('counts a value the step typed only when the step changed nothing else', () => {
    const email = { role: 'textbox', name: 'Email' };
    const typed = { ...email, value: 'ada@example.test' };
    const subscribed = node('ok', { role: 'status', text: "You're subscribed" });
    const form = { endAnchors: [typed, { role: 'status', text: "You're subscribed" }], goneAnchors: [email] };
    // The page already read the outcome when the replay typed: the typed value alone proves nothing.
    expect(deltaEvidenced(form, nodes([heading, node('e', { ...email }), subscribed]), [email])).toBe(false);
    expect(deltaEvidenced(form, nodes([heading, node('e', { ...email })]), [email])).toBe(true);
    // A step that only fills a field has nothing but the value to show.
    expect(deltaEvidenced({ endAnchors: [typed], goneAnchors: [email] }, nodes([heading, node('e', { ...email })]), [email])).toBe(true);
  });
});
