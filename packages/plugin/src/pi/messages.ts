import type {
  ContextItem,
  ContextPlanCell,
  EpochOrdinalId,
  SourceCharacter,
  SpawnArrival,
} from "@spinejit/spine-sdk";
import {
  spineArrivalText,
  spineBirthText,
  spineMemoryText,
  spineNodeText,
  type PublishedContext,
} from "@spinejit/spine-sdk/host";
import { PI_ARRIVAL_MESSAGE_TYPE, type PiArrivalDetails } from "./protocol.js";

interface PiTextContent {
  type: "text";
  text: string;
}

interface PiImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

export interface PiToolCall {
  type: "toolCall";
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

interface PiThinkingContent {
  type: "thinking";
  thinking: string;
}

export const PI_SPINE_NODE_MESSAGE_TYPE = "spine.node";
export const PI_SPINE_MEMORY_MESSAGE_TYPE = "spine.memory";
export const PI_SPINE_BIRTH_MESSAGE_TYPE = "spine.birth";

export interface PiSpineProjectionDetails {
  schema: "spine.pi.projection/v1";
  kind: "node" | "memory" | "birth";
  nodeId: string;
  status?: string;
  renderer: "xml";
  retained?: RetainedPosition;
}

interface RetainedPosition {
  at: string;
  coveredEntryIds: readonly string[];
}

export function retainProjection(message: PiAgentMessage, retained: RetainedPosition): PiAgentMessage {
  if (!isPiSpineProjection(message)) throw new PiContextMaterializationError("Expected a Spine projection");
  return { ...message, details: { ...message.details as PiSpineProjectionDetails, retained } };
}

export type PiAgentMessage =
  | {
      role: "system";
      content: string | PiTextContent[];
      timestamp: number;
      [key: string]: unknown;
    }
  | {
      role: "user";
      content: string | Array<PiTextContent | PiImageContent>;
      timestamp: number;
    }
  | {
      role: "assistant";
      content: Array<PiTextContent | PiThinkingContent | PiToolCall>;
      /** The pi-ai API that produced it, such as `openai-responses` or `google-generative-ai`. */
      api: string;
      [key: string]: unknown;
    }
  | {
      role: "toolResult";
      toolCallId: string;
      toolName: string;
      content: Array<PiTextContent | PiImageContent>;
      isError: boolean;
      timestamp: number;
      [key: string]: unknown;
    }
  | {
      role: "custom";
      customType: string;
      content: string | Array<PiTextContent | PiImageContent>;
      display: boolean;
      timestamp: number;
      details?: unknown;
    }
  | {
      role: "bashExecution";
      command: string;
      output: string;
      exitCode: number | undefined;
      cancelled: boolean;
      truncated: boolean;
      timestamp: number;
      excludeFromContext?: boolean;
      fullOutputPath?: string;
    }
  | { role: "branchSummary"; summary: string; fromId: string; timestamp: number }
  | { role: "compactionSummary"; summary: string; tokensBefore: number; timestamp: number };

interface TextPart {
  type: "text";
  text: string;
}

export interface PiSourceObservation {
  character: SourceCharacter;
  message: PiAgentMessage;
}

export class PiContextMaterializationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PiContextMaterializationError";
  }
}

/** Pi owns prompt sections and tool declarations. They are not conversation sources. */
export function isPiHostSystemMessage(message: { role: string }): boolean {
  return message.role === "system";
}

export function sourceObservation(
  message: PiAgentMessage,
  boundary: number,
): PiSourceObservation {
  if (message.role === "toolResult") {
    return { character: { type: "opaque", boundary }, message };
  }
  const arrival = arrivalOf(message);
  if (arrival !== null) {
    return { character: { type: "arrival", boundary, arrival }, message };
  }
  const role = isReply(message) ? "reply" : sourceRole(message);
  return {
    character: {
      type: "message",
      boundary,
      role,
      content: sourceCharacterContent(message),
    },
    message,
  };
}

/** The typed arrival a Spine arrival message carries, or null for any other message. */
export function arrivalOf(message: PiAgentMessage): SpawnArrival | null {
  if (message.role !== "custom" || message.customType !== PI_ARRIVAL_MESSAGE_TYPE) return null;
  const details = message.details as Partial<PiArrivalDetails> | undefined;
  if (details?.schema !== "spine.pi.arrival/v1" || details.arrival === undefined) {
    throw new PiContextMaterializationError("Spine arrival message has no typed arrival");
  }
  return details.arrival;
}

