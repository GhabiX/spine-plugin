import type { SpawnBirth } from "@spinejit/spine-sdk/host";

import type { ChildBirthRef } from "./child-session.js";
import { arrivalOf } from "./messages.js";
import type { PiReplaySource } from "./recovery.js";

/** An arrival can already be in the branch before the next sampling joins it. */
export function enteredArrivals(sources: readonly PiReplaySource[]): Set<string> {
  const entered = new Set<string>();
  for (const source of sources) {
    const arrival = arrivalOf(source.message);
    if (arrival !== null) entered.add(arrival.producer.join("."));
  }
  return entered;
}

export function undeliveredBirths(births: readonly SpawnBirth[], sources: readonly PiReplaySource[]): SpawnBirth[] {
  const entered = enteredArrivals(sources);
  return births.filter((birth) => !entered.has(birth.producer.join(".")));
}

/** Birth ids repeat across branches. The first source of the sampling identifies the child session. */
export function childBirths(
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
