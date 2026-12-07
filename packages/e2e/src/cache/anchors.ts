/**
 * Anchors: the step's recorded delta.
 *
 * A recording run does not end when its last action commits; it ends when the
 * executor looks at the screen and judges the step done. The trace used to
 * keep only the actions and drop that look, so a replay could run every
 * recorded action mechanically — a fill that never committed, a save that
 * produced an unnamed record — and self-finalize with nothing checking the
 * effect. Anchors restore the check as data: the descriptors of nodes the
 * step made appear (`endAnchors`) and of nodes it made vanish
 * (`goneAnchors`), each with the states a step sets on a control it leaves
 * on screen (a switch turned on, a field typed into). They are checked by
 * the relocation vocabulary (`relocate.ts`) with two deliberate differences:
 * every recorded field must be equal, text, value, and states included, and
 * presence is enough, uniqueness is not asked.
 *
 * A replay passes on its own only when the delta happened again: everything
 * that appeared is there, everything that vanished is gone, and at least one
 * of those changes, or the route, actually moved during the replay
 * (`deltaEvidenced`), so a status that already read "Submitted" before a
 * submit that did nothing is no proof. An alert the replay raised that the
 * recording never saw is an outcome the recording did not have, whatever
 * else matched (`deltaMismatch`).
 */

import { INTERACTIVE_ROLES, type RedactedNode } from '../agent/observation.ts';
import { describeTarget, parentsOf } from '../agent/actions.ts';
import { bound, collapseText } from '../internal/text.ts';
import { descriptorTiers, fieldsEqual, relocateDescriptor, type DescriptorField } from './relocate.ts';
import type { ParamTemplate } from './template.ts';
import {
  MAX_TRACE_ANCHORS,
  MAX_TRACE_DESCRIPTOR_CHARS,
  TRACE_ANCHOR_STATES,
  type TraceAnchorState,
  type TraceTargetDescriptor,
} from './trace.ts';

/** The two sides of one step's delta, each projected, deduplicated, ordered, and capped. */
export interface StepDelta {
  /** On screen when the step passed, not when it began. */
  readonly appeared: TraceTargetDescriptor[];
  /** On screen when the step began, not when it passed. */
  readonly gone: TraceTargetDescriptor[];
}

/** The recorded delta a replay checks, as a trace carries it. */
export interface RecordedDelta {
  readonly endAnchors?: readonly TraceTargetDescriptor[];
  readonly goneAnchors?: readonly TraceTargetDescriptor[];
}

/**
 * Every field an anchor records. Unlike target relocation, text is never
 * optional here: for a target, text is a fallback identity and a relabeled
 * button is still the button, but for an anchor the text *is* the effect (a
 * status reading "saved" rather than "empty"), so a looser match would pass a
 * step whose save never took. The structural selector is left out — anchors
 * ask whether an effect is visible, never where it sits in the document.
 */
const ANCHOR_FIELDS: readonly DescriptorField[] = ['role', 'name', 'text', 'testId', 'placeholder', 'inputPurpose'];

/**
 * Roles an app announces an outcome in: the ARIA live regions a screen
 * reader reads out on change, and the alert dialog. The app itself says
 * this text reports what just happened. Announcements lead the appeared
 * anchors and follow direct dismissal evidence among the gone anchors.
 */
const ANNOUNCEMENT_ROLES: ReadonlySet<string> = new Set(['alert', 'alertdialog', 'status']);

/**
 * The announcements that interrupt: an error, a warning, a confirmation the
 * user must answer. A replay that raises one the recording never saw has
 * another outcome than the recording, so every one that appears is recorded
 * whatever its text, and checked both ways.
 */
const ALERT_ROLES: ReadonlySet<string> = new Set(['alert', 'alertdialog']);

/** Recording actions that can explain the screen change. */
interface DeltaActions {
  readonly targets: readonly TraceTargetDescriptor[];
  /** Present only when a text or selection action actually wrote a template value. */
  readonly templateInput?: (text: string) => boolean;
  /** Targets of a click-only step. A point click can identify the control it landed within. */
  readonly clicks?: readonly TraceTargetDescriptor[];
  /** Marked parameters of a single click that could select a filtered option. */
  readonly optionParams?: readonly ParamTemplate[];
}

