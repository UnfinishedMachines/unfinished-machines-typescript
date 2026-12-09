// Temporal: a workflow becomes one event, each activity a tool span, and child
// workflows nest under their parent. Pass `interceptors.client` to the Temporal
// client, and `interceptors.activity`, `workflowModules` and `sinks` to the worker.
import { UnfinishedMachines, type Interaction, type Options } from "./index.ts";

const HEADER = "um-context";

export interface TemporalOptions extends Options {
  /** The end user that workflows started by this client are for. Default: the workflow ID. */
  userId?: string;
  convoId?: string;
  /** The event name. Default: the workflow type. */
  event?: string;
}

interface Carried { eventId: string; traceId: string; userId?: string; convoId?: string; spanId?: string }
interface Payload { metadata?: Record<string, Uint8Array>; data?: Uint8Array }
interface WithHeaders { headers: Record<string, Payload> }
interface WorkflowInfo { workflowId: string; runId: string; workflowType: string; startTime?: Date | string | number }

const encode = (value: unknown): Payload => ({
  metadata: { encoding: new TextEncoder().encode("json/plain") },
  data: new TextEncoder().encode(JSON.stringify(value)),
});

function decode(payload: Payload | undefined): Carried | undefined {
  try {
    const value = payload?.data ? JSON.parse(new TextDecoder().decode(payload.data)) : undefined;
    return value?.eventId && value?.traceId ? value : undefined;
  } catch {
    return undefined;
  }
}

export function createTemporal(options: TemporalOptions = {}) {
  const um = new UnfinishedMachines(options);
  const turnFor = (carried: Carried, info?: WorkflowInfo): Interaction => {
    const turn = um.resume(carried.eventId, {
      userId: carried.userId ?? info?.workflowId, convoId: carried.convoId, event: options.event ?? info?.workflowType,
    });
    turn.continueTrace(carried.traceId, carried.spanId);
    return turn;
  };
  const addIdentity = <I extends WithHeaders>(input: I): I => (options.userId || options.convoId
    ? { ...input, headers: { ...input.headers, [HEADER]: encode({ userId: options.userId, convoId: options.convoId }) } }
    : input);

  return {
    interceptors: {
      /** For `new Client({ interceptors: { workflow: [...] } })`: carries `userId` and `convoId` to the worker. */
      client: {
        start: <I extends WithHeaders, R>(input: I, next: (input: I) => R): R => next(addIdentity(input)),
        signalWithStart: <I extends WithHeaders, R>(input: I, next: (input: I) => R): R => next(addIdentity(input)),
      },
      /** For `Worker.create({ interceptors: { activity: [...] } })`: records each activity as a tool span. */
      activity: (context: { info: { activityType: string } }) => ({
        inbound: {
          execute<I extends WithHeaders & { args: unknown[] }, R>(input: I, next: (input: I) => Promise<R>): Promise<R> {
            const carried = decode(input.headers?.[HEADER]);
            if (!um.enabled || !carried) return next(input);
            return turnFor(carried).withTool(context.info.activityType,
              { input: input.args.length === 1 ? input.args[0] : input.args }, () => next(input));
          },
        },
      }),
    },
    /** For `Worker.create({ sinks })`. */
    sinks: {
      unfinishedMachines: {
        started: {
          callDuringReplay: false,
          fn(info: WorkflowInfo, carried: Carried, root: boolean): void {
            if (!root) return;
            um.begin({
              eventId: carried.eventId, userId: carried.userId ?? info.workflowId, convoId: carried.convoId,
              event: options.event ?? info.workflowType, input: `Workflow: ${info.workflowType}`,
              properties: { "temporal.workflow_type": info.workflowType, "temporal.workflow_id": info.workflowId,
                            "temporal.run_id": info.runId },
            });
          },
        },
        finished: {
          callDuringReplay: false,
          fn(info: WorkflowInfo, carried: Carried, root: boolean, spanId: string, parentSpanId: string | undefined,
             error: string | undefined): void {
            const turn = turnFor(carried, info);
            const end = Date.now();
            const start = info.startTime === undefined ? end : new Date(info.startTime).getTime();
            turn.recordSpan("task", info.workflowType, Number.isFinite(start) ? start : end, end, error, spanId, parentSpanId);
            if (!root) return;
            if (error) turn.setProperty("error", error);
            void turn.finish({ output: `Workflow ${error ? "failed" : "completed"}: ${info.workflowType}` });
          },
        },
      },
    },
    flush: () => um.flush(),
    shutdown: () => um.close(),
  };
}
