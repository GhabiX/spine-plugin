import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { SpawnArrival, SpineProjection } from "@spinejit/spine-sdk";
import { runSpawnChild, SpawnChildren, unarrivedBirths, type SpawnBirth, type SpawnChildTerminal } from "@spinejit/spine-sdk/host";

import type { LivePiBranch } from "../branch.js";
import { latestChildSession, readChildState, type ChildBirthRef, type ChildSessionScope } from "../child-session.js";
import { arrivalMessage, arrivalOf } from "../messages.js";
import type { PiCompactionOwnership } from "../protocol.js";
import type { PiReplaySource } from "../recovery.js";
import { executePiChild, spawnRecoveryPolicy } from "./execution.js";
import type { ChildHost, PiChildInvocationFactory } from "./launch.js";

function childScope(ctx: ExtensionContext): ChildSessionScope {
  const parentSessionFile = ctx.sessionManager.getSessionFile();
  return {
    parentSessionId: ctx.sessionManager.getSessionId(),
    ...(parentSessionFile === undefined ? {} : { parentSessionFile }),
  };
}

/** An arrival can already be in the branch before the next sampling joins it. */
export function enteredArrivals(sources: readonly PiReplaySource[]): Set<string> {
  const entered = new Set<string>();
  for (const source of sources) {
    const arrival = arrivalOf(source.message);
    if (arrival !== null) entered.add(arrival.producer.join("."));
  }
  return entered;
}

function undeliveredBirths(births: readonly SpawnBirth[], sources: readonly PiReplaySource[]): SpawnBirth[] {
  const entered = enteredArrivals(sources);
  return births.filter((birth) => !entered.has(birth.producer.join(".")));
}

/** Birth ids repeat across branches. The first source of the sampling identifies the child session. */
function childBirths(
  pending: readonly SpawnBirth[],
  sources: readonly PiReplaySource[],
): (SpawnBirth & ChildBirthRef)[] {
  const births = undeliveredBirths(pending, sources);
  if (births.length === 0) return [];

  const entries = new Map(sources.map((source) => [source.boundary, source.entryId]));
  return births.map((birth) => {
    const origin = entries.get(birth.start);
    if (origin === undefined || origin === null) {
      throw new Error(`Pi Spawn birth ${birth.producer.join(".")} has no session entry at boundary ${birth.start}`);
    }
    return { ...birth, origin };
  });
}

interface Parent {
  pi: ExtensionAPI;
  branch: LivePiBranch;
  projection: () => SpineProjection;
  active: () => boolean;
  extensionPath: string;
  childInvocation: PiChildInvocationFactory | undefined;
}

export class PiSpawn {
  readonly #children = new SpawnChildren((arrival, wake) => this.#deliver(arrival, wake));

  constructor(private readonly parent: Parent) {}

  #host(ctx: ExtensionContext, compactionMode: PiCompactionOwnership): ChildHost {
    const { pi, extensionPath, childInvocation } = this.parent;
    return { pi, ctx, compactionMode, extensionPath, childInvocation };
  }

  #birthsToStart(projection: SpineProjection) {
    const pending = unarrivedBirths(projection);
    if (pending.length === 0) return [];
    return childBirths(pending, this.parent.branch.read().sources);
  }

  /** Starts the children whose births this commit made; the sampling prefix is their fixed birth context. */
  launch(ctx: ExtensionContext, projection: SpineProjection, leaf: string | null, compactionMode: PiCompactionOwnership): void {
    const births = this.#birthsToStart(projection);
    if (births.length === 0) return;
    const host = this.#host(ctx, compactionMode);
    let prefix: SessionEntry[] | undefined;
    const scope = childScope(ctx);
    const refs = new Map(births.map((birth) => [birth.producer.join("."), birth]));
    const recovery = spawnRecoveryPolicy(ctx, host.pi);
    this.#children.launch(births, (birth, peers, signal) => {
      const ref = refs.get(birth.producer.join("."))!;
      const sessionIds = new Map<number, string>();
      return runSpawnChild({
        producer: birth.producer,
        task: birth.task,
        signal,
        ...(recovery === undefined ? {} : { recovery }),
        executor: {
          execute(task, child) {
            prefix ??= leaf === null ? [] : ctx.sessionManager.getBranch(leaf);
            if (leaf !== null && prefix.at(-1)?.id !== leaf) throw new Error("Pi Spawn birth context is unavailable");
            return executePiChild(host, scope, ref, prefix, peers, task, child, sessionIds);
          },
        },
      });
    });
  }

  /** Reading a saved result is silent. Dispatching Continue requests a wake on arrival. */
  async recover(ctx: ExtensionContext, compactionMode: PiCompactionOwnership, spawnEnabled: boolean): Promise<void> {
    const births = this.#birthsToStart(this.parent.projection());
    if (births.length === 0) return;
    const host = this.#host(ctx, compactionMode);
    const scope = childScope(ctx);
    // With Spawn disabled a failed child is abandoned: Continue would run it again.
    const recovery = spawnEnabled ? spawnRecoveryPolicy(ctx, host.pi) : undefined;
    for (const birth of births) {
      const latest = await latestChildSession(scope, birth);
      const sessionIds = new Map<number, string>();
      let ran = false;
      this.#children.start(birth, (signal) => runSpawnChild({
        producer: birth.producer,
        task: birth.task,
        signal,
        ...(recovery === undefined ? {} : { recovery }),
        executor: {
          async execute(task, child) {
            if (child.mode === "initial") {
              const terminal: SpawnChildTerminal = (latest === null ? null : readChildState(latest.path).terminal) ??
                { outcome: "aborted", diagnostic: "the parent session restarted before this child returned" };
              // The birth prefix is not kept outside the child session, so a restarted child can only be continued.
              return {
                ...terminal,
                recovery: latest === null
                  ? { continueable: false, retryable: false, reason: "no child session was saved" }
                  : { continueable: true, retryable: false },
              };
            }
            // Continue is offered only for a saved session.
            ran = true;
            return executePiChild(host, scope, birth, null, [], task, {
              ...child,
              attempt: latest!.attempt + child.attempt,
            }, sessionIds);
          },
        },
      }), () => ran);
    }
  }

  async settle(aborted: boolean, hasUI: boolean): Promise<void> {
    if (aborted) this.#children.stop();
    const pending = unarrivedBirths(this.parent.projection());
    this.#children.settle(undeliveredBirths(pending, this.parent.branch.read().sources), aborted);
    // Print mode and nested children would otherwise exit before the next arrival.
    if (!aborted && !hasUI) await this.#children.next();
  }

  dispose(): void {
    this.#children.dispose();
  }

  #deliver(arrival: SpawnArrival, wake: boolean): void {
    if (!this.parent.active()) return;
    const key = arrival.producer.join(".");
    if (!unarrivedBirths(this.parent.projection()).some((birth) => birth.producer.join(".") === key)) return;
    this.parent.pi.sendMessage(arrivalMessage(arrival), { deliverAs: "steer", triggerTurn: wake });
  }
}
