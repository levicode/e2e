/** Observation capture, redaction, and model serialization. */

import type { LocalFormResult } from './replay-form.ts';
import { referenceText } from './reference-text.ts';
import { OBSERVED_NAME_LIMIT, OBSERVED_TEXT_LIMIT } from '../engine/contract.ts';
import type { NodeRef, Observation, SemanticNode, ViewportSize } from '../engine/surface.ts';
import type { SecretLedger } from '../internal/redact.ts';
import { bound, collapseText } from '../internal/text.ts';
import { sleep } from '../internal/time.ts';
import { pixelsProvenMasked } from '../run/secrecy.ts';
import type { VisionDegradation } from '../run/steps.ts';
import type { ExecutorNode, ExecutorObservation, ExecutorPixels } from './executor.ts';
import { sizeForModel } from './pixels.ts';
import { TestError } from '../internal/errors.ts';

/** Appended when the node walk stopped at the observation byte budget. */
const TRUNCATION_MARKER = '[observation truncated at the resolved observation byte limit: interactive nodes are prioritized]';
/** Appended when the engine reported its tree incomplete and the byte budget did not cut it further. */
const ENGINE_TRUNCATION_MARKER = '[observation truncated: the engine stopped listing nodes at its limit]';
/** Missing semantics are unknown, including on a surface that appears empty. */
const UNAVAILABLE_TREE_MARKER = '[semantic capture unavailable: no nodes were read; previous node ids are no longer valid. Use the screenshot when one is attached, never infer absence from this listing]';

/** Why pixels the caller asked for are not part of this observation. */
type PixelsWithheld = 'MASKING_UNPROVEN';

export type AgentObservation = AgentObservationMetadata & (
  | {
      readonly kind: 'semantic';
      readonly nodes: ReadonlyMap<string, RedactedNode>;
      readonly parents: ReadonlyMap<string, string>;
      readonly tree: RedactedNode;
      readonly truncated: boolean;
      /** The engine omitted nodes, independently of the model's text budget. */
      readonly treeTruncated?: true;
      /** The engine's measured keyboard state; `false` when it measured none, absent only when it did not measure. */
      readonly keyboardVisible?: boolean | undefined;
      readonly pixels?: ExecutorPixels | undefined;
      readonly pixelsWithheld?: PixelsWithheld | undefined;
    }
  | {
      readonly kind: 'pixels';
      readonly pixels: ExecutorPixels;
    }
);

/** An observation whose node references can be resolved or described. */
export type SemanticAgentObservation = Extract<AgentObservation, { kind: 'semantic' }>;

/** Identity, geometry, and redacted prose shared by both evidence variants. */
interface AgentObservationMetadata {
  readonly replayControls?: NonNullable<Observation['replayControls']>;
  /** Internal stable viewport capability; omitted from executor/model observations. */
  readonly viewportRef?: NodeRef;
  /** Opaque live-element namespace, not rendered or sent to the model. */
  readonly identityScope?: string;
  /** Where the surface was when captured, when the platform has a location. */
  readonly location?: string;
  /** Location projected to path and query when it is a URL, otherwise kept opaque. */
  readonly path?: string;
  readonly revision: string;
  /** Redacted, size-bounded serialization sent to the model. */
  readonly text: string;
  readonly bytes: number;
  readonly viewport: ViewportSize;
  /** Native observation phase durations in milliseconds, when the engine reports them. */
  readonly phases?: Readonly<Record<string, number>>;
}

/**
 * Turns one raw engine observation into redacted model input.
 *
 * Pixels whose masking the engine cannot prove (fewer masked regions than
 * secure nodes) are withheld before they reach a model or disk; the semantic
 * tree never carries secure values. Every string of every node is redacted
 * once, here (`redactNode`): registered secret values are replaced by their
 * stable secret name, and so is the leading part of one a field the engine
 * cut at its limit ends with. A field holding one keeps no selection, as a
 * secure field keeps none.
 */