/**
 * Derives one step's delta between its starting observation and its passing
 * one. Announcements and evidence specific to the action or destination
 * come first, then leaves and containers in document order: a container's accessible name is
 * usually the concatenation of its children's, so it repeats what the
 * leaves already say, and on a list-heavy screen those repeats would crowd
 * the one status line that names the effect out of the cap. `routeMoved`
 * says the step ended on another route than it began on, whose counts are
 * that screen's data rather than the step's result (`COUNT_TEXT`).
 *
 * A node counts as gone only when no end node matches its anchor the way
 * `deltaMismatch` checks one, on the recorded fields alone: a radio label
 * "Express" the pick replaced with a status reading "Express" vanished, but
 * an anchor of that text would still match the status, and the recording
 * would fail its own check on every replay.
 */
export function describeDelta(
  startNodes: ReadonlyMap<string, RedactedNode>,
  endNodes: ReadonlyMap<string, RedactedNode>,
  routeMoved: boolean,
  actions: DeltaActions = { targets: [] },
): StepDelta {
  const compared = comparedAnchors(startNodes, endNodes, actions.targets);
  if (!routeMoved && actions.clicks?.length === 1 && actions.optionParams !== undefined) {
    const selection = filteredOptionDelta(startNodes, compared, actions.clicks[0]!, actions.optionParams);
    if (selection !== undefined) return selection;
  }
  if (routeMoved && actions.clicks?.length) {
    const { start, end, appeared, gone, echoes } = compared;
    const clicked = new Set(actions.clicks.map(identityKey));
    const remaining = new Set(end.map(({ descriptor }) => identityKey(descriptor)));
    const departedClick = (anchor: TraceTargetDescriptor) => clicked.has(identityKey(anchor)) && !remaining.has(identityKey(anchor));
    const departed = gone.filter(({ descriptor }) => departedClick(descriptor) || isMarkedContent(descriptor));
    return {
      appeared: orderedSide(destinationAnchors(appeared, endNodes), start, true, echoes, { destination: true }),
      gone: orderedSide(departed, end, true, echoes, { dismissal: departedClick }),
    };
  }
  return selectDelta(compared, routeMoved, actions, actions.templateInput);
}

const OPTION_ROLES = new Set(['listitem', 'option', 'menuitem', 'menuitemradio']);

/** The filter and clicked option disappeared, the choice is displayed, and a different requested result appeared. */
function filteredOptionDelta(
  startNodes: ReadonlyMap<string, RedactedNode>,
  { end, appeared, gone }: ReturnType<typeof comparedAnchors>,
  target: TraceTargetDescriptor,
  params: readonly ParamTemplate[],
): StepDelta | undefined {
  const choice = params.find(({ value }) => value === target.text || value === target.name);
  if (choice === undefined) return undefined;
  const filters = gone.filter(({ descriptor }) =>
    (descriptor.role === 'searchbox' || descriptor.role === 'textbox') && descriptor.value === choice.value);
  if (filters.length !== 1) return undefined;
  const { value: _query, states: _states, ...identity } = filters[0]!.descriptor;
  const closed = { ...identity, controlAbsent: true as const };
  if (anchorIn(closed, end)) return undefined;

  const hit = relocateDescriptor(target, startNodes);
  if (hit.kind !== 'found') return undefined;
  const parents = parentsOf(startNodes);
  let node = startNodes.get(hit.id);
  while (node !== undefined && !OPTION_ROLES.has(node.role ?? '')) node = startNodes.get(parents.get(node.ref.id) ?? '');
  const option = gone.find(({ id, descriptor }) => id === node?.ref.id && (descriptor.name === choice.value || descriptor.text === choice.value));
  if (option === undefined) return undefined;

  const selected = end.find(({ descriptor }) => !isAnnouncement(descriptor) && !OPTION_ROLES.has(descriptor.role ?? '') &&
    (descriptor.text === choice.value || descriptor.name === choice.value || descriptor.value === choice.value));
  const otherValues = new Set(params.map(({ value }) => value).filter(value => value !== choice.value));
  const result = appeared.find(({ descriptor }) => !isAnnouncement(descriptor) &&
    [descriptor.name, descriptor.text, descriptor.value].some(value => value !== undefined && otherValues.has(value)));
  const announcements = appeared.filter(({ descriptor }) => isAnnouncement(descriptor));
  const dismissed = gone.filter(({ descriptor }) => isAnnouncement(descriptor));
  if (selected === undefined || result === undefined || selected.key === result.key ||
      Math.max(announcements.length, dismissed.length) + 2 > MAX_TRACE_ANCHORS) return undefined;
  return {
    appeared: [...announcements, selected, result].map(({ descriptor }) => descriptor),
    gone: [option.descriptor, closed, ...dismissed.map(({ descriptor }) => descriptor)],
  };
}

