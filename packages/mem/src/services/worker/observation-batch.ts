import type { PendingMessageWithId } from "../worker-types.js";

/** A positive safe integer no larger than `max`, else `fallback`. */
export function boundedInteger(value: unknown, fallback: number, max: number): number {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 && number <= max ? number : fallback;
}

/** Storage has one attribution context per response, so changes are batch barriers. */
export function sameObservationContext(first: PendingMessageWithId, next: PendingMessageWithId): boolean {
  return (
    next.type === "observation" &&
    first.prompt_number === next.prompt_number &&
    first.agentId === next.agentId &&
    first.agentType === next.agentType &&
    first.cwd === next.cwd
  );
}