export function prepareObservation(
  observation: Observation,
  options: {
    redact: (text: string) => string;
    /** `redact` for a field cut at its observed limit (`SecretLedger.redactCut`). */
    redactCut: (text: string) => string;
    maxBytes: number;
    /** Grants pixel-only evidence; omit when this consumer cannot use it. */
    pixelsAllowed?: boolean;
    /** The app base URL's origin: link targets on it render as paths, which navigation resolves against it. */
    appOrigin?: string | undefined;
  },
): AgentObservation {
  const location = observation.location === undefined ? undefined : options.redact(observation.location);
  const path = location === undefined ? undefined : observationPath(location);
  const metadata = {
    ...(observation.kind === 'semantic' && !observation.truncated && observation.replayControls !== undefined ? { replayControls: observation.replayControls } : {}),
    revision: observation.revision,
    ...(observation.viewportRef === undefined ? {} : { viewportRef: observation.viewportRef }),
    ...(observation.identityScope === undefined ? {} : { identityScope: observation.identityScope }),
    ...(location === undefined ? {} : { location }),
    ...(path === undefined ? {} : { path }),
    viewport: observation.viewport,
    ...(observation.phases === undefined ? {} : { phases: observation.phases }),
  };
  const pixels = clearPixels(observation);
  if (observation.kind === 'pixels') {
    if (options.pixelsAllowed !== true || pixels.cleared === undefined) {
      throw new TestError('UNSUPPORTED_CAPABILITY', 'semantic capture is unavailable and no permitted, proven-masked screenshot can replace it');
    }
    return {
      ...metadata,
      kind: 'pixels',
      text: UNAVAILABLE_TREE_MARKER,
      bytes: new TextEncoder().encode(UNAVAILABLE_TREE_MARKER).byteLength,
      pixels: pixels.cleared,
    };
  }
  const tree = redactNode(observation.tree, options);
  const nodes = new Map<string, RedactedNode>();
  const parents = new Map<string, string>();
  indexNodes(tree, nodes, parents);

  const lines: string[] = [];
  const encoder = new TextEncoder();
  // The marker is reserved up front so a truncated observation still fits the
  // budget; the budget is what keeps the request under the token ceiling. The
  // first pass reserves the marker it would append, exactly as before: an
  // engine-truncated tree that fit under that reservation stays whole.
  const markerFor = (cut: boolean): string | undefined => {
    if (cut) return TRUNCATION_MARKER;
    return observation.truncated === true ? ENGINE_TRUNCATION_MARKER : undefined;
  };
  const markerBytes = encoder.encode(`${markerFor(false) ?? TRUNCATION_MARKER}\n`).byteLength;
  let budget = Math.max(0, options.maxBytes - markerBytes);
  let bytes = 0;
  let cutByBudget = false;
  let omitted = false;
  // Measured once per node: the priority pass and the fill pass render the
  // same line, and a line's size includes its newline.
  const metrics = new Map<RedactedNode, MeasuredLine>();
  const positions = new Map<string, string>();
  const notePositions = (node: RedactedNode): void => {
    const actions = (node.children ?? []).filter(isAnonymousClickable);
    if (actions.length > 1) {
      actions.forEach((child, index) => positions.set(child.ref.id, `${index + 1}/${actions.length}`));
    }
    for (const child of node.children ?? []) notePositions(child);
  };
  notePositions(tree);
  // The nearest container that holds one text and one unnamed control names it;
  // post-order, so an outer container cannot claim a control its own child groups.
  const owners = new Map<string, string>();
  const noteOwners = (node: RedactedNode): void => {
    for (const child of node.children ?? []) noteOwners(child);
    const sole = soleControl(node);
    if (sole !== undefined && !owners.has(sole.control.ref.id)) owners.set(sole.control.ref.id, sole.label);
  };
  noteOwners(tree);
  const lineOf = (node: RedactedNode, depth: number): MeasuredLine => {
    let measured = metrics.get(node);
    if (measured === undefined) {
      const line = formatNode(node, depth, options.appOrigin, positions.get(node.ref.id), owners.get(node.ref.id));
      measured = { line, size: encoder.encode(`${line}\n`).byteLength };
      metrics.set(node, measured);
    }
    return measured;
  };

  const emit = (node: RedactedNode, depth: number): void => {
    if (cutByBudget) return;
    const { line, size } = lineOf(node, depth);
    if (lines.length > 0 && bytes + size > budget) {
      cutByBudget = true;
      return;
    }
    bytes += size;
    lines.push(line);
    for (const child of node.children ?? []) emit(child, depth + 1);
  };
  emit(tree, 0);
  // A page that fits needs no policy. When it does not, spend the budget on
  // the controls the model can act on and the ancestors that place them, then
  // fill what is left with the rest of the tree in order. Cutting in document
  // order alone hides every control past the cut — often the ones below the
  // fold, which is exactly what the model must still be able to address.
  if (cutByBudget) {
    // A budget cut always appends the truncation marker, which is longer than
    // the engine marker an engine-truncated tree reserved above.
    budget = Math.max(0, options.maxBytes - encoder.encode(`${TRUNCATION_MARKER}\n`).byteLength);
    const selected = new Set<RedactedNode>();
    const required = selectInteractiveContext(tree, 0, lineOf, selected).bytes;
    if (selected.size > 0) {
      lines.length = 0;
      bytes = 0;
      cutByBudget = false;
      let remaining = required;
      const fill = (node: RedactedNode, depth: number): void => {
        if (cutByBudget) return;
        const { line, size } = lineOf(node, depth);
        if (!selected.has(node) && lines.length > 0 && bytes + size + remaining > budget) {
          // Nothing in this subtree is selected, so leaving it out loses no
          // control. It is kept only while the bytes the selection still
          // needs stay reserved.
          omitted = true;
          return;
        }
        if (lines.length > 0 && bytes + size > budget) {
          cutByBudget = true;
          return;
        }
        bytes += size;
        if (selected.has(node)) remaining -= size;
        lines.push(line);
        for (const child of node.children ?? []) fill(child, depth + 1);
      };
      fill(tree, 0);
    } else {
      // No control to prioritize: cut in document order under the marker the
      // cut will actually append.
      lines.length = 0;
      bytes = 0;
      cutByBudget = false;
      emit(tree, 0);
    }
  }
  const marker = markerFor(cutByBudget || omitted);
  if (marker !== undefined) lines.push(marker);
  const truncated = marker !== undefined;

  const text = lines.join('\n');
  // Every emitted line was measured with its newline; the join has one fewer
  // and the marker was measured up front, so the size is known without a
  // second pass over the whole tree text.
  const textBytes = Math.max(0, bytes + (marker === undefined ? 0 : encoder.encode(`${marker}\n`).byteLength) - 1);
  return {
    ...metadata,
    kind: 'semantic',
    text,
    bytes: textBytes,
    nodes,
    parents,
    tree,
    truncated,
    ...(observation.truncated ? { treeTruncated: true as const } : {}),
    ...(observation.keyboardVisible === undefined ? {} : { keyboardVisible: observation.keyboardVisible }),
    ...(pixels.cleared === undefined ? {} : { pixels: pixels.cleared }),
    ...(pixels.withheld === undefined ? {} : { pixelsWithheld: pixels.withheld }),
  };
}

