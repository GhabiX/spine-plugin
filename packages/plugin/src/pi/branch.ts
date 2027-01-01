import {
  buildSessionProjection,
  sessionEntryToContextMessages,
  type CompactionEntry,
  type ExtensionContext,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";

import { arrivalOf, type PiAgentMessage } from "./messages.js";
import { PI_COMPACT_ENTRY_TYPE, type PiCompactionOwnership } from "./protocol.js";
import { PiSessionRecoveryError, planReplay, type PiBranchEntry, type PiReplaySource } from "./recovery.js";

export function planPiBranch(
  currentSessionId: string,
  branch: readonly PiBranchEntry[],
  compactionMode: PiCompactionOwnership = "spine",
) {
  return planReplay({
    currentSessionId,
    branch,
    compactionMode,
    messagesForEntry: (entry) =>
      sessionEntryToContextMessages(entry as SessionEntry) as PiAgentMessage[],
  }, index => {
    // Pi projects a checkpoint from its retained range and the entry itself.
    // Rebuilding the whole prefix for every checkpoint makes long histories quadratic.
    const checkpoint = branch.slice(retainedStart(branch, index), index + 1) as SessionEntry[];
    return {
      entries: buildSessionProjection(checkpoint).entries.map(entry => ({
        sourceEntry: entry.sourceEntry,
        messages: entry.messages as PiAgentMessage[],
      })),
    };
  });
}

function retainedStart(branch: readonly PiBranchEntry[], checkpoint: number): number {
  const { firstKeptEntryId } = branch[checkpoint] as CompactionEntry;
  let start = checkpoint;
  while (start > 0 && branch[start]!.id !== firstKeptEntryId) start--;
  return branch[start]!.id === firstKeptEntryId ? start : checkpoint;
}

// A validated compact barrier has strictly increasing replacement boundaries;
// each later source advances by one. Edits may hide entries without renumbering them.
export function lowerBound(sources: readonly { boundary: number }[], boundary: number): number {
  let low = 0;
  let high = sources.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (sources[mid]!.boundary < boundary) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** An arrival can already be in the branch before the next sampling joins it. */
function enteredArrivals(sources: readonly PiReplaySource[], entered = new Set<string>()): Set<string> {
  for (const source of sources) {
    const arrival = arrivalOf(source.message);
    if (arrival !== null) entered.add(arrival.producer.join("."));
  }
  return entered;
}

interface BranchView {
  readonly entries: readonly SessionEntry[];
  readonly sources: readonly PiReplaySource[];
  readonly entered: ReadonlySet<string>;
}

type BranchReader = ExtensionContext["sessionManager"];

function readBranch(manager: BranchReader, mode: PiCompactionOwnership) {
  const entries = manager.getBranch();
  const plan = planPiBranch(manager.getSessionId(), entries, mode);
  let checkpoint = entries.length - 1;
  while (checkpoint >= 0 && entries[checkpoint]!.type !== "compaction") checkpoint--;
  const start = checkpoint < 0 ? 0 : retainedStart(entries, checkpoint);
  const entered = enteredArrivals(plan.sources);
  return { plan, view: { entries: entries.slice(start), sources: plan.sources, entered } };
}

/** The current Pi projection window and durable Spine sources, scoped to one session. */
export class LivePiBranch {
  private constructor(
    private readonly manager: BranchReader,
    private readonly mode: PiCompactionOwnership,
    private view: ReturnType<typeof readBranch>["view"],
  ) {}

  static open(manager: BranchReader, mode: PiCompactionOwnership) {
    const { plan, view } = readBranch(manager, mode);
    // Future appends must not extend the recovery plan returned to the caller.
    view.sources = plan.sources.slice();
    return { plan, live: new LivePiBranch(manager, mode, view) };
  }

  /** Borrow the current window. Later reads can append; pin lengths before awaiting. */
  read(): BranchView {
    const delta = this.appendedEntries();
    if (delta === null) {
      this.view = readBranch(this.manager, this.mode).view;
    } else if (delta.length > 0) {
      // Between checkpoints each source advances the boundary by one. Context
      // edits change Pi's projection of older entries, not the durable sources.
      const { sources } = planPiBranch(this.manager.getSessionId(), delta, this.mode);
      const offset = (this.view.sources.at(-1)?.boundary ?? -1) + 1;
      for (const source of sources) source.boundary += offset;
      for (const entry of delta) this.view.entries.push(entry);
      for (const source of sources) this.view.sources.push(source);
      enteredArrivals(sources, this.view.entered);
    }
    return this.view;
  }

  forProjection() {
    try {
      return this.read();
    } catch (error) {
      if (!(error instanceof PiSessionRecoveryError)) throw error;
      // While Spine publishes a compact, Pi has not yet appended its acknowledgement.
      // Keep existing bindings. A partial plan must never advance the live view.
      return { entries: this.manager.getBranch(), sources: null };
    }
  }

  private appendedEntries(): SessionEntry[] | null {
    const tip = this.view.entries.at(-1)?.id ?? null;
    const delta: SessionEntry[] = [];
    let id = this.manager.getLeafId?.();
    while (id !== tip) {
      if (id === null || id === undefined) return null;
      const entry = this.manager.getEntry?.(id);
      // Neither side of a checkpoint can be interpreted independently of
      // the other. Replan on either marker or a change of ancestry.
      if (!entry || entry.type === "compaction" ||
          (entry.type === "custom" && entry.customType === PI_COMPACT_ENTRY_TYPE)) return null;
      delta.push(entry);
      id = entry.parentId;
    }
    return delta.reverse();
  }
}
