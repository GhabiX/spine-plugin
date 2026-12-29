import type {
  CompactBarrier,
  ReplayItem,
  SamplingArchiveRecord,
  SourceSnapshot,
  SpineRuntimeClient,
} from "@spinejit/spine-sdk";

import { archiveRecordId, type SpineHostAdapter } from "@spinejit/spine-sdk/host";
import { isPiHostSystemMessage, PiSourceBindings, sourceObservation, type PiAgentMessage } from "./messages.js";
import {
  PI_ADAPTER_ID,
  PI_ARCHIVE_ENTRY_TYPE,
  PI_COMPACT_ENTRY_TYPE,
  type PiCompactionOwnership,
  type PiSpineArchiveEntry,
  type PiSpineCompactEntry,
} from "./protocol.js";

export interface PiBranchEntry {
  type: string;
  id?: string;
  customType?: string;
  data?: unknown;
  fromHook?: boolean;
}

export interface PiReplaySource {
  boundary: number;
  message: PiAgentMessage;
  entryId: string | null;
}

export interface PiReplayPlan {
  runtimeThread: string;
  currentSessionId: string;
  inputs: ReplayItem[];
  sources: PiReplaySource[];
}

export interface BuildPiReplayPlanOptions {
  currentSessionId: string;
  branch: readonly PiBranchEntry[];
  messagesForEntry(entry: PiBranchEntry): readonly PiAgentMessage[];
  compactionMode?: PiCompactionOwnership;
  projectSession?(branch: readonly PiBranchEntry[]): PiCheckpointProjection;
}

interface PiCheckpointProjection {
  readonly entries: readonly {
    readonly sourceEntry: PiBranchEntry;
    readonly messages: readonly PiAgentMessage[];
  }[];
}

export interface RecoverPiSessionOptions {
  plan: PiReplayPlan;
  runtimeFactory(thread: string): SpineRuntimeClient;
  adapterFactory(runtime: SpineRuntimeClient, bindings: PiSourceBindings): Promise<SpineHostAdapter>;
}

export interface RecoveredPiSession {
  adapter: SpineHostAdapter;
  bindings: PiSourceBindings;
  source: SourceSnapshot;
}

export class PiSessionRecoveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PiSessionRecoveryError";
  }
}

export function buildPiReplayPlan(options: BuildPiReplayPlanOptions): PiReplayPlan {
  return planReplay(options, index => options.projectSession?.(options.branch.slice(0, index + 1)));
}