/** One rendered node line, measured with the newline the listing adds. */
interface MeasuredLine {
  readonly line: string;
  readonly size: number;
}

/**
 * Selects every node the model can act on by id and every ancestor that gives
 * it its place in the listing, together with the bytes their lines need. An
 * action node without its ancestors cannot be addressed from the listing alone,
 * so the chain is part of the selection; nothing else is. The caller spends
 * what the selection leaves on the rest of the tree in document order.
 */
function selectInteractiveContext(
  node: RedactedNode,
  depth: number,
  lineOf: (node: RedactedNode, depth: number) => MeasuredLine,
  selected: Set<RedactedNode>,
): { readonly bytes: number; readonly interactive: boolean } {
  let bytes = 0;
  let interactive = isActionable(node);
  for (const child of node.children ?? []) {
    const childContext = selectInteractiveContext(child, depth + 1, lineOf, selected);
    bytes += childContext.bytes;
    interactive = interactive || childContext.interactive;
  }
  if (interactive) {
    selected.add(node);
    bytes += lineOf(node, depth).size;
  }
  return { bytes, interactive };
}

/**
 * States an engine reports as evidence that a node without an interactive role
 * acts. The web engine marks a retained anonymous action target `clickable`
 * (pointer, click, tab-stop, or editable evidence); the line renders that
 * state, and the node is addressed by id like a named control.
 */
const ACTIONABLE_STATES: ReadonlySet<string> = new Set(['clickable']);

/**
 * Whether the model can act on this node by id: its role is one
 * `INTERACTIVE_ROLES` names, or an engine-reported state proves it acts even
 * though the role vocabulary does not name it. The state is read generically
 * because the public state vocabulary does not name every state an engine may
 * prove; `describeNode` renders the same true states verbatim.
 */
export function isActionable(node: RedactedNode): boolean {
  if (INTERACTIVE_ROLES.has(node.role ?? '')) return true;
  return Object.entries(node.states ?? {}).some(([state, value]) => value === true && ACTIONABLE_STATES.has(state));
}

/** What redacts a node: whole values, and the leading part of one a cut field ends with. */
export type NodeRedaction = Pick<SecretLedger, 'redact' | 'redactCut'>;

declare const REDACTED: unique symbol;

/**
 * A semantic node every string of which has passed the attempt's secret
 * ledger (`redactNode`). Model-facing text and executor trees render only
 * from this shape, so a node no redaction touched cannot reach them.
 */
export interface RedactedNode extends Omit<SemanticNode, 'children'> {
  readonly [REDACTED]: true;
  readonly children?: readonly RedactedNode[];
}

type NodeField = Exclude<keyof SemanticNode, 'children'>;

/** One field's redaction: its value with every secret taken out, or undefined to drop it. */
type FieldRedaction<Field extends NodeField> = (
  value: NonNullable<SemanticNode[Field]>,
  node: SemanticNode,
  redaction: NodeRedaction,
) => SemanticNode[Field] | undefined;

/** Leaves a field the engine fills from a closed set (an enum, booleans, numbers) or mints itself as it is. */
const keep = <Value>(value: Value): Value => value;

/**
 * How each field of a node is redacted, one entry per field of
 * `SemanticNode`: a field added to the contract does not compile until it
 * says how its text is redacted, and a key an engine sends that the
 * contract does not name is dropped. Every string passes through
 * `redactText`. A secure node keeps no value or selection, and a selection
 * that may show part of a secret is dropped, as a secure field's is. The ref
 * is the engine's own handle, sent back to it to act, never page text.
 */
const NODE_FIELDS: { readonly [Field in NodeField]-?: FieldRedaction<Field> } = {
  ref: keep,
  role: (role, _node, redaction) => redactText(role, redaction),
  name: (name, _node, redaction) => redactText(name, redaction, OBSERVED_NAME_LIMIT),
  text: (text, _node, redaction) => redactText(text, redaction, OBSERVED_TEXT_LIMIT),
  value: (value, node, redaction) => (node.states?.secure === true ? undefined : redactText(value, redaction, OBSERVED_TEXT_LIMIT)),
  selection: (selection, node, redaction) =>
    node.states?.secure === true || selectionMayHoldSecret(node, selection, redaction)
      ? undefined
      : redactText(selection, redaction, OBSERVED_TEXT_LIMIT),
  testId: (testId, _node, redaction) => redactText(testId, redaction),
  inputPurpose: keep,
  states: keep,
  level: keep,
  attributes: (attributes, _node, redaction) =>
    Object.fromEntries(Object.entries(attributes).map(([key, value]) => [redactText(key, redaction), redactText(value, redaction)])),
  rect: keep,
  selector: (selector, _node, redaction) => redactText(selector, redaction),
  framePath: (framePath, _node, redaction) => framePath.map((selector) => redactText(selector, redaction)),
};