/** Page controls and headings can identify the destination across changes to links and banners. */
const DESTINATION_ROLES = new Set(['heading', 'button', 'textbox', 'searchbox', 'combobox', 'navigation', 'main']);
const ANCILLARY_ROLES = new Set(['banner', 'complementary', 'contentinfo']);

/** An explicit test id on page content identifies an outcome even on a page with named controls. */
function isMarkedContent(anchor: TraceTargetDescriptor): boolean {
  return anchor.testId !== undefined && anchor.role === undefined && anchor.text !== undefined;
}

function destinationAnchors(appeared: readonly AnchorNode[], endNodes: ReadonlyMap<string, RedactedNode>): readonly AnchorNode[] {
  const ancillary = new Set<string>();
  function mark(node: RedactedNode): void {
    if (ancillary.has(node.ref.id)) return;
    ancillary.add(node.ref.id);
    node.children?.forEach(mark);
  }
  for (const node of endNodes.values()) {
    if (ANCILLARY_ROLES.has(node.role ?? '')) mark(node);
  }
  const landmarks = appeared.filter(({ id, descriptor }) =>
    !ancillary.has(id) && DESTINATION_ROLES.has(descriptor.role ?? '') && !isVolatileAnchor(descriptor, () => true));
  if (landmarks.length === 0) return appeared;
  return [...appeared.filter(({ id, descriptor }) =>
    isAlert(descriptor) || (!ancillary.has(id) && (isMarkedContent(descriptor) || isAnnouncement(descriptor)))), ...landmarks];
}

/** Select the two sides together so either can supply evidence for the other. */
function selectDelta(
  { start, end, appeared, gone, echoes }: ReturnType<typeof comparedAnchors>,
  routeMoved: boolean,
  actions: DeltaActions,
  hasTemplateValue?: (text: string) => boolean,
): StepDelta {
  const template = !routeMoved && hasTemplateValue ? templateOutcome(actions.targets, hasTemplateValue) : undefined;
  const endAnchors = orderedSide(appeared, start, routeMoved, echoes, { template, destination: routeMoved });
  const filterEvidenced = !routeMoved && actions.templateInput !== undefined &&
    endAnchors.some((anchor) => echoes(anchor) || template?.(anchor) || isAnnouncement(anchor));
  const removed = filterEvidenced
    ? gone.filter(({ descriptor }) => echoes(descriptor) || isAnnouncement(descriptor) || isControl(descriptor) || descriptor.role === 'dialog')
    : gone;
  const dismissal = !routeMoved && actions.clicks !== undefined ? dismissalWitness(end, actions.clicks) : undefined;
  const goneAnchors = orderedSide(removed, end, routeMoved, echoes, { dismissal });
  if (dismissal !== undefined && goneAnchors.some(dismissal)) {
    const changed = new Set(gone.filter(({ descriptor }) => isControl(descriptor)).map(({ descriptor }) => identityKey(descriptor)));
    const effects = appeared.filter(({ descriptor }) => isAnnouncement(descriptor) || echoes(descriptor) || changed.has(identityKey(descriptor)));
    return { appeared: orderedSide(effects, start, false, echoes), gone: goneAnchors };
  }
  return { appeared: endAnchors, gone: goneAnchors };
}

