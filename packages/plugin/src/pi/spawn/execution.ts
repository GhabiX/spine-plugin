import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SpawnTask } from "@spinejit/spine-sdk";
import {
  spineChildAssignmentText,
  type SpawnChildContext,
  type SpawnChildTerminal,
  type SpawnRecoveryDecision,
  type SpawnRecoveryFailure,
  type SpawnRecoveryPolicy,
} from "@spinejit/spine-sdk/host";

import {
  buildChildContinuation,
  childSessionPath,
  guidanceText,
  inspectChildSession,
  readChildCut,
  readChildSessionIdentity,
  readChildState,
  writeChildPrefixSession,
  type ChildBirthRef,
  type ChildSessionCut,
  type ChildSessionScope,
} from "../child-session.js";
import { CHILD_FLAG, preparePiChild, type ChildHost } from "./launch.js";

/** Pi has one editor slot per session. Only the choice and its guidance share the queue. */
export class RecoveryDialogs {
  #ready = Promise.resolve();

  policy({ ctx, pi }: ChildHost): SpawnRecoveryPolicy | undefined {
    if (!ctx.hasUI || pi.getFlag(CHILD_FLAG) || typeof ctx.ui.select !== "function") return undefined;
    return {
      choose: (failure, signal) => {
        const decision = this.#ready.then(() => signal.aborted ? undefined : ask(ctx, failure, signal));
        this.#ready = decision.then(() => undefined, () => undefined);
        return decision;
      },
    };
  }
}

async function ask(
  ctx: ExtensionContext,
  failure: SpawnRecoveryFailure,
  signal: AbortSignal,
): Promise<SpawnRecoveryDecision | undefined> {
  const choices = [
    ...(failure.continueable ? ["Continue"] : []),
    ...(failure.retryable ? ["Retry"] : []),
    "Abandon",
  ];
  const unavailable = failure.continueable || failure.continueReason === undefined
    ? ""
    : `; Continue unavailable: ${failure.continueReason}`;
  const choice = await ctx.ui.select(
    `Spine Spawn child ${failure.producer.join(".")} (${failure.task.summary}) ${failure.outcome}: ${failure.diagnostic.slice(0, 240)}${unavailable}`,
    choices,
    { signal },
  );
  if (signal.aborted || choice === undefined) return undefined;
  if (choice === "Abandon") return { action: "abandon" };
  const guidance = await ctx.ui.input(
    `${choice} guidance (optional)`,
    "Leave empty to continue without guidance",
    { signal },
  );
  if (guidance === undefined) return undefined;
  return {
    action: choice.toLowerCase() as "continue" | "retry",
    ...(guidance.trim().length === 0 ? {} : { guidance: guidance.trim().slice(0, 4096) }),
  };
}

/** One attempt of one child: a fresh session from the birth prefix, or the same session continued. */
export async function executePiChild(
  host: ChildHost,
  scope: ChildSessionScope,
  birth: ChildBirthRef,
  prefix: readonly unknown[] | null,
  peers: readonly SpawnTask[],
  task: SpawnTask,
  child: SpawnChildContext,
  sessionIds: Map<number, string>,
): Promise<SpawnChildTerminal> {
  const { ctx, compactionMode } = host;
  const producer = child.producer.join(".");
  const destPath = childSessionPath(scope, birth, child.attempt);
  let sessionId: string;
  let since: ChildSessionCut | undefined;
  let prompt: string;
  const assignment = spineChildAssignmentText(task, peers);
  if (child.mode === "initial" || child.mode === "retry") {
    if (prefix === null) throw new Error(`Pi Spawn child ${producer} has no birth context to start from`);
    sessionId = await writeChildPrefixSession({
      cwd: ctx.cwd,
      destPath,
      entries: prefix,
      birth: child.producer,
      ...(scope.parentSessionFile === undefined ? {} : { parentSession: scope.parentSessionFile }),
    });
    sessionIds.set(child.attempt, sessionId);
    prompt = assignment + guidanceText(child.guidance);
  } else {
    try {
      const inspection = await inspectChildSession({
        cwd: ctx.cwd,
        destPath,
        expectedId: sessionIds.get(child.attempt) ?? await readChildSessionIdentity(destPath),
        assignment,
        compactionMode,
      });
      sessionId = inspection.id;
      since = inspection;
      prompt = inspection.assignmentPresent
        ? buildChildContinuation(child.guidance)
        : buildChildContinuation(child.guidance, assignment);
    } catch (cause) {
      const diagnostic = cause instanceof Error ? cause.message : String(cause);
      return {
        outcome: "errored",
        diagnostic,
        executionRef: `${producer}:attempt-${child.attempt}:missing-session`,
        recovery: { continueable: false, reason: diagnostic },
      };
    }
  }
  const exec = await preparePiChild(host, {
    producer,
    attempt: child.attempt,
    mode: child.mode,
    sessionId,
    sessionPath: destPath,
    assignment,
    task,
  }, child.signal);
  // A custom invocation factory can advance the file after Continue's preflight.
  if (since && host.childInvocation) since = readChildCut(destPath, sessionId);
  const result = await exec(prompt);
  const executionRef = `${producer}:attempt-${child.attempt}:${sessionId}`;
  const { open, terminal: end } = readChildState(destPath, since);
  // pi.exec kills the child only through child.signal: a cancelled child that had not ended is aborted.
  if (child.signal.aborted && end?.outcome !== "completed") return { outcome: "aborted", executionRef };
  const terminal: SpawnChildTerminal = end ?? {
    outcome: "errored",
    diagnostic: open > 0
      ? `Pi Spawn child exited while ${open} of its own children had not arrived`
      : "Pi Spawn child exited without a final reply",
  };
  if (result.code === 0) return { ...terminal, executionRef };
  // A failed exit says why; a completed child keeps its memory.
  const stderr = result.stderr.trim();
  const exit = stderr.length > 0 ? stderr : `Pi child exited with code ${result.code}`;
  return { ...terminal, diagnostic: terminal.diagnostic === undefined ? exit : `${terminal.diagnostic}; ${exit}`, executionRef };
}