/**
 * The node and its subtree with every secret taken out of every field
 * (`NODE_FIELDS`), before any consumer reads it: the model's text, the
 * executor's tree, cache descriptors and anchors, failure evidence.
 */
export function redactNode(node: SemanticNode, redaction: NodeRedaction): RedactedNode {
  const redacted: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(node)) {
    if (field === 'children' || value === undefined || !Object.hasOwn(NODE_FIELDS, field)) continue;
    const redactValue = NODE_FIELDS[field as NodeField] as FieldRedaction<NodeField>;
    const result = redactValue(value as never, node, redaction);
    if (result !== undefined) redacted[field] = result;
  }
  if (node.children !== undefined) redacted['children'] = node.children.map((child) => redactNode(child, redaction));
  // oxlint-disable-next-line e2e/no-chained-type-assertions -- mints the phantom REDACTED brand once every field passed NODE_FIELDS
  return redacted as unknown as RedactedNode;
}

/**
 * An earlier capture's nodes redacted again through the ledger as it is now,
 * each on its own fields, then linked to its redacted-again children, so the
 * tree keeps its shape (which nodes are leaves) without a subtree redacted
 * once per ancestor. A secret a provider resolved after the capture masks
 * text the capture still shows, so the two captures read alike wherever the
 * screen did not change. Redacting redacted text changes nothing else: a
 * marker is never read again.
 */
export function redactNodesAgain(
  nodes: ReadonlyMap<string, RedactedNode>,
  redaction: NodeRedaction,
): ReadonlyMap<string, RedactedNode> {
  const again = new Map<string, { children?: readonly RedactedNode[] } & RedactedNode>();
  for (const [id, { children: _children, ...fields }] of nodes) again.set(id, redactNode(fields, redaction));
  for (const [id, { children }] of nodes) {
    const node = again.get(id);
    if (node === undefined || children === undefined) continue;
    node.children = children.map((child) => again.get(child.ref.id)).filter((child) => child !== undefined);
  }
  return again;
}

/**
 * One observed string with every secret taken out, in the form it is written
 * and in the one-line form a line, a descriptor, or an anchor shows it
 * (`collapseText`). A field exactly as long as `limit`, and so possibly cut
 * there, passes through `redactCut`: a secret the cut stopped partway through
 * leaves a leading part at the end that no whole value matches. A shorter
 * field is whole, and so is a longer one (a native input's value, which no
 * engine cuts); both pass through `redact`. A field whose collapsed form
 * still holds a secret (the whitespace inside a value widened) is kept
 * collapsed and redacted, so no later collapse brings the value back.
 */
function redactText(text: string, redaction: NodeRedaction, limit?: number): string {
  const pass = text.length === limit ? redaction.redactCut : redaction.redact;
  const redacted = pass(text);
  const collapsed = collapseText(redacted);
  if (collapsed === redacted) return redacted;
  const read = pass(collapsed);
  return read === collapsed ? redacted : read;
}

/**
 * Whether a node's selection may show part of a secret, which no whole-value
 * match sees in it: its value or text holds one, whole or cut short at the
 * end; or one of them was cut and the selection lies in neither, so it may
 * come from the cut-off rest, which the runner never sees. The page never
 * learns the secrets: the check is redaction changing the field.
 */
function selectionMayHoldSecret(node: SemanticNode, selection: string, redaction: NodeRedaction): boolean {
  const fields = [node.value, node.text].filter((text) => text !== undefined);
  const cut = (text: string): boolean => text.length === OBSERVED_TEXT_LIMIT;
  if (fields.some((text) => redactText(text, redaction, OBSERVED_TEXT_LIMIT) !== text)) return true;
  return fields.some(cut) && !fields.some((text) => text.includes(selection));
}

/**
 * Trace and executor locations use the same capture, without a second engine
 * call: the address without its origin. What the fragment means, an anchor or
 * the route of an app that routes in it, is `cache/route.ts`'s to decide.
 */
function observationPath(location: string): string {
  if (!URL.canParse(location)) return location;
  const url = new URL(location);
  return `${url.pathname}${url.search}${url.hash}`;
}

/** Phase metrics describe a node count only when the capture actually read nodes. */
export function observationDetail(observation: AgentObservation): { count?: number; bytes: number; phases?: Readonly<Record<string, number>> } {
  return {
    bytes: observation.bytes,
    ...(observation.kind === 'semantic' ? { count: observation.nodes.size } : {}),
    ...(observation.phases === undefined ? {} : { phases: observation.phases }),
  };
}

/**
 * Clears captured pixels for model input, or withholds them.
 *
 * Every secure node the engine observed must be covered by a masked region.
 * When it is not, the engine masked less than it saw and the image cannot be
 * proven redacted, so it is dropped exactly like an incompletely redacted
 * artifact — the semantic tree still goes out.
 */
function clearPixels(observation: Observation): {
  cleared?: ExecutorPixels;
  withheld?: PixelsWithheld;
} {
  const pixels = observation.pixels;
  if (pixels === undefined) return {};
  if (!pixelsProvenMasked(observation.redaction)) return { withheld: 'MASKING_UNPROVEN' };
  return { cleared: { ...pixels, maskedRegionCount: observation.redaction.maskedRegionCount } };
}