export function planReplay(
  options: Omit<BuildPiReplayPlanOptions, "projectSession">,
  projectCheckpoint: (index: number) => PiCheckpointProjection | undefined,
): PiReplayPlan {
  const compactionMode: PiCompactionOwnership = options.compactionMode ?? "spine";
  const inputs: ReplayItem[] = [];
  let sources: PiReplaySource[] = [];
  const runtimeThread = findFirstKnownThread(options.branch) ?? options.currentSessionId;
  let epoch = 0;
  let boundary = 0;
  let compactAwaitingPiEntry = false;
  let pendingHostCompaction: { entry: PiBranchEntry; index: number; bufferedEntries: PiBranchEntry[] } | null = null;

  const appendSourceEntry = (entry: PiBranchEntry): void => {
    for (const message of options.messagesForEntry(entry)) {
      if (isPiHostSystemMessage(message)) continue;
      const observation = sourceObservation(message, boundary);
      inputs.push({ type: "source", character: observation.character });
      sources.push({
        boundary,
        message: observation.message,
        entryId: nonEmptyEntryId(entry.id),
      });
      boundary += 1;
    }
  };

  const flushPendingHostCompaction = (): void => {
    if (pendingHostCompaction === null) return;
    const pending = pendingHostCompaction;
    pendingHostCompaction = null;
    const projection = projectCheckpoint(pending.index);
    if (projection === undefined) {
      throw new PiSessionRecoveryError(
        "Pi host-mode replay of an unanchored compaction entry requires projectSession",
      );
    }
    const replacements: Array<{ message: PiAgentMessage; entryId: string | null }> = [];
    for (const entry of projection.entries) {
      const entryId = nonEmptyEntryId(entry.sourceEntry.id);
      for (const message of entry.messages) {
        if (isPiHostSystemMessage(message)) continue;
        replacements.push({ message, entryId });
      }
    }
    if (replacements.length === 0) {
      throw new PiSessionRecoveryError("Pi host compaction projection produced no replacement messages");
    }
    const compactionId = nonEmptyEntryId(pending.entry.id);
    if (compactionId !== null && replacements[0]!.entryId !== compactionId) {
      throw new PiSessionRecoveryError(
        "Pi host compaction projection is not anchored on the persisted compaction entry",
      );
    }
    const replacementBoundaries = Array.from(
      { length: replacements.length },
      (_, offset) => boundary + offset + 1,
    );
    const barrier: CompactBarrier = {
      schema: "spine.compact.barrier.v1",
      thread: runtimeThread,
      previous_epoch: epoch,
      next_epoch: epoch + 1,
      boundary,
      replacement_boundaries: replacementBoundaries,
    };
    inputs.push({ type: "compact", barrier });
    sources = replacements.map((replacement, offset) => ({
      boundary: replacementBoundaries[offset]!,
      message: replacement.message,
      entryId: replacement.entryId,
    }));
    epoch = barrier.next_epoch;
    boundary = replacementBoundaries.at(-1)! + 1;
    for (const bufferedEntry of pending.bufferedEntries) {
      appendSourceEntry(bufferedEntry);
    }
  };

  for (let index = 0; index < options.branch.length; index += 1) {
    const entry = options.branch[index]!;
    if (entry.type === "compaction") {
      if (compactAwaitingPiEntry) {
        if (entry.fromHook !== true) {
          throw new PiSessionRecoveryError(
            "Pi native compaction acknowledgement is not owned by the Spine hook",
          );
        }
        compactAwaitingPiEntry = false;
        const summary = sources[0];
        if (
          summary !== undefined &&
          summary.entryId === null &&
          typeof entry.id === "string" &&
          entry.id.length > 0
        ) {
          summary.entryId = entry.id;
        }
        continue;
      }
      if (compactionMode !== "host") {
        throw new PiSessionRecoveryError(
          'Pi native compaction entry violates Spine compaction ownership (reopen with compaction: "host" for host-compacted sessions)',
        );
      }
      if (pendingHostCompaction !== null) {
        flushPendingHostCompaction();
      }
      pendingHostCompaction = { entry, index, bufferedEntries: [] };
      continue;
    }
    if (compactAwaitingPiEntry) {
      throw new PiSessionRecoveryError(
        "Pi Spine compact entry was not immediately acknowledged by native compaction",
      );
    }

    if (entry.type === "custom" && entry.customType === PI_ARCHIVE_ENTRY_TYPE) {
      if (pendingHostCompaction !== null) {
        flushPendingHostCompaction();
      }
      const archive = decodeArchiveEntry(entry.data);
      inputs.push({ type: "archive", record: archive.record });
      continue;
    }
    if (entry.type === "custom" && entry.customType === PI_COMPACT_ENTRY_TYPE) {
      const compact = decodeCompactEntry(entry.data);
      if (
        compact.replacementMessages.length === 0 ||
        compact.replacementMessages.length !== compact.barrier.replacement_boundaries.length
      ) {
        throw new PiSessionRecoveryError(
          "Pi Spine compact replacement message count does not match barrier boundaries",
        );
      }
      const anchoredId = storedEntryId(compact.replacementEntryIds, 0);
      if (pendingHostCompaction !== null) {
        const pending = pendingHostCompaction;
        const compactionId = nonEmptyEntryId(pending.entry.id);
        if (compactionId !== null && anchoredId !== null && anchoredId !== compactionId) {
          throw new PiSessionRecoveryError(
            "Pi Spine compact entry does not match the preceding host compaction entry",
          );
        }
        inputs.push({ type: "compact", barrier: compact.barrier });
        sources = compact.replacementMessages.map((message, offset) => ({
          boundary: compact.barrier.replacement_boundaries[offset]!,
          message: message as PiAgentMessage,
          entryId: offset === 0
            ? (anchoredId ?? compactionId)
            : storedEntryId(compact.replacementEntryIds, offset),
        }));
        epoch = compact.barrier.next_epoch;
        boundary = compact.barrier.replacement_boundaries.at(-1)! + 1;
        pendingHostCompaction = null;
        for (const bufferedEntry of pending.bufferedEntries) {
          appendSourceEntry(bufferedEntry);
        }
        continue;
      }
      if (anchoredId !== null) {
        throw new PiSessionRecoveryError(
          "Pi host-mode Spine compact entry is missing its preceding compaction entry",
        );
      }
      compactAwaitingPiEntry = true;
      inputs.push({ type: "compact", barrier: compact.barrier });
      sources = compact.replacementMessages.map((message, offset) => ({
        boundary: compact.barrier.replacement_boundaries[offset]!,
        message: message as PiAgentMessage,
        entryId: storedEntryId(compact.replacementEntryIds, offset),
      }));
      epoch = compact.barrier.next_epoch;
      boundary = compact.barrier.replacement_boundaries.at(-1)! + 1;
      continue;
    }

    if (pendingHostCompaction !== null) {
      // Buffer sibling entries written between Pi compaction and spine.compact.v1 so both
      // committed host barriers and crash-window recovery preserve exact post-barrier order.
      pendingHostCompaction.bufferedEntries.push(entry);
      continue;
    }

    appendSourceEntry(entry);
  }

  if (compactAwaitingPiEntry) {
    throw new PiSessionRecoveryError(
      "Pi Spine compact entry is missing its native compaction acknowledgement",
    );
  }
  if (pendingHostCompaction !== null) {
    flushPendingHostCompaction();
  }

  return {
    runtimeThread,
    currentSessionId: options.currentSessionId,
    inputs,
    sources,
  };
}