/** A dialog or tapped button must have actually disappeared. A button changing state also has a gone anchor. */
function dismissalWitness(
  end: readonly AnchorNode[],
  targets: readonly TraceTargetDescriptor[],
): (anchor: TraceTargetDescriptor) => boolean {
  const buttons = new Set(targets.filter((target) => target.role === 'button').map(identityKey));
  const remaining = new Set(end.map(({ descriptor }) => identityKey(descriptor)));
  return (anchor) => (anchor.role === 'dialog' || anchor.role === 'alertdialog' || buttons.has(identityKey(anchor))) && !remaining.has(identityKey(anchor));
}

/** Whether an anchor describes an interactive control. */
function isControl(anchor: TraceTargetDescriptor): boolean {
  return INTERACTIVE_ROLES.has(anchor.role ?? '');
}

/**
 * A same-route delta from a partial baseline. An end node the engine did
 * not list at the start could have been there all along. Keep the delta only
 * when the selected anchors include an outcome beyond a newly uncovered node.
 */
export function describeDeltaFromTruncatedStart(
  startNodes: ReadonlyMap<string, RedactedNode>,
  endNodes: ReadonlyMap<string, RedactedNode>,
  actions: DeltaActions,
  hasTemplateValue: (text: string) => boolean,
): StepDelta | undefined {
  const compared = comparedAnchors(startNodes, endNodes, actions.targets);
  const delta = selectDelta(compared, false, actions, hasTemplateValue);
  const echoes = inputEchoes(delta.appeared, delta.gone, actions.targets);
  const template = templateOutcome(actions.targets, hasTemplateValue);
  const witnessedOutcome = delta.appeared.some((anchor) => isAnnouncement(anchor) || template(anchor));
  if (!witnessedOutcome && !(delta.appeared.some(echoes) && delta.gone.some((anchor) => !compared.echoes(anchor)))) return undefined;
  return delta;
}

/** A parameter that appeared on a node other than the control the step acted on. */
function templateOutcome(
  inputTargets: readonly TraceTargetDescriptor[],
  hasTemplateValue: (text: string) => boolean,
): (anchor: TraceTargetDescriptor) => boolean {
  const acted = new Set(inputTargets.map(identityKey));
  return (anchor) =>
    !acted.has(identityKey(anchor)) &&
    [anchor.name, anchor.text, anchor.value].some((text) => text !== undefined && hasTemplateValue(text));
}

/** Projects both screens and finds the distinct anchors each side contributes. */
function comparedAnchors(
  startNodes: ReadonlyMap<string, RedactedNode>,
  endNodes: ReadonlyMap<string, RedactedNode>,
  inputTargets: readonly TraceTargetDescriptor[],
) {
  const start = projectAnchors(startNodes);
  const end = projectAnchors(endNodes);
  const startKeys = new Set(start.map((anchor) => anchor.key));
  const endKeys = new Set(end.map((anchor) => anchor.key));
  const appeared = distinctSide(end, (anchor) => startKeys.has(anchor.key));
  const gone = distinctSide(start, (anchor) => endKeys.has(anchor.key) || anchorIn(anchor.descriptor, end));
  const echoes = inputEchoes(appeared.map((anchor) => anchor.descriptor), gone.map((anchor) => anchor.descriptor), inputTargets);
  return { start, end, appeared, gone, echoes };
}

/** One projected anchor with the node it came from. */
interface AnchorNode {
  readonly id: string;
  readonly descriptor: TraceTargetDescriptor;
  readonly key: string;
  readonly leaf: boolean;
}

/** The nodes unique to one side of the delta, in document order. */
function distinctSide(nodes: readonly AnchorNode[], inOther: (anchor: AnchorNode) => boolean): AnchorNode[] {
  const seen = new Set<string>();
  return nodes.filter((anchor) => {
    if (seen.has(anchor.key) || inOther(anchor)) return false;
    seen.add(anchor.key);
    return true;
  });
}