/**
 * Whether requested pixels become model input, decided once per observation
 * for every tier that asks: a tainted viewport (a secret filled this attempt)
 * is denied first, since the secret may be anywhere on screen; then the
 * capture's own reasons; then the pixels themselves.
 */
export function pixelsForModel(
  observation: AgentObservation,
  tainted: boolean,
): { readonly pixels: ExecutorPixels } | { readonly withheld: VisionDegradation } {
  if (tainted) return { withheld: 'PIXEL_TAINTED' };
  if (observation.pixels === undefined) {
    return { withheld: observation.kind === 'semantic' ? observation.pixelsWithheld ?? 'UNSUPPORTED_CAPABILITY' : 'UNSUPPORTED_CAPABILITY' };
  }
  // Sized here, once per observation a model receives, not per capture: the
  // settle loop captures several times per action and only digests the bytes.
  return { pixels: sizeForModel(observation.pixels) };
}

/**
 * Roles the model can act on by id: the controls a hit-tested point resolves
 * to, and the lines that mark a screen as one the tree can drive at all.
 */
export const INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'slider',
  'spinbutton',
  'treeitem',
]);

/**
 * How many listed nodes the model could act on by id, read off the rendered
 * lines. A screen with none is one the tree cannot describe (a canvas, a
 * game, a native surface the platform exposes no semantics for), and the
 * model needs pixels from the first turn rather than a round trip to discover
 * that. Lives next to `formatNode` so the line grammar keeps one owner.
 */
export function interactiveNodeCount(observation: Pick<ExecutorObservation, 'text'>): number {
  let count = 0;
  for (const line of observation.text.split('\n')) {
    const role = /^\s*[#@]\S+ (\S+)/.exec(line)?.[1];
    if (role !== undefined && INTERACTIVE_ROLES.has(role)) count += 1;
  }
  return count;
}

/**
 * Projects a redacted tree onto the executor-facing node shape, the fields
 * the text serialization renders, with a link target bounded as a line
 * bounds it: a target on `appOrigin` keeps that origin and loses no more of
 * its path than the line does. Selectors stay behind — they are relocation
 * material for the trace cache, not something a brain reasons about.
 */
export function projectTree(node: RedactedNode, appOrigin?: string): ExecutorNode {
  const attributes =
    node.attributes === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(node.attributes).map(([key, value]) => [key, key === 'href' ? treeHref(value, appOrigin) : value]),
        );
  return {
    id: node.ref.id,
    ...(node.role === undefined ? {} : { role: node.role }),
    ...(node.name === undefined ? {} : { name: node.name }),
    ...(node.text === undefined ? {} : { text: node.text }),
    ...(node.value === undefined ? {} : { value: node.value }),
    ...(node.selection === undefined ? {} : { selection: node.selection }),
    ...(node.inputPurpose === undefined ? {} : { inputPurpose: node.inputPurpose }),
    ...(node.states === undefined ? {} : { states: node.states }),
    ...(attributes === undefined ? {} : { attributes }),
    ...(node.rect === undefined ? {} : { rect: node.rect }),
    ...(node.framePath === undefined ? {} : { framePath: node.framePath }),
    ...(node.children === undefined ? {} : { children: node.children.map((child) => projectTree(child, appOrigin)) }),
  };
}

/** Depth beyond this renders flat; deep chrome must not buy tokens with spaces. */
const MAX_INDENT_DEPTH = 10;

/** Longest container text shown as an unnamed control's `in=` context. */
const MAX_OWNER_CHARS = 80;

/** Link target UTF-16 units a line shows; a longer target is cut there and ends with `…`. */
const MAX_HREF_LENGTH = 256;

/**
 * Renders one node as `reference role "name" text="..." value="..." selection="..." [states]`. Role-less text
 * holders omit the role token entirely: on a large screen they are half the
 * lines, and the model needs their text, not a filler word. A link target on
 * `appOrigin`, the app base URL's, renders as its path.
 */
/**
 * Whether a node is an unnamed action target, the only node that needs a
 * disambiguator: a named or text-bearing control already says what it is. The
 * model-facing line disambiguates it by the page's own `id` and `class`, and
 * the trace recorder projects the same facts into a replay target
 * (`describeTarget`), so the model and a later replay read one vocabulary.
 */
export function isAnonymousClickable(node: RedactedNode): boolean {
  // `clickable` is an engine-reported state outside the public vocabulary the
  // SemanticNode type names; the reader still renders it generically.
  const states = (node.states ?? {}) as Readonly<Record<string, boolean>>;
  return states['clickable'] === true
    && (node.role === undefined || node.role === '')
    && (node.name === undefined || node.name === '')
    && (node.text === undefined || node.text === '')
    && (node.testId === undefined || node.testId === '');
}

/** The one text and unnamed control a container groups, when it holds exactly one of each. */
export interface SoleControl {
  readonly control: RedactedNode;
  readonly label: string;
}

/**
 * The one text and unnamed control a container groups when it holds exactly
 * one of each: a tag chip's label beside its remove icon, which the engine
 * may flatten into the same parent. The label is the control's context, not
 * its name; a container that holds many texts or many unnamed controls (a
 * list, a dialog, a page) is not this shape and names nothing.
 */