/** The model-visible text of an arrival; the typed value travels in details. */
export function arrivalMessage(arrival: SpawnArrival): Extract<PiAgentMessage, { role: "custom" }> {
  return {
    role: "custom",
    customType: PI_ARRIVAL_MESSAGE_TYPE,
    content: spineArrivalText(arrival),
    display: true,
    timestamp: Date.now(),
    details: { schema: "spine.pi.arrival/v1", arrival } satisfies PiArrivalDetails,
  };
}

/** The agent's reply to the user: it ended with stop, has text, and calls no tool. */
function isReply(message: PiAgentMessage): boolean {
  return message.role === "assistant" &&
    message.stopReason === "stop" &&
    message.content.every((part) => part.type !== "toolCall") &&
    message.content.some((part) => part.type === "text" && part.text.trim().length > 0);
}

function sourceCharacterContent(message: PiAgentMessage): string {
  const content = "content" in message ? message.content : undefined;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const part of content) {
    if (part.type === "text") {
      parts.push(part.text);
    } else if (part.type === "image") {
      parts.push("<image>");
    }
  }
  return parts.join("");
}

type PiSourceOrigin =
  | { type: "unlinked" }
  | { type: "entry"; entryId: string }
  | ({ type: "retained" } & RetainedPosition);

function sourceOrigin(message: PiAgentMessage, entryId: string | null | undefined): PiSourceOrigin {
  if (typeof entryId === "string") return { type: "entry", entryId };
  if (entryId === null && isPiSpineProjection(message)) {
    const position = (message.details as PiSpineProjectionDetails).retained;
    if (position) {
      return { type: "retained", at: position.at, coveredEntryIds: position.coveredEntryIds ?? [] };
    }
  }
  // Live observations and older checkpoints may both lack an entry ID.
  return { type: "unlinked" };
}

interface BoundPiSource {
  origin: PiSourceOrigin;
  message: PiAgentMessage;
  withoutReasoning: boolean;
}

export class PiSourceBindings {
  readonly #messages = new Map<string, BoundPiSource>();

  bind(sourceId: EpochOrdinalId, message: PiAgentMessage, entryId?: string | null): void {
    const key = sourceIdKey(sourceId);
    if (this.#messages.has(key)) {
      throw new PiContextMaterializationError(`duplicate Pi source binding ${key}`);
    }
    const copy = structuredClone(message);
    // Only Spine's compact copy carries this instruction. It survives a new
    // core plan, but is never part of the assistant message sent to Pi.
    const withoutReasoning = copy.role === "assistant" && copy.spineWithoutReasoning === true;
    if (withoutReasoning) delete copy.spineWithoutReasoning;
    this.#messages.set(key, { origin: sourceOrigin(copy, entryId), message: copy, withoutReasoning });
  }