/** Caps a side of the delta, giving announcements and any required evidence the first slots. */
function orderedSide(
  nodes: readonly AnchorNode[],
  other: readonly AnchorNode[],
  routeMoved: boolean,
  echoes: (anchor: TraceTargetDescriptor) => boolean,
  { template, destination, dismissal }: {
    template?: ((anchor: TraceTargetDescriptor) => boolean) | undefined;
    destination?: boolean;
    dismissal?: ((anchor: TraceTargetDescriptor) => boolean) | undefined;
  } = {},
): TraceTargetDescriptor[] {
  const otherShapes = new Set(other.map((anchor) => countShape(anchor.descriptor)));
  const volatile = (anchor: TraceTargetDescriptor) => isVolatileAnchor(anchor, (count) => routeMoved || otherShapes.has(countShape(count)));
  const dismissals: AnchorNode[] = [];
  const announcements: AnchorNode[] = [];
  const preferred: { leaves: AnchorNode[]; containers: AnchorNode[] } = { leaves: [], containers: [] };
  const leaves: AnchorNode[] = [];
  const containers: AnchorNode[] = [];
  for (const anchor of nodes) {
    const { descriptor } = anchor;
    const landmark = destination && (isControl(descriptor) || descriptor.role === 'heading' || descriptor.role === 'navigation');
    if (dismissal?.(descriptor)) dismissals.push(anchor);
    else if (isAnnouncement(descriptor)) announcements.push(anchor);
    else if (echoes(descriptor) || template?.(descriptor) || landmark) (anchor.leaf ? preferred.leaves : preferred.containers).push(anchor);
    else (anchor.leaf ? leaves : containers).push(anchor);
  }
  const ordered = [...dismissals, ...announcements, ...preferred.leaves, ...preferred.containers, ...leaves, ...containers];
  const stable: AnchorNode[] = [];
  const required: AnchorNode[] = [];
  for (const anchor of ordered) {
    if (isAlert(anchor.descriptor) || echoes(anchor.descriptor) || !volatile(anchor.descriptor)) stable.push(anchor);
    // An explicit parameter may itself be a numeric ID.
    else if (template?.(anchor.descriptor)) required.push(anchor);
  }
  const selected = [...stable, ...required];
  return (selected.length ? selected : ordered).slice(0, MAX_TRACE_ANCHORS).map((anchor) => anchor.descriptor);
}

/** Whether the app announces an outcome using the anchor's role. */
function isAnnouncement(anchor: TraceTargetDescriptor): boolean {
  return anchor.role !== undefined && ANNOUNCEMENT_ROLES.has(anchor.role);
}

/**
 * Text that cannot read the same on the next run: a minted key prefix or id,
 * a countdown or age, a date, a clock time, a timing in milliseconds. An
 * anchor made of it hands every replay off, so it is skipped while some
 * stable anchor exists; with nothing else, the volatile ones stay, because a
 * replay that always hands off is still safer than one that passes on
 * mechanics alone. An alert keeps it, and is compared with these parts read
 * as placeholders (`alertShape`).
 */
const VOLATILE_TEXT: readonly RegExp[] = [
  /\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{12,}\b/,
  /\b\d+\s*(?:ms|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|weeks?|months?|years?)\b/i,
  /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:,?\s+\d{4})?\b/i,
  /\b\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?(?:\s+\d{4})?\b/i,
  /\b\d{4}-\d{2}-\d{2}\b/,
  /\b\d{1,2}:\d{2}(?::\d{2})?\b/,
];

/**
 * A count that names what it counts: a pagination range, `12 items`, `3
 * records imported`. Such a count is the step's own result when the step
 * made it appear on the screen it acted on, and must read the same again:
 * `0 records imported` is not the import the recording saw. It is the data
 * instead, which the next run, with what an earlier run left behind, reads
 * differently, when the other side of the delta already showed the same
 * text with other numbers (`41 items` became `42 items`), or when the step
 * moved to another route and the count is part of the screen it opened.
 */
const COUNT_TEXT: readonly RegExp[] = [
  /\b\d+\s*(?:to|-|\u2013)\s*\d+\s+of\s+\d+\b/i,
  /\b\d+\s+(?:results?|items?|rows?|entries|records?|matches|total)\b/i,
  /(?:^|[^\d第\s])\s*\d+\s*(?:个|条|项)/u,
];

/** A formatted quantity or estimate, sometimes scaled, qualified, or open-ended. */
const BARE_NUMBER = /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*(?:[万亿]\s*)?(?:[人次元%％]\+?|\+[人次元%％]?)?$/u;
const BARE_FRACTION = /^\d+\s*\/\s*\d+$/u;

