import {
  Action,
  ApplicationContext,
  ExecutionContext,
  SpendRecorder,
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
import { seconds, usd } from "@agboss/core/units";
import { DoneDto, JobDto } from "./dto.js";
import { atGate, emit } from "./process-log.js";

/**
 * agbossjs/agboss#634 — a job held at its process's gate (it has spent nothing), then a paid
 * action: when the gate opens after the other process spent the tenant's day, the paid action is
 * refused before it runs — the budgets hold back every step that can spend, not only model steps.
 */

@Action({
  timeout: seconds(3600),
  effect: "at-least-once",
  reason: "a test fixture: a repeat of its step is harmless",
  name: "wait-action",
  description: "Waits at its process's gate",
  input: { job: JobDto },
  output: JobDto,
  deps: [ApplicationContext, ExecutionContext],
})
@AllowAmbientEffects({
  reason: "test fixture of the process tests: it logs to stdout and reads the test's environment",
})
@AllowInProcessState({
  reason: "test fixture of the process tests: the gate a test opens is per process",
})
export class WaitAction implements ActionHandler<WaitAction> {
  constructor(
    private readonly applicationContext: ApplicationContext,
    private readonly executionContext: ExecutionContext,
  ) {}

  async execute(input: InputOf<WaitAction>): Promise<OutputOf<WaitAction>> {
    const { name } = input.job;
    emit("waiting", { name, instanceId: this.applicationContext.instanceId });
    await atGate(this.executionContext.signal);
    return { name };
  }
}

@Action({
  timeout: seconds(3600),
  effect: "at-least-once",
  reason: "a test fixture: a repeat of its step is harmless",
  name: "paid-action",
  description: "Pays a service $1 for the job",
  input: { job: JobDto },
  output: DoneDto,
  deps: [ApplicationContext, SpendRecorder],
})
@AllowAmbientEffects({
  reason: "test fixture of the process tests: it logs to stdout and reads the test's environment",
})
export class PaidAction implements ActionHandler<PaidAction> {
  constructor(
    private readonly applicationContext: ApplicationContext,
    private readonly spendRecorder: SpendRecorder,
  ) {}

  execute(input: InputOf<PaidAction>): Promise<OutputOf<PaidAction>> {
    const { name } = input.job;
    const by = this.applicationContext.instanceId;
    emit("paid", { name, instanceId: by });
    this.spendRecorder.record({ service: "job-api", cost: usd(1) });
    return Promise.resolve({ name, by });
  }
}

@WorkflowStart({ name: "paid-hold-workflow-start", description: "A job to hold", input: JobDto })
export class PaidHoldWorkflowStart {}

@WorkflowFinish({ name: "paid-hold-workflow-finish", description: "Paid", output: DoneDto })
export class PaidHoldWorkflowFinish {}

@Workflow({
  name: "paid-hold-workflow",
  version: "1.0.0",
  historyTtl: Ttl.Forever,
  flow: [
    onStart(PaidHoldWorkflowStart)
      .toAction(WaitAction)
      .toAction(PaidAction)
      .toFinish(PaidHoldWorkflowFinish),
  ],
})
export class PaidHoldWorkflow {}
