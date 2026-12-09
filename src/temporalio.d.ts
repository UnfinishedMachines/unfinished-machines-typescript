// The two functions of Temporal's workflow package that the workflow interceptors use.
// Temporal is not a dependency of this package: the worker's own copy is the one that runs.
declare module "@temporalio/workflow" {
  export function proxySinks<T>(): T;
  export function workflowInfo(): { runId: string; workflowId: string; workflowType: string };
}