export function soleControl(container: RedactedNode): SoleControl | undefined {
  // A page-level container (a document, a dialog, a named row) is never a
  // chip, and naming its one control after a stray text would invent an
  // association; only a plain role-less grouping element is this shape.
  const role = container.role ?? '';
  if (role !== '' && role !== 'generic' && role !== 'none') return undefined;
  const labels = new Set<string>();
  const controls: RedactedNode[] = [];
  let ambiguous = false;
  const visit = (node: RedactedNode): void => {
    if (ambiguous) return;
    // An unnamed control's own content is not a label for its container.
    if (isAnonymousClickable(node)) {
      controls.push(node);
      if (controls.length > 1) ambiguous = true;
      return;
    }
    // A second control here means the text may name that control, not this one.
    if (isActionable(node)) {
      ambiguous = true;
      return;
    }
    const label = collapseText(node.text ?? node.name ?? '').trim();
    if (label !== '') labels.add(label);
    if (labels.size > 1) {
      ambiguous = true;
      return;
    }
    for (const child of node.children ?? []) visit(child);
  };
  for (const child of container.children ?? []) visit(child);
  const label = labels.values().next().value;
  if (ambiguous || controls.length !== 1 || label === undefined) return undefined;
  return { control: controls[0]!, label };
}

export function formatNode(node: RedactedNode, depth: number, appOrigin?: string, position?: string, owner?: string): string {
  const description = describeNode(node, appOrigin, new Set(), position, owner);
  return `${' '.repeat(Math.min(depth, MAX_INDENT_DEPTH))}${referenceText(node.ref.id)}${description === '' ? '' : ` ${description}`}`;
}

/**
 * One node as a line names it, without its id or indent: role, name, text,
 * the disambiguators, value, and the states that hold. `ignoreStates` leaves
 * out states a reader comparing two screens does not count as a change
 * (focus moves with every action).
 */
export function describeNode(node: RedactedNode, appOrigin?: string, ignoreStates: ReadonlySet<string> = new Set(), position?: string, owner?: string): string {
  const parts: string[] = [];
  if (node.role !== undefined && node.role !== '') parts.push(node.role);
  if (node.name !== undefined && node.name !== '') parts.push(JSON.stringify(node.name));
  const text = node.text === undefined ? '' : collapseText(node.text);
  if (text !== '' && text !== node.name) parts.push(`text=${JSON.stringify(text)}`);
  // Disambiguators the model needs when role and name repeat. The engine has
  // already reduced href to origin and path.
  if (node.testId !== undefined && node.testId !== '') parts.push(`testid=${JSON.stringify(node.testId)}`);
  const href = node.attributes?.['href'];
  if (href !== undefined && href !== '') parts.push(`href=${JSON.stringify(renderHref(href, appOrigin))}`);
  const placeholder = node.attributes?.['placeholder'];
  if (placeholder !== undefined && placeholder !== '' && (node.name ?? '') === '') {
    parts.push(`placeholder=${JSON.stringify(placeholder)}`);
  }
  if (isAnonymousClickable(node)) {
    // Page-authored identifiers and the target's order among the anonymous
    // actions in its group. Both are DOM facts, not labels: an icon class may
    // name the glyph the page drew, and the ordinal places the target without
    // claiming what it does.
    const id = node.attributes?.['id'];
    if (id !== undefined && id !== '') parts.push(`id=${JSON.stringify(collapseText(id).slice(0, 200))}`);
    const className = node.attributes?.['class'];
    if (className !== undefined && className !== '') parts.push(`class=${JSON.stringify(collapseText(className).slice(0, 200))}`);
    for (const [key, value] of Object.entries(node.attributes ?? {}).filter(([attribute]) => attribute.startsWith('aria-')).slice(0, 4)) {
      if (value !== '') parts.push(`${key}=${JSON.stringify(collapseText(value).slice(0, 120))}`);
    }
    // The label of the container that holds this one control and one text.
    if (owner !== undefined) parts.push(`in=${JSON.stringify(bound(collapseText(owner), MAX_OWNER_CHARS))}`);
    if (position !== undefined) parts.push(`nth=${position}`);
  }
  if (node.states?.secure === true) {
    parts.push('value=<secure>');
  } else if (node.value !== undefined && node.value !== '') {
    parts.push(`value=${JSON.stringify(node.value)}`);
  }
  // What a Shift+Arrow press selected: without it the model extends a
  // selection blind and cannot tell one word from its neighbour. Rendered
  // verbatim (escaped), since a selected space or newline is a selection too.
  if (node.selection !== undefined && node.selection !== '') {
    parts.push(`selection=${JSON.stringify(node.selection)}`);
  }
  if (node.inputPurpose !== undefined && node.inputPurpose !== 'none') {
    parts.push(`purpose=${node.inputPurpose}`);
  }
  const states = Object.entries(node.states ?? {})
    .filter(([key, value]) => value === true && !ignoreStates.has(key))
    .map(([key]) => key);
  if (states.length > 0) parts.push(`[${states.join(' ')}]`);
  return parts.join(' ');
}

/**
 * A link target as a line shows it: a path when it is on the app's origin,
 * the one a navigation to a path resolves against, else the whole URL, since
 * a path on another site would send the model back to the app. Bounded by
 * `boundHref`, after redaction.
 */
function renderHref(href: string, appOrigin: string | undefined): string {
  return boundHref(onOrigin(href, appOrigin) ? href.slice(appOrigin.length) : href);
}