/** Only the label itself is data. A named field's value or a separately labelled status is evidence. */
function bareLabel(anchor: TraceTargetDescriptor): string | undefined {
  if (anchor.testId !== undefined || anchor.placeholder !== undefined || anchor.inputPurpose !== undefined ||
      anchor.value !== undefined || anchor.states !== undefined ||
      (anchor.name !== undefined && anchor.text !== undefined && anchor.name !== anchor.text)) return undefined;
  return anchor.name ?? anchor.text;
}

/** Whether an anchor's text cannot read the same on the next run; `countIsData` decides an anchor holding a count. */
function isVolatileAnchor(anchor: TraceTargetDescriptor, countIsData: (anchor: TraceTargetDescriptor) => boolean): boolean {
  const texts = [anchor.text, anchor.name, anchor.value].filter((value): value is string => value !== undefined);
  const label = bareLabel(anchor);
  if ((label !== undefined && BARE_NUMBER.test(label)) || texts.some((value) => VOLATILE_TEXT.some((pattern) => pattern.test(value)))) return true;
  const count = (label !== undefined && BARE_FRACTION.test(label)) || texts.some((value) => COUNT_TEXT.some((pattern) => pattern.test(value)));
  return count && countIsData(anchor);
}

/** An anchor with every digit run read as one placeholder: the text a running count keeps while its numbers move. */
function countShape(anchor: TraceTargetDescriptor): string {
  return anchorKey({ ...anchor, ...digitless('name', anchor.name), ...digitless('text', anchor.text), ...digitless('value', anchor.value) });
}

function digitless(field: 'name' | 'text' | 'value', value: string | undefined): Partial<TraceTargetDescriptor> {
  if (value === undefined) return {};
  return { [field]: BARE_FRACTION.test(value) ? '#/#' : value.replace(/\d+/g, '#') };
}

function isAlert(anchor: TraceTargetDescriptor): boolean {
  return anchor.role !== undefined && ALERT_ROLES.has(anchor.role);
}

const VOLATILE_SPANS: readonly RegExp[] = VOLATILE_TEXT.map((pattern) => new RegExp(pattern.source, `${pattern.flags}g`));

/**
 * An alert with its volatile parts read as one placeholder each: `Session
 * expires at 17:42` and `Session expires at 17:45` are the same alert, which
 * a replay must neither miss nor mistake for one the recording never saw.
 */
function alertShape(anchor: TraceTargetDescriptor): TraceTargetDescriptor {
  const mask = (text: string) => VOLATILE_SPANS.reduce((masked, span) => masked.replace(span, '#'), text);
  return {
    ...anchor,
    ...(anchor.name === undefined ? {} : { name: mask(anchor.name) }),
    ...(anchor.text === undefined ? {} : { text: mask(anchor.text) }),
  };
}

/** What kept a recorded end state from holding on a fresh observation (`deltaMismatch`), anchor by anchor. */
export interface DeltaMismatch {
  /** Appeared anchors no node matches. */
  readonly missing: readonly TraceTargetDescriptor[];
  /** Gone anchors some node still matches. */
  readonly present: readonly TraceTargetDescriptor[];
  /** Alerts on screen that were not there before and the recording never saw appear. */
  readonly unrecordedAlerts: readonly TraceTargetDescriptor[];
}

/**
 * The anchors that keep the recorded end state from holding on a fresh
 * observation, or undefined when it holds. It holds with every appeared
 * anchor present (some tier of it, `descriptorTiers`, so a test id
 * that churned per render is forgiven when the remaining fields still
 * identify the node, equal on every anchor field and state), no gone anchor
 * present, and no alert on screen that was not on `beforeNodes` and is not
 * one the recording saw appear. Two nodes matching one anchor are the effect
 * twice over, not an ambiguity. The report names the anchors that failed,
 * not the first ones recorded, so it says which part of the outcome did not
 * happen again.
 */