// Operations and arrivals can depend on all sources up to that point. Only
// discard plain Pi traffic after them at a checkpoint. User numbering spans
// checkpoints, so keep user anchors, original boundaries and the entire live tail.
function runtimeReplayInputs(inputs: readonly ReplayItem[]): ReplayItem[] {
  const replay: ReplayItem[] = [];
  let start = 0;
  let keepThrough = -1;
  for (let i = 0; i < inputs.length; i++) {
    const item = inputs[i]!;
    if (item.type !== "compact") {
      if (item.type !== "source" || (item.character.type !== "message" && item.character.type !== "opaque")) {
        keepThrough = i;
      }
      continue;
    }
    for (; start < i; start++) {
      const source = inputs[start]!;
      if (start <= keepThrough || (source.type === "source" && source.character.type === "message" && source.character.role === "user")) {
        replay.push(source);
      }
    }
    replay.push(item);
    start = i + 1;
  }
  return replay.concat(inputs.slice(start));
}

export async function recoverPiSession(
  options: RecoverPiSessionOptions,
): Promise<RecoveredPiSession> {
  const bindings = new PiSourceBindings();
  const runtime = options.runtimeFactory(options.plan.runtimeThread);
  const adapter = await options.adapterFactory(runtime, bindings);
  let source: SourceSnapshot | null = null;

  await adapter.replayWithSources(runtimeReplayInputs(options.plan.inputs), async (snapshot) => {
    installSourceBindings(bindings, snapshot, options.plan.sources);
    source = snapshot;
  });

  if (options.plan.runtimeThread !== options.plan.currentSessionId) {
    source = await adapter.continueNamespace(options.plan.currentSessionId);
    installSourceBindings(bindings, source, options.plan.sources);
    await adapter.previewAndPublish();
  }

  if (source === null) {
    throw new PiSessionRecoveryError("Spine replay returned no source snapshot");
  }
  return { adapter, bindings, source };
}

export function installSourceBindings(
  bindings: PiSourceBindings,
  source: SourceSnapshot,
  observations: readonly PiReplaySource[],
): void {
  if (source.cells.length !== observations.length) {
    throw new PiSessionRecoveryError(
      `Spine source snapshot has ${source.cells.length} cells for ${observations.length} Pi messages`,
    );
  }

  const byBoundary = new Map<number, PiReplaySource>();
  for (const observation of observations) {
    if (byBoundary.has(observation.boundary)) {
      throw new PiSessionRecoveryError(
        `Pi replay has duplicate source boundary ${observation.boundary}`,
      );
    }
    byBoundary.set(observation.boundary, observation);
  }

  bindings.clear();
  for (const cell of source.cells) {
    const observation = byBoundary.get(cell.boundary);
    if (observation === undefined) {
      throw new PiSessionRecoveryError(
        `Spine source cell ${cell.source_id.ordinal} has unknown boundary ${cell.boundary}`,
      );
    }
    bindings.bind(cell.source_id, observation.message, observation.entryId);
  }
}