  resolve(sourceId: EpochOrdinalId): PiAgentMessage {
    return structuredClone(this.#require(sourceId).message);
  }

  entryId(sourceId: EpochOrdinalId): string | null {
    const { origin } = this.#require(sourceId);
    return origin.type === "entry" ? origin.entryId : null;
  }

  requiresWithoutReasoning(sourceId: EpochOrdinalId): boolean {
    return this.#require(sourceId).withoutReasoning;
  }

  /** Fill entry ids that were not known when the source was observed. Length must match. */
  assignEntryIds(entryIds: readonly (string | null)[]): void {
    if (this.#messages.size !== entryIds.length) return;
    let index = 0;
    for (const record of this.#messages.values()) {
      const entryId = entryIds[index++];
      if (record.origin.type === "unlinked" && typeof entryId === "string" && entryId.length > 0) {
        record.origin = { type: "entry", entryId };
      }
    }
  }

  clear(): void {
    this.#messages.clear();
  }

  #require(sourceId: EpochOrdinalId): BoundPiSource {
    const record = this.#messages.get(sourceIdKey(sourceId));
    if (record === undefined) {
      throw new PiContextMaterializationError(
        `missing Pi message for source ${sourceIdKey(sourceId)}`,
      );
    }
    return record;
  }
}

// Only the built-in resolver guarantees a fresh copy. An override can reuse a cached message.
const resolveCopy = PiSourceBindings.prototype.resolve;

export interface PiContextMaterializationOptions {
  /** Model-visible messages for a session entry. An empty list omits that entry. */
  projectedMessages?: ReadonlyMap<string, readonly PiAgentMessage[]>;
}

export interface MaterializedPiContextCell {
  readonly origin: PiSourceOrigin | Extract<ContextPlanCell, { type: "projection" }>;
  readonly message: PiAgentMessage;
  readonly withoutReasoning: boolean;
}

function mapPiContext<T>(
  context: PublishedContext,
  bindings: PiSourceBindings,
  options: PiContextMaterializationOptions,
  emit: (message: PiAgentMessage, cell: ContextPlanCell, entryId: string | null, withoutReasoning: boolean) => T,
): T[] {
  const plan = context.contextPlan;
  if (plan === null) {
    return [];
  }

  const result: T[] = [];
  const projectedIndex = new Map<string, number>();
  // Results follow any tool call IDs rewritten when stripping reasoning.
  const renamedCalls = new Map<string, string>();
  for (const cell of plan.cells) {
    if (cell.type === "source") {
      const entryId = bindings.entryId(cell.source_id);
      let message: PiAgentMessage;
      let borrowed = false;
      const projected = entryId === null ? undefined : options.projectedMessages?.get(entryId);
      if (entryId !== null && projected !== undefined) {
        const index = projectedIndex.get(entryId) ?? 0;
        projectedIndex.set(entryId, index + 1);
        const replacement = projected[index];
        if (replacement === undefined) continue;
        message = structuredClone(replacement);
      } else {
        const resolve = bindings.resolve;
        message = resolve.call(bindings, cell.source_id);
        borrowed = resolve !== resolveCopy;
      }
      const strip = cell.labels.includes("WithoutReasoning") ||
        (message.role === "assistant" && bindings.requiresWithoutReasoning(cell.source_id));
      if (strip) message = withoutReasoning(message, renamedCalls, borrowed);
      for (const label of cell.labels) {
        if (label === "WithoutReasoning") continue;
        if (borrowed) {
          message = structuredClone(message);
          borrowed = false;
        }
        prependUserAnchor(message, label.UserAnchor);
      }
      if (message.role === "toolResult") {
        const renamed = renamedCalls.get(message.toolCallId);
        if (renamed !== undefined) message = { ...message, toolCallId: renamed };
      }
      result.push(emit(message, cell, entryId, strip));
      continue;
    }
    result.push(emit(materializeProjection(cell), cell, null, false));
  }
  return result;
}

export function materializePiContextCells(
  context: PublishedContext,
  bindings: PiSourceBindings,
  options: PiContextMaterializationOptions = {},
): MaterializedPiContextCell[] {
  // Only compaction needs placement. Read it from the resolved copy, so even
  // a retained fold's coverage belongs to the compactor, not to the binding.
  return mapPiContext(context, bindings, options, (message, cell, entryId, withoutReasoning) => ({
    origin: cell.type === "projection" ? cell : sourceOrigin(message, entryId),
    message,
    withoutReasoning,
  }));
}

export function materializePiContext(
  context: PublishedContext,
  bindings: PiSourceBindings,
  options: PiContextMaterializationOptions = {},
): PiAgentMessage[] {
  return mapPiContext(context, bindings, options, message => message);
}

function materializeProjection(
  cell: Extract<ContextPlanCell, { type: "projection" }>,
): PiAgentMessage {
  const item = cell.item;
  if ("SyntheticNode" in item) {
    const { node_id: nodeId, summary, status } = item.SyntheticNode;
    return spineProjectionMessage(
      PI_SPINE_NODE_MESSAGE_TYPE,
      spineNodeText(nodeId, summary, status),
      {
        schema: "spine.pi.projection/v1",
        kind: "node",
        nodeId: nodeId.join("."),
        status: status.toLowerCase(),
        renderer: "xml",
      },
    );
  }
  if ("MemorySlot" in item) {
    const slot = item.MemorySlot;
    if ("Summary" in slot) {
      const nodeId = slot.Summary.owner_node.join(".");
      return spineProjectionMessage(
        PI_SPINE_MEMORY_MESSAGE_TYPE,
        spineMemoryText(slot.Summary.owner_node, slot.Summary.body),
        {
          schema: "spine.pi.projection/v1",
          kind: "memory",
          nodeId,
          renderer: "xml",
        },
      );
    }
    if ("Birth" in slot) {
      const { owner_node: owner, task } = slot.Birth;
      const nodeId = owner.join(".");
      return spineProjectionMessage(
        PI_SPINE_BIRTH_MESSAGE_TYPE,
        spineBirthText(owner, task),
        {
          schema: "spine.pi.projection/v1",
          kind: "birth",
          nodeId,
          renderer: "xml",
        },
      );
    }
  }
  throw unsupportedProjection(item);
}

export function isPiSpineProjection(
  message: PiAgentMessage,
  customType?: string,
): message is Extract<PiAgentMessage, { role: "custom" }> {
  if (message.role !== "custom") return false;
  if (customType !== undefined && message.customType !== customType) return false;
  const details = message.details;
  return details !== null
    && typeof details === "object"
    && (details as { schema?: unknown }).schema === "spine.pi.projection/v1";
}

function unsupportedProjection(item: ContextItem): PiContextMaterializationError {
  return new PiContextMaterializationError(
    `Pi cannot materialize Spine projection item ${Object.keys(item)[0] ?? "unknown"}`,
  );
}

/**
 * A model output that now follows another prefix keeps its text and tool
 * calls and loses its reasoning: thinking blocks (redacted ones too), and the
 * signatures tied to the context it was sampled in. In Pi those are
 * `textSignature`, `thoughtSignature` and, for OpenAI Responses, the item id
 * after `|` in a tool call id, which pairs the call with its reasoning item;
 * the call keeps its call id, and its result is renamed to match.
 *
 * Gemini's reasoning is not tied to the prefix: Gemini accepts its thought
 * signatures after the prefix changed, and requires them on the function
 * calls of its current turn, where the sampling after a close sits once the
 * node folds. A Gemini output keeps its reasoning.
 */
function withoutReasoning(message: PiAgentMessage, renamedCalls: Map<string, string>, borrowed: boolean): PiAgentMessage {
  if (message.role !== "assistant") {
    throw new PiContextMaterializationError(`Spine WithoutReasoning label targets a ${message.role} message`);
  }
  if (message.api.startsWith("google-")) return message;
  const copy = borrowed ? structuredClone(message) : message;
  copy.content = copy.content.flatMap((part) => {
    if (part.type === "thinking") return [];
    const bare = { ...part } as Record<string, unknown>;
    delete bare.textSignature;
    delete bare.thoughtSignature;
    if (part.type === "toolCall" && part.id.includes("|")) {
      const callId = part.id.slice(0, part.id.indexOf("|"));
      renamedCalls.set(part.id, callId);
      bare.id = callId;
    }
    return [bare as unknown as typeof part];
  });
  return copy;
}

function prependUserAnchor(copy: PiAgentMessage, anchor: number): void {
  if (sourceRole(copy) !== "user") {
    throw new PiContextMaterializationError(`Spine user anchor U${anchor} targets a non-user message`);
  }

  if (copy.role === "user" || copy.role === "custom") {
    if (typeof copy.content === "string") {
      copy.content = `[U${anchor}]\n${copy.content}`;
      return;
    }
    const firstText = copy.content.find((part): part is TextPart => part.type === "text");
    if (firstText !== undefined) {
      firstText.text = `[U${anchor}]\n${firstText.text}`;
    } else {
      copy.content.unshift({ type: "text", text: `[U${anchor}]\n` });
    }
    return;
  }

  if (copy.role === "bashExecution") {
    throw new PiContextMaterializationError(
      `Spine user anchor U${anchor} cannot preserve Pi bashExecution identity`,
    );
  }
  if (copy.role === "branchSummary" || copy.role === "compactionSummary") {
    throw new PiContextMaterializationError(
      `Spine user anchor U${anchor} cannot target Pi native summary messages`,
    );
  }
  throw new PiContextMaterializationError(`unknown Pi user message for anchor U${anchor}`);
}

function sourceRole(message: PiAgentMessage): "user" | "contextual_user" | "assistant" {
  switch (message.role) {
    case "system":
      throw new PiContextMaterializationError("Pi host system message must not be recorded as a source");
    case "user":
      return "user";
    case "assistant":
      return "assistant";
    case "custom":
    case "bashExecution":
    case "branchSummary":
    case "compactionSummary":
      return "contextual_user";
    case "toolResult":
      throw new PiContextMaterializationError("Pi tool result must be recorded as opaque source");
    default:
      return assertNever(message);
  }
}

function assertNever(value: never): never {
  throw new PiContextMaterializationError(
    `unsupported Pi AgentMessage role ${String((value as { role?: unknown }).role)}`,
  );
}

function userMessage(content: string): PiAgentMessage {
  return { role: "user", content, timestamp: 0 };
}

function spineProjectionMessage(
  customType: string,
  content: string,
  details: PiSpineProjectionDetails,
): PiAgentMessage {
  return {
    role: "custom",
    customType,
    content,
    display: false,
    timestamp: 0,
    details,
  };
}

function sourceIdKey(id: EpochOrdinalId): string {
  return `${id.thread}\u0000${id.epoch}\u0000${id.ordinal}`;
}

function stableJson(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJson);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nested]) => [key, sortJson(nested)]),
    );
  }
  return value;
}