/** A link target as an executor tree carries it: absolute, and bounded exactly as `renderHref` bounds the line. */
function treeHref(href: string, appOrigin: string | undefined): string {
  return onOrigin(href, appOrigin) ? `${appOrigin}${renderHref(href, appOrigin)}` : boundHref(href);
}

/** Whether a link target is on `origin`. */
function onOrigin(href: string, origin: string | undefined): origin is string {
  return origin !== undefined && href.startsWith(`${origin}/`);
}

/**
 * A redacted link target cut at `MAX_HREF_LENGTH` with a trailing `…`, so a
 * cut target never reads as whole; the cut never splits a surrogate pair.
 * Redaction runs first, so the cut never leaves part of a secret.
 */
function boundHref(href: string): string {
  if (href.length <= MAX_HREF_LENGTH) return href;
  const end = /[\uD800-\uDBFF]/.test(href.charAt(MAX_HREF_LENGTH - 1)) ? MAX_HREF_LENGTH - 1 : MAX_HREF_LENGTH;
  return `${href.slice(0, end)}…`;
}

/**
 * What the screen looks like, independent of which observation looked at it.
 *
 * Three things are dropped. Node ids, because an engine may mint them per
 * observation, so two looks at a screen that has not moved would never render
 * identically. The focus state, because focus moves on its own — the platform
 * settling it after load, a script claiming it, a widget stealing it — without
 * the screen having changed in any way a judgment could answer differently
 * about. And clock-like values, because a ticking clock or countdown would
 * make every screen look changed: it would end the wait for an action's
 * effect on the first tick and keep a settle from ever seeing two looks agree.
 *
 * Lives next to `formatNode` so the line grammar keeps one owner.
 */
export function observationShape(observation: AgentObservation): string | undefined {
  if (observation.kind === 'pixels') return undefined;
  const text = observation.text
    .replaceAll(/(^|\n)(\s*)[#@]\S+/g, '$1$2')
    .replaceAll(/ \[([^\]]*)\]/g, (_match, states: string) => {
      const stable = states.split(' ').filter((state) => state !== 'focused');
      return stable.length === 0 ? '' : ` [${stable.join(' ')}]`;
    })
    .replaceAll(CLOCK_PATTERN, '<time>');
  // A capture taken with pixels is shaped by them too: on a canvas, a map, or
  // a game the tree never moves, and without the pixels every action would
  // wait out the whole change window and then be reported as having done
  // nothing. A digest keeps the shape a string and the comparison cheap.
  const pixels = observation.pixels;
  return pixels === undefined ? text : `${text}\n<pixels ${pixelDigest(pixels.data)}>`;
}

/**
 * FNV-1a over the image bytes: fast, and equal frames encode to equal bytes.
 * The screen presenter compares consecutive screenshots with it too.
 */
export function pixelDigest(bytes: Uint8Array): string {
  let hash = 0x811c9dc5;
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16);
}

/** `12:05`, `0:59`, `23:59:59`: a value that changes on its own once a second or minute. */
const CLOCK_PATTERN = /\b\d{1,2}:\d{2}(?::\d{2})?\b/g;

/**
 * The shape an action's effect is waited for against. On a screen the tree
 * describes (any interactive node listed), the tree alone: a screenshot moves
 * on a focus ring or a hover the moment a control is tapped, and a change
 * wait that read that as the effect would return the old page as if the tap
 * had already landed. On a screen the tree cannot describe (a canvas, a
 * game) the pixels are the only place an effect can show, so they count.
 */
export function changeShape(observation: AgentObservation): string | undefined {
  if (observation.kind === 'pixels') return undefined;
  if (interactiveNodeCount(observation) > 0) return observationShape({ ...observation, pixels: undefined });
  return observationShape(observation);
}

/** Poll interval for shape-stability settling. */
const SETTLE_POLL_MS = 75;

/** What a settle loop needs from its step: the remaining clock and cancellation. */
interface SettleClock {
  remainingMs(): number;
  readonly signal: AbortSignal;
}

/**
 * The shape the screen had when the preceding action was resolved, and
 * the deadline for the screen to leave it: the action's settle policy
 * (`settle-policy.ts`) decides the window, armed once the action commits.
 */
export interface PendingChange {
  readonly shape: string;
  readonly deadlineMs: number;
}

/** The waits of one settle, decided by the caller; the loop itself keeps no defaults for them. */
export interface SettleOptions<T> {
  /**
   * The pre-action shape to leave first, when an action is pending. The
   * settle waits, bounded by its window, for the shape to differ from it, so
   * an action's result is read after its effect rather than before.
   */
  readonly changedFrom?: PendingChange | undefined;
  /** The shape `changedFrom` is compared against; defaults to `shapeOf`. */
  readonly changeShapeOf?: ((value: T) => string | undefined) | undefined;
  /**
   * Whether a capture is a screen in transition rather than a screen: an
   * empty document between two pages, say. After an action, such a capture
   * satisfies neither the change wait nor the subsequent stability check.
   */
  readonly transitional?: ((value: T) => boolean) | undefined;
  /**
   * How long the loop proves the new shape holds still: captures a poll
   * apart until two agree, or this runs out. Zero reads the first capture
   * past the change wait as it is.
   */
  readonly stableWaitMs: number;
  readonly pollMs?: number | undefined;
  /** Positive evidence from a fresh capture can settle a local replay transition. */
  readonly local?: { readonly opening?: boolean; match(value: T): LocalFormResult; accepted(): void };
  /** Whether the first fresh sample matches a recent, comparable live look. */
  readonly prior?: {
    readonly capturedAt: number;
    readonly matches: (value: T, shape: string) => boolean;
  };
}

