import { seconds } from "@agboss/core/units";
import {
  Action,
  ApplicationContext,
  ExecutionContext,
  onStart,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type ActionHandler,
  type InputOf,
  type OutputOf,
  AllowAmbientEffects,
  AllowInProcessState,
} from "@agboss/core";
import { DoneDto, JobDto } from "./dto.js";
import { atGate, emit } from "./process-log.js";

/**
 * AC1 — a workflow of two steps: `prepare` (told once per run: a checkpointed step is not repeated
 * on takeover) and `hold`, which waits at its process's gate — the step a process is killed in.
 */

/** Where a step ran: its process's instance and its place in the tree. */
const whereOf = (applicationContext: ApplicationContext, executionContext: ExecutionContext) => ({
  instanceId: applicationContext.instanceId,
  executionId: executionContext.executionId,
  rootExecutionId: executionContext.root.executionId,
  tenantId: executionContext.tenant.tenantId,
});

@Action({
  timeout: seconds(3600),
  effect: "at-least-once",
  reason: "a test fixture: a repeat of its step is harmless",
  name: "prepare-action",
  description: "Prepares the job",
  input: { job: JobDto },
  output: JobDto,
  deps: [ApplicationContext, ExecutionContext],
})
@AllowAmbientEffects({
  reason: "test fixture of the process tests: it logs to stdout and reads the test's environment",
})
export class PrepareAction implements ActionHandler<PrepareAction> {
  constructor(
    private readonly applicationContext: ApplicationContext,
    private readonly executionContext: ExecutionContext,
  ) {}

  execute(input: InputOf<PrepareAction>): Promise<OutputOf<PrepareAction>> {
    const { name } = input.job;
    emit("prepared", { name, ...whereOf(this.applicationContext, this.executionContext) });
    return Promise.resolve({ name });
  }
}

@Action({
  timeout: seconds(3600),
  effect: "at-least-once",
  reason: "a test fixture: a repeat of its step is harmless",
  name: "hold-action",
  description: "Holds the job until its process's gate opens",
  input: { job: JobDto },
  output: DoneDto,
  deps: [ApplicationContext, ExecutionContext],
})
@AllowAmbientEffects({
  reason: "test fixture of the process tests: it logs to stdout and reads the test's environment",
})
@AllowInProcessState({
  reason: "test fixture of the process tests: the gate a test opens is per process",
})
export class HoldAction implements ActionHandler<HoldAction> {
  constructor(
    private readonly applicationContext: ApplicationContext,
    private readonly executionContext: ExecutionContext,
  ) {}

  async execute(input: InputOf<HoldAction>): Promise<OutputOf<HoldAction>> {
    const { name } = input.job;
    const where = whereOf(this.applicationContext, this.executionContext);
    emit("holding", { name, ...where });
    await atGate(this.executionContext.signal);
    return { name, by: where.instanceId };
  }
}

@WorkflowStart({ name: "takeover-workflow-start", description: "A job to hold", input: JobDto })
export class TakeoverWorkflowStart {}

@WorkflowFinish({ name: "takeover-workflow-finish", description: "Held", output: DoneDto })
export class TakeoverWorkflowFinish {}

@Workflow({
  name: "takeover-workflow",
  version: "1.0.0",
  historyTtl: Ttl.Forever,
  flow: [
    onStart(TakeoverWorkflowStart)
      .toAction(PrepareAction)
      .toAction(HoldAction)
      .toFinish(TakeoverWorkflowFinish),
  ],
})
export class TakeoverWorkflow {}
