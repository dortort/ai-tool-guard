---
description: Multi-step agent runtime and Claude Code tool-loop guardrails using conversation-aware policies, session risk escalation, and offline trace simulation in @dortort/ai-tool-guard.
---

# Agent Runtime & Multi-Step Tool-Loop Guardrails

Autonomous coding agents and multi-step tool loops (such as Claude Code workflows or long-running AI SDK loops) call dozens of tools across a single session. Static per-call rules miss cumulative risk: repeated failures, rising suspicion scores, or privilege creep across turns.

This guide combines `resolveConversationContext`, session-aware policy rules, and offline trace `simulate()` validation to guard multi-step agent loops safely.

---

## Track session state across tool steps

Maintain a mutable session tracker for each agent run and expose it through `resolveConversationContext`. Update `priorFailures`, `riskScore`, and `recentApprovals` as steps complete.

```ts title="src/session-guard.ts"
import {
  createToolGuard,
  allow,
  deny,
  requireApproval,
  type ConversationContext,
  type DecisionRecord,
} from "@dortort/ai-tool-guard";
import {
  denylist,
  regexGuard,
  secretsFilter,
} from "@dortort/ai-tool-guard/guards";

export interface AgentSessionState {
  sessionId: string;
  riskScore: number;
  priorFailures: number;
  recentApprovals: string[];
  stepCount: number;
}

export function createAgentLoopGuard(session: AgentSessionState) {
  const decisionLog: DecisionRecord[] = [];

  const guard = createToolGuard({
    resolveConversationContext: (): ConversationContext => ({
      sessionId: session.sessionId,
      riskScore: session.riskScore,
      priorFailures: session.priorFailures,
      recentApprovals: [...session.recentApprovals],
      metadata: {
        stepCount: session.stepCount,
      },
    }),
    rules: [
      allow({
        tools: ["readFile", "listFiles", "grepCode"],
        riskLevels: ["low"],
        description: "Allow read-only workspace inspection tools.",
        priority: 10,
      }),
      requireApproval({
        tools: "writeFile",
        riskLevels: ["medium", "high"],
        condition: (ctx) =>
          !(ctx.conversation?.recentApprovals ?? []).includes("writeFile") ||
          (ctx.conversation?.riskScore ?? 0) >= 0.3,
        description: "Require approval for file writes unless already approved in a low-risk session.",
        priority: 20,
      }),
      requireApproval({
        tools: "runShell",
        riskLevels: ["medium", "high"],
        description: "Shell execution always requires approval.",
        priority: 20,
      }),
      requireApproval({
        tools: "*",
        condition: (ctx) => (ctx.conversation?.priorFailures ?? 0) >= 3,
        description: "Require human review after 3 tool failures in a session.",
        priority: 50,
      }),
      deny({
        tools: "*",
        condition: (ctx) => (ctx.conversation?.riskScore ?? 0) >= 0.8,
        description: "Circuit-break the session when cumulative risk reaches 0.8.",
        priority: 100,
      }),
    ],
    injectionDetection: {
      threshold: 0.6,
      action: "downgrade",
    },
    defaultRateLimit: {
      maxCalls: 30,
      windowMs: 60_000,
      strategy: "reject",
    },
    onApprovalRequired: async (token) => {
      session.recentApprovals.push(token.toolName);
      return {
        approved: true,
        approvedBy: "developer-cli",
      };
    },
    onDecision: (record) => {
      decisionLog.push(record);
      if (record.verdict === "deny") {
        session.riskScore = Math.min(1, session.riskScore + 0.25);
      }
    },
  });

  const shellArgGuards = [
    regexGuard("command", /\b(rm\s+-rf|curl\b.*\|\s*sh|chmod\s+777)\b/i, {
      mustMatch: false,
      message: "Destructive or remote-pipe shell commands are forbidden.",
    }),
    denylist("cwd", ["/", "/etc", "/usr"]),
  ];

  const outputFilters = [secretsFilter()];

  return { guard, decisionLog, shellArgGuards, outputFilters };
}
```

---

## Dry-run and replay recorded agent traces before rollout

Before shipping new policy rules to an active agent fleet, replay recorded tool-call traces with `simulate()` from `@dortort/ai-tool-guard/policy`. No tools execute; every call yields a `DecisionRecord` with `dryRun: true`.

```ts title="src/replay-trace.ts"
import {
  simulate,
  allow,
  deny,
  requireApproval,
  type RecordedToolCall,
} from "@dortort/ai-tool-guard/policy";
import type { GuardOptions, ToolGuardConfig } from "@dortort/ai-tool-guard";

const recordedTrace: RecordedToolCall[] = [
  { toolName: "readFile", args: { path: "src/index.ts" }, userAttributes: { role: "developer" } },
  { toolName: "writeFile", args: { path: "src/index.ts", content: "..." }, userAttributes: { role: "developer" } },
  { toolName: "runShell", args: { command: "npm test", cwd: "/workspace" }, userAttributes: { role: "developer" } },
  { toolName: "deployProd", args: { tag: "v1.2.0" }, userAttributes: { role: "developer" } },
];

const candidatePolicy: GuardOptions = {
  rules: [
    allow({ tools: ["readFile", "grepCode"], riskLevels: ["low"], priority: 10 }),
    requireApproval({ tools: ["writeFile", "runShell"], riskLevels: ["medium", "high"], priority: 20 }),
    deny({
      tools: "deploy*",
      condition: (ctx) => ctx.userAttributes.role !== "release-manager",
      description: "Only release managers can trigger deployments.",
      priority: 30,
    }),
  ],
};

const toolConfigs: Record<string, ToolGuardConfig> = {
  readFile: { riskLevel: "low", riskCategories: ["filesystem", "data-read"] },
  writeFile: { riskLevel: "medium", riskCategories: ["filesystem", "data-write"] },
  runShell: { riskLevel: "high", riskCategories: ["filesystem"] },
  deployProd: { riskLevel: "critical", riskCategories: ["network"] },
};

export async function validatePolicyCandidate() {
  const result = await simulate(recordedTrace, candidatePolicy, toolConfigs);
  console.log("Summary:", result.summary);
  for (const item of result.blocked) {
    console.log(
      `[${item.decision.verdict}] ${item.toolCall.toolName}: ${item.decision.reason}`,
    );
  }
  return result;
}
```

---

## Global dry-run shadow mode

To observe a new guard configuration live inside an agent loop without executing side-effecting tools, pass `dryRun: true` to `createToolGuard()`. Every wrapped tool skips `execute()` and returns `{ dryRun: true, toolName, args }` while still emitting `DecisionRecord` events and OpenTelemetry spans.

```ts
import { createToolGuard, defaultPolicy } from "@dortort/ai-tool-guard";

const shadowGuard = createToolGuard({
  dryRun: true,
  rules: defaultPolicy(),
  onDecision: (record) => {
    console.log(`[shadow:${record.verdict}] ${record.toolName}`);
  },
});
```

---

## Runnable source

See [`examples/agent-loop-guardrails.ts`](https://github.com/dortort/ai-tool-guard/blob/main/examples/agent-loop-guardrails.ts) for a self-contained runnable example covering multi-step session risk escalation and trace simulation.

## Related

- [Conversation-Aware Policies](../guides/conversation-aware-policies.md) — `ConversationContext` fields and dynamic risk scoring.
- [Simulation & Dry-Run](../guides/simulation.md) — global dry-run and `simulate()` trace evaluation.
- [Simulation & Testing Example](simulation-testing.md) — CI/CD policy regression testing.