/**
 * Captures until the screen shape holds still, bounded by a short ceiling and
 * the step clock. An observation taken right after an action can be a
 * snapshot the app is still reacting to — a fetch-backed mutation re-renders
 * long after the action resolves — and acting or judging on it repeats
 * actions and passes steps on pre-render state. The executor-facing observe
 * (act.ts) settles through this loop, and replay's pre-action looks and the
 * cache session's probes reach it through that same observe, so the pacing
 * can never drift between them.
 *
 * With `changedFrom`, the loop has two phases: first it waits for the shape
 * to leave the pre-action one (a navigation committing, a route swapping the
 * body, a submit rendering), then it waits for the new shape to hold still.
 * A screen that never leaves the pre-action shape is returned as it is once
 * the change wait runs out. Two matching, non-transitional captures from
 * that wait can already establish stability. Evidence with no comparable
 * shape returns immediately; another capture cannot establish semantic
 * stability while semantics are unavailable.
 */
export async function settleObservation<T>(
  capture: () => Promise<T>,
  shapeOf: (value: T) => string | undefined,
  clock: SettleClock,
  options: SettleOptions<T>,
): Promise<T> {
  const pollMs = options.pollMs ?? SETTLE_POLL_MS;
  const transitional = options.transitional ?? (() => false);
  const changedFrom = options.changedFrom;
  const prior = changedFrom === undefined && options.stableWaitMs > 0 ? options.prior : undefined;
  let comparePrior = false;
  if (prior !== undefined) {
    const age = Date.now() - prior.capturedAt;
    const spacing = pollMs - age;
    if (age >= 0 && age <= options.stableWaitMs && spacing > 0 && clock.remainingMs() > spacing) {
      await sleep(spacing, clock.signal);
    }
    // A delayed timer or a clock change must not revive an expired sample.
    const atCapture = Date.now() - prior.capturedAt;
    comparePrior = atCapture >= pollMs && atCapture <= options.stableWaitMs;
  }
  let value = await capture();
  let shape = shapeOf(value);
  if (shape === undefined) return value;
  if (comparePrior && prior !== undefined) {
    const age = Date.now() - prior.capturedAt;
    if (age >= pollMs && age <= options.stableWaitMs && prior.matches(value, shape) && !transitional(value)) return value;
  }
  if (options.local !== undefined && (changedFrom !== undefined || options.local.opening) && !transitional(value)) {
    const ready = options.local.match(value);
    if (ready === 'ready') {
      options.local.accepted();
      return value;
    }
    if (ready !== undefined && clock.remainingMs() > pollMs) {
      await sleep(pollMs, clock.signal);
      const second = await capture();
      const next = shapeOf(second);
      const confirmed = next === shape && !transitional(second) ? options.local.match(second) : undefined;
      if (typeof confirmed === 'object' && confirmed.stableTarget === ready.stableTarget) {
        options.local.accepted();
        return second;
      }
      value = second;
      shape = next;
      if (shape === undefined) return value;
    }
  }
  if (changedFrom !== undefined) {
    const changeShapeOf = options.changeShapeOf ?? shapeOf;
    let inTransition = transitional(value);
    let effectShape = changeShapeOf(value);
    let stable = false;
    while (
      (effectShape === changedFrom.shape || inTransition) &&
      Date.now() < changedFrom.deadlineMs &&
      clock.remainingMs() > pollMs
    ) {
      await sleep(pollMs, clock.signal);
      value = await capture();
      const next = shapeOf(value);
      if (next === undefined) return value;
      const wasInTransition = inTransition;
      inTransition = transitional(value);
      stable = next === shape && !wasInTransition && !inTransition;
      shape = next;
      effectShape = changeShapeOf(value);
    }
    if (stable && effectShape === changedFrom.shape) return value;
  }
  const deadlineMs = Date.now() + options.stableWaitMs;
  while (Date.now() < deadlineMs && clock.remainingMs() > pollMs) {
    await sleep(pollMs, clock.signal);
    value = await capture();
    const next = shapeOf(value);
    if (next === undefined) return value;
    const stable = next === shape;
    shape = next;
    if (stable && (changedFrom === undefined || !transitional(value))) break;
  }
  return value;
}

/**
 * Whether an observation shows a screen in transition: only an empty root,
 * with no permitted screenshot to describe content absent from the tree.
 * A canvas can have an empty tree while its pixels show the action's effect.
 */
export function isTransitionalObservation(observation: AgentObservation): boolean {
  return observation.kind === 'semantic' &&
    observation.pixels === undefined &&
    (observation.tree.role === 'document' || observation.tree.role === 'screen' || observation.tree.role === 'window') &&
    observation.nodes.size <= 1;
}

function indexNodes(
  node: RedactedNode,
  into: Map<string, RedactedNode>,
  parents: Map<string, string>,
): void {
  into.set(node.ref.id, node);
  for (const child of node.children ?? []) {
    parents.set(child.ref.id, node.ref.id);
    indexNodes(child, into, parents);
  }
}
