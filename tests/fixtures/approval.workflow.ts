import {
  Agent,
  ApplicationContext,
  Channel,
  ChannelOutcome,
  inline,
  onStart,
  PauseRespondent,
  Tool,
  ToolApproval,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type ToolHandler,
  AllowAmbientEffects,
} from "@agboss/core";
import {
  CircuitBreakerPolicy,
  ModelCost,
  ModelProvider,
  ModelProviderMessageRole,
  type ModelProviderRequest,
  type ModelProviderResponse,
} from "@agboss/core/models";
import { days, minutes, seconds, usd } from "@agboss/core/units";
import { DoneDto, JobDto } from "./dto.js";
import { emit } from "./process-log.js";

/**
 * AC3 — a clerk agent that ships a job through `ship-tool`, whose approval target's channel only
 * queues the ask: the execution pauses, its pause kept in PostgreSQL, until a resume answers it —
 * on any instance. The model is a deterministic provider of this file: first it calls the tool,
 * then, once the tool's result is in the conversation, it answers with that result.
 */

@ToolApproval({
  name: "ship-tool-approval",
  description: "An operator approves shipping a job",
  input: JobDto,
  respondent: PauseRespondent.Owner,
  timeout: days(365),
})
export class ShipToolApproval {}

@Channel({
  name: "queued-ship-approval-channel",
  description: "Leaves the ask in the pause store",
  target: ShipToolApproval,
  ttl: days(1),
})
export class QueuedShipApprovalChannel {
  send(): Promise<ChannelOutcome<ShipToolApproval>> {
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

@Tool({
  timeout: seconds(3600),
  effect: "at-least-once",
  reason: "a test fixture: a repeat of its step is harmless",
  name: "ship-tool",
  description: "Ships the job, once an operator approved it",
  approval: ShipToolApproval,
  input: JobDto,
  output: DoneDto,
  deps: [ApplicationContext],
})
@AllowAmbientEffects({
  reason: "test fixture of the process tests: it logs to stdout and reads the test's environment",
})
export class ShipTool implements ToolHandler<JobDto, DoneDto> {
  constructor(private readonly applicationContext: ApplicationContext) {}

  execute({ name }: JobDto): Promise<DoneDto> {
    const { instanceId } = this.applicationContext;
    emit("shipped", { name, instanceId });
    return Promise.resolve({ name, by: instanceId });
  }
}

/** The first `"key": "value"` of `text`. */
const fieldOf = (text: string, key: string): string =>
  new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`, "u").exec(text)?.[1] ?? "";

const USAGE = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 };

@ModelProvider({
  name: "offline-clerk-model-provider",
  description: "A deterministic clerk: ships the job, then answers with what was shipped",
  model: "offline/clerk",
  timeout: seconds(30),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromResponse(),
  circuitBreakerPolicy: CircuitBreakerPolicy.fixed({
    failureThreshold: 5,
    failureWindow: minutes(1),
    openDuration: seconds(10),
  }),
})
export class OfflineClerkModelProvider {
  complete(request: ModelProviderRequest): Promise<ModelProviderResponse> {
    const shipped = request.messages.find((line) => line.role === ModelProviderMessageRole.Tool);
    const asked = request.messages.find((line) => line.role === ModelProviderMessageRole.User);
    const answer = request.tools.find((tool) => tool.name.startsWith("answer-"))?.name ?? "";
    const call =
      shipped === undefined
        ? {
            id: "call-ship",
            name: request.tools.find((tool) => !tool.name.startsWith("answer-"))?.name ?? "",
            arguments: { name: fieldOf(asked?.text ?? "", "name") },
          }
        : {
            id: "call-answer",
            name: answer,
            arguments: { name: fieldOf(shipped.text, "name"), by: fieldOf(shipped.text, "by") },
          };
    return Promise.resolve({ text: "", toolCalls: [call], usage: USAGE, cost: usd(0.0001) });
  }
}

@Agent({
  name: "clerk-agent",
  description: "Ships a job",
  prompt: inline("Ship the job with ship-tool, then answer with what was shipped."),
  modelProvider: OfflineClerkModelProvider,
  input: { job: JobDto },
  output: DoneDto,
  tools: [ShipTool],
  executionLimits: { maxToolCalls: 2 },
})
export class ClerkAgent {}

@WorkflowStart({ name: "approval-workflow-start", description: "A job to ship", input: JobDto })
export class ApprovalWorkflowStart {}

@WorkflowFinish({ name: "approval-workflow-finish", description: "Shipped", output: DoneDto })
export class ApprovalWorkflowFinish {}

@Workflow({
  name: "approval-workflow",
  version: "1.0.0",
  historyTtl: Ttl.Forever,
  flow: [onStart(ApprovalWorkflowStart).toAgent(ClerkAgent).toFinish(ApprovalWorkflowFinish)],
})
export class ApprovalWorkflow {}

/** The same shipping, a second time: its own tool, so its call asks its own approval. */
@Tool({
  timeout: seconds(3600),
  effect: "at-least-once",
  reason: "a test fixture: a repeat of its step is harmless",
  name: "reship-tool",
  description: "Ships the job once more, once an operator approved it",
  approval: ShipToolApproval,
  input: JobDto,
  output: DoneDto,
  deps: [ApplicationContext],
})
@AllowAmbientEffects({
  reason: "test fixture of the process tests: it logs to stdout and reads the test's environment",
})
export class ReshipTool implements ToolHandler<JobDto, DoneDto> {
  constructor(private readonly applicationContext: ApplicationContext) {}

  execute({ name }: JobDto): Promise<DoneDto> {
    const { instanceId } = this.applicationContext;
    emit("shipped", { name, instanceId });
    return Promise.resolve({ name, by: instanceId });
  }
}

/**
 * agbossjs/agboss#682 — a second approval on the same tree: the clerk's job shipped again by a
 * recheck clerk, whose call waits for its own answer. Two pauses, two resumes: the second resume
 * continues from the checkpoint the first one's pass wrote last.
 */
@Agent({
  name: "recheck-clerk-agent",
  description: "Ships a shipped job once more",
  prompt: inline("Ship the job with ship-tool, then answer with what was shipped."),
  modelProvider: OfflineClerkModelProvider,
  input: { done: DoneDto },
  output: DoneDto,
  tools: [ReshipTool],
  executionLimits: { maxToolCalls: 2 },
})
export class RecheckClerkAgent {}

@WorkflowStart({
  name: "two-approvals-workflow-start",
  description: "A job to ship twice",
  input: JobDto,
})
export class TwoApprovalsWorkflowStart {}

@WorkflowFinish({
  name: "two-approvals-workflow-finish",
  description: "Shipped twice",
  output: DoneDto,
})
export class TwoApprovalsWorkflowFinish {}

@Workflow({
  name: "two-approvals-workflow",
  version: "1.0.0",
  historyTtl: Ttl.Forever,
  flow: [
    onStart(TwoApprovalsWorkflowStart)
      .toAgent(ClerkAgent)
      .toAgent(RecheckClerkAgent)
      .toFinish(TwoApprovalsWorkflowFinish),
  ],
})
export class TwoApprovalsWorkflow {}
