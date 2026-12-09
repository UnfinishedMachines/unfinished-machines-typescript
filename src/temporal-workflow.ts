// Workflow interceptors for Temporal. This file runs inside Temporal's workflow
// sandbox, so it imports nothing but Temporal's workflow package and does no I/O:
// what it learns goes to the worker through sinks (see temporal.ts).
import { proxySinks, workflowInfo } from "@temporalio/workflow";

const HEADER = "um-context";

interface Carried { eventId: string; traceId: string; userId?: string; convoId?: string; spanId?: string }
interface Payload { metadata?: Record<string, Uint8Array>; data?: Uint8Array }
type Headers = Record<string, Payload>;
type Next<I> = (input: I) => Promise<unknown>;
interface Sinks {
  unfinishedMachines: {
    started(carried: Carried, root: boolean): void;
    finished(carried: Carried, root: boolean, spanId: string, parentSpanId: string | undefined, error: string | undefined): void;
  };
}

const encode = (value: unknown): Payload => ({
  metadata: { encoding: new TextEncoder().encode("json/plain") },
  data: new TextEncoder().encode(JSON.stringify(value)),
});

function decode(payload: Payload | undefined): Partial<Carried> | undefined {
  try {
    return payload?.data ? JSON.parse(new TextDecoder().decode(payload.data)) : undefined;
  } catch {
    return undefined;
  }
}

export const interceptors = () => {
  const sinks = proxySinks<Sinks>();
  const info = workflowInfo();
  const id = info.runId.replace(/-/g, "");     // a run ID is a UUID: 32 hex digits, the size of a trace ID
  const spanId = id.slice(16);
  let carried: Carried = { eventId: `temporal:${info.runId}`, traceId: id };
  const withContext = <I extends { headers: Headers }>(input: I): I =>
    ({ ...input, headers: { ...input.headers, [HEADER]: encode({ ...carried, spanId }) } });
  return {
    inbound: [{
      async execute(input: { headers: Headers }, next: Next<{ headers: Headers }>): Promise<unknown> {
        const given = decode(input.headers?.[HEADER]);
        carried = { ...carried, ...given, spanId: undefined };
        const root = !given?.spanId;               // a child workflow is given its parent's span
        sinks.unfinishedMachines.started(carried, root);
        try {
          const result = await next(input);
          sinks.unfinishedMachines.finished(carried, root, spanId, given?.spanId, undefined);
          return result;
        } catch (error) {
          const name = (error as Error)?.name;
          const failure = name === "ContinueAsNew" ? undefined : `${name}: ${(error as Error)?.message}`;
          sinks.unfinishedMachines.finished(carried, root, spanId, given?.spanId, failure);
          throw error;
        }
      },
    }],
    outbound: [{
      scheduleActivity: <I extends { headers: Headers }>(input: I, next: Next<I>) => next(withContext(input)),
      scheduleLocalActivity: <I extends { headers: Headers }>(input: I, next: Next<I>) => next(withContext(input)),
      startChildWorkflowExecution: <I extends { headers: Headers }, R>(input: I, next: (input: I) => R) => next(withContext(input)),
    }],
  };
};