export function deltaMismatch(
  delta: RecordedDelta,
  nodes: ReadonlyMap<string, RedactedNode>,
  beforeNodes: ReadonlyMap<string, RedactedNode>,
): DeltaMismatch | undefined {
  const live = projectAnchors(nodes);
  const appeared = delta.endAnchors ?? [];
  const missing = appeared.filter((anchor) => !anchorIn(anchor, live));
  const present = (delta.goneAnchors ?? []).filter((anchor) => anchorIn(anchor, live));
  const before = projectAnchors(beforeNodes).filter((anchor) => isAlert(anchor.descriptor));
  const unrecordedAlerts = live
    .filter(
      (anchor) =>
        isAlert(anchor.descriptor) &&
        !before.some((earlier) => anchorIn(anchor.descriptor, [earlier])) &&
        !appeared.some((recorded) => anchorIn(recorded, [anchor])),
    )
    .map((anchor) => anchor.descriptor);
  return missing.length === 0 && present.length === 0 && unrecordedAlerts.length === 0 ? undefined : { missing, present, unrecordedAlerts };
}

/**
 * Whether the replay itself produced some of the recorded delta, measured
 * from `baselineNodes`, the first screen the replay saw on the route it
 * ended on: an anchor that appeared was absent there, or a gone one was
 * there. Without that, every check `deltaMismatch` makes could have held before
 * the actions that should have produced it: the screen already read the
 * outcome, and nothing the replay did is proven to have done anything. A
 * recording with no delta at all is never evidence. Undefined `baselineNodes`
 * means the replay saw no screen on that route before its last action, so
 * that action moved the route, which is the evidence.
 *
 * A control one of the trace's own actions targeted (`inputTargets`) that
 * shows on both sides of the delta, a field typed into or a switch flipped,
 * echoes the input: the replay typed, so the value is there, whatever the
 * step was for. Such echoes are evidence only when the delta holds nothing
 * else; otherwise the rest of the delta must have moved, so a subscribe
 * form typed into on a page that already read "You're subscribed" proves
 * nothing.
 */
export function deltaEvidenced(
  delta: RecordedDelta,
  baselineNodes: ReadonlyMap<string, RedactedNode> | undefined,
  inputTargets: readonly TraceTargetDescriptor[],
  truncatedBaseline?: { readonly hasTemplateValue: (text: string) => boolean },
): boolean {
  if (baselineNodes === undefined) return true;
  const appeared = delta.endAnchors ?? [];
  const gone = delta.goneAnchors ?? [];
  const echoes = inputEchoes(appeared, gone, inputTargets);
  const baseline = projectAnchors(baselineNodes);
  if (truncatedBaseline !== undefined) {
    // The list rows may have changed since recording. A strong outcome can
    // still prove the change. An input echo needs a witnessed removal.
    const template = templateOutcome(inputTargets, truncatedBaseline.hasTemplateValue);
    return (
      appeared.some((anchor) => (isAnnouncement(anchor) || template(anchor)) && !anchorIn(anchor, baseline)) ||
      gone.some((anchor) => !echoes(anchor) && anchorIn(anchor, baseline))
    );
  }
  const outcome = [...appeared, ...gone].some((anchor) => !echoes(anchor));
  const counted = (anchor: TraceTargetDescriptor) => !outcome || !echoes(anchor);
  return (
    appeared.some((anchor) => counted(anchor) && !anchorIn(anchor, baseline)) ||
    gone.some((anchor) => counted(anchor) && anchorIn(anchor, baseline))
  );
}

/** Identifies controls the trace acted on which changed value or state across the delta. */
function inputEchoes(
  appeared: readonly TraceTargetDescriptor[],
  gone: readonly TraceTargetDescriptor[],
  inputTargets: readonly TraceTargetDescriptor[],
): (anchor: TraceTargetDescriptor) => boolean {
  const targets = new Set(inputTargets.map(identityKey));
  const end = new Set(appeared.map(identityKey).filter((key) => targets.has(key)));
  const changed = new Set(gone.map(identityKey).filter((key) => end.has(key)));
  return (anchor) => changed.has(identityKey(anchor));
}

/** A control's key without what a step sets on it, its value and states: the same control before and after. */
function identityKey(descriptor: TraceTargetDescriptor): string {
  const { value: _value, states: _states, ...control } = descriptor;
  return anchorKey(control);
}