function findFirstKnownThread(branch: readonly PiBranchEntry[]): string | null {
  for (const entry of branch) {
    if (entry.type === "custom" && entry.customType === PI_ARCHIVE_ENTRY_TYPE) {
      const data = entry.data;
      if (
        isRecord(data) &&
        isRecord(data.record) &&
        isRecord(data.record.record) &&
        isRecord(data.record.record.attempt_id) &&
        typeof data.record.record.attempt_id.thread === "string" &&
        data.record.record.attempt_id.thread.length > 0
      ) {
        return data.record.record.attempt_id.thread;
      }
    }
    if (entry.type === "custom" && entry.customType === PI_COMPACT_ENTRY_TYPE) {
      const data = entry.data;
      if (
        isRecord(data) &&
        isRecord(data.barrier) &&
        typeof data.barrier.thread === "string" &&
        data.barrier.thread.length > 0
      ) {
        return data.barrier.thread;
      }
    }
  }
  return null;
}

function decodeArchiveEntry(value: unknown): PiSpineArchiveEntry {
  if (!isRecord(value) || value.schema !== PI_ADAPTER_ID) {
    throw new PiSessionRecoveryError("Pi Spine archive has an invalid adapter schema");
  }
  if (typeof value.durabilityId !== "string" || value.durabilityId.length === 0) {
    throw new PiSessionRecoveryError("Pi Spine archive has no durability ID");
  }
  if (!isRecord(value.record) || !isRecord(value.record.record)) {
    throw new PiSessionRecoveryError("Pi Spine archive has no typed record");
  }
  if (
    value.record.type !== "sampling_started" &&
    value.record.type !== "sampling_commit"
  ) {
    throw new PiSessionRecoveryError("Pi Spine archive has an unknown record type");
  }
  const inner = value.record.record;
  if (
    !isRecord(inner.attempt_id) ||
    typeof inner.attempt_id.thread !== "string" ||
    typeof inner.attempt_id.value !== "string" ||
    inner.attempt_id.value.length === 0
  ) {
    throw new PiSessionRecoveryError("Pi Spine archive identity is inconsistent");
  }
  if (value.record.type === "sampling_commit") {
    if (
      !isRecord(inner.commit_id) ||
      typeof inner.commit_id.value !== "string" ||
      inner.commit_id.value.length === 0
    ) {
      throw new PiSessionRecoveryError("Pi Spine archive identity is inconsistent");
    }
  }
  const record = value.record as SamplingArchiveRecord;
  if (!archiveIdentityMatches(value.durabilityId, record)) {
    throw new PiSessionRecoveryError("Pi Spine archive identity is inconsistent");
  }
  return value as unknown as PiSpineArchiveEntry;
}

function archiveIdentityMatches(
  durabilityId: string,
  record: SamplingArchiveRecord,
): boolean {
  return durabilityId === archiveRecordId(record);
}

function decodeCompactEntry(value: unknown): PiSpineCompactEntry {
  if (
    !isRecord(value) ||
    value.schema !== PI_ADAPTER_ID ||
    !isRecord(value.barrier) ||
    !Array.isArray(value.replacementMessages)
  ) {
    throw new PiSessionRecoveryError("Pi Spine compact entry is malformed");
  }
  if (value.replacementEntryIds !== undefined) {
    if (
      !Array.isArray(value.replacementEntryIds) ||
      value.replacementEntryIds.length !== value.replacementMessages.length
    ) {
      throw new PiSessionRecoveryError(
        "Pi Spine compact replacement entry ids do not match replacement messages",
      );
    }
    for (const entryId of value.replacementEntryIds) {
      if (entryId !== null && (typeof entryId !== "string" || entryId.length === 0)) {
        throw new PiSessionRecoveryError("Pi Spine compact replacement entry id is malformed");
      }
    }
  }
  return value as unknown as PiSpineCompactEntry;
}

function nonEmptyEntryId(entryId: unknown): string | null {
  return typeof entryId === "string" && entryId.length > 0 ? entryId : null;
}

function storedEntryId(
  entryIds: readonly (string | null)[] | undefined,
  index: number,
): string | null {
  return nonEmptyEntryId(entryIds?.[index]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