/**
 * Whether some tier of a recorded anchor equals some projected node on every
 * anchor field, and on its value and states exactly: an empty field is not
 * the field filled in, nor an unchecked switch the switch turned on. An
 * alert is compared by its shape (`alertShape`). A filter recorded as
 * closed remains present at any value or state.
 */
function anchorIn(anchor: TraceTargetDescriptor, nodes: readonly AnchorNode[]): boolean {
  const states = statesKey(anchor.states);
  const shape = isAlert(anchor) ? alertShape : (descriptor: TraceTargetDescriptor) => descriptor;
  return descriptorTiers(anchor).some((tier) =>
    nodes.some(
      (node) =>
        (anchor.controlAbsent === true || (node.descriptor.value === anchor.value && statesKey(node.descriptor.states) === states)) &&
        fieldsEqual(shape(tier), shape(node.descriptor), ANCHOR_FIELDS),
    ),
  );
}

/**
 * Anchor projections per observation: a replay checks the same end screen
 * once per poll and the start screen for every check, while the projection
 * of a node is a pure function of the node.
 */
const projections = new WeakMap<ReadonlyMap<string, RedactedNode>, readonly AnchorNode[]>();

/** Every node of an observation that can serve as an anchor, in document order. */
function projectAnchors(nodes: ReadonlyMap<string, RedactedNode>): readonly AnchorNode[] {
  const cached = projections.get(nodes);
  if (cached !== undefined) return cached;
  const anchors: AnchorNode[] = [];
  for (const node of nodes.values()) {
    const descriptor = anchorDescriptor(node);
    if (descriptor === undefined) continue;
    // An alert keyed by its shape: one whose countdown ticked while the step
    // ran stayed on screen, and is on neither side of the delta.
    const key = anchorKey(isAlert(descriptor) ? alertShape(descriptor) : descriptor);
    anchors.push({ id: node.ref.id, descriptor, key, leaf: node.children === undefined || node.children.length === 0 });
  }
  projections.set(nodes, anchors);
  return anchors;
}

/**
 * One node's anchor projection, or undefined when it could identify nothing.
 * The page identifiers of an unnamed action target are left out: an anchor
 * asks what the step made visible, and an icon appearing is a control, not
 * an outcome. An icon whose only identity is its `id`/`class` has no anchor
 * shape at all and is dropped, exactly as before those identifiers could
 * identify a replay target.
 */
function anchorDescriptor(node: RedactedNode): TraceTargetDescriptor | undefined {
  const described = describeTarget(node);
  if (described === undefined) return undefined;
  const { selector: _selector, domId: _domId, domClass: _domClass, ...anchor } = described;
  if (descriptorTiers(anchor).length === 0) return undefined;
  const states: TraceAnchorState[] = TRACE_ANCHOR_STATES.filter((state) => node.states?.[state] === true);
  const value = node.value === undefined || node.states?.secure === true ? '' : collapseText(node.value);
  return {
    ...anchor,
    ...(value === '' ? {} : { value: bound(value, MAX_TRACE_DESCRIPTOR_CHARS) }),
    ...(states.length === 0 ? {} : { states }),
  };
}

function statesKey(states: readonly TraceAnchorState[] | undefined): string {
  return states === undefined ? '' : states.join(',');
}

/**
 * Set key for one descriptor: its loosest identifying tier over the anchor
 * fields, in fixed order, and its states. Keying on the semantic tier
 * whenever it identifies the node means an app that mints test ids per
 * render cannot make every unchanged control look new after a re-render and
 * crowd the real effect out of the capped list; a node only a test id
 * identifies keeps it. The states make a control that changed state a node
 * of the delta on both sides: the switch as it was, gone, and as it is,
 * appeared; the value does the same for a field typed into.
 */
function anchorKey(descriptor: TraceTargetDescriptor): string {
  const tiers = descriptorTiers(descriptor);
  const loosest = tiers[tiers.length - 1] ?? descriptor;
  return JSON.stringify([...ANCHOR_FIELDS.map((field) => loosest[field]), descriptor.value, statesKey(descriptor.states)]);
}
