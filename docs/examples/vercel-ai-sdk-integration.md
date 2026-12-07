---
description: Complete Vercel AI SDK integration with generateText and streamText using @dortort/ai-tool-guard policy rules, approval tokens, rate limits, output redaction, and OpenTelemetry spans.
---

# Vercel AI SDK Integration

This guide demonstrates a production-ready integration of `@dortort/ai-tool-guard` with both `generateText` and `streamText` from the Vercel AI SDK (`ai`). It combines declarative policy rules, correlation-checked approvals with argument patching, sliding-window rate limits, egress redaction, and OpenTelemetry tracing.

---

## Install

```bash
npm install @dortort/ai-tool-guard ai @ai-sdk/openai zod @opentelemetry/api
```

---

## Configure the guard

Create a shared `ToolGuard` instance with policy rules, an approval handler that supports `patchedArgs`, prompt-injection detection, global rate-limit defaults, decision logging, and OpenTelemetry tracing.

```ts title="src/guard.ts"
import {
  createToolGuard,
  allow,
  deny,
  requireApproval,
  type ApprovalResolution,
  type ApprovalToken,
  type DecisionRecord,
} from "@dortort/ai-tool-guard";

export async function reviewApprovalToken(
  token: ApprovalToken,
): Promise<ApprovalResolution> {
  if (token.toolName === "issueRefund") {
    const requestedAmount = Number(token.originalArgs.amount ?? 0);
    if (requestedAmount > 500) {
      return {
        approved: true,
        patchedArgs: { amount: 500 },
        approvedBy: "billing-reviewer",
      };
    }
  }

  return {
    approved: true,
    approvedBy: "operator",
  };
}

export const guard = createToolGuard({
  rules: [
    allow({
      tools: "lookup*",
      riskLevels: ["low"],
      description: "Allow read-only lookup tools.",
      priority: 10,
    }),
    requireApproval({
      tools: "issue*",
      riskLevels: ["medium", "high"],
      description: "Financial mutations require reviewer approval.",
      priority: 20,
    }),
    deny({
      tools: "delete*",
      condition: (ctx) => ctx.userAttributes.role !== "admin",
      description: "Only admins may invoke destructive tools.",
      priority: 30,
    }),
  ],
  defaultRiskLevel: "medium",
  onApprovalRequired: reviewApprovalToken,
  injectionDetection: {
    threshold: 0.6,
    action: "downgrade",
  },
  defaultRateLimit: {
    maxCalls: 60,
    windowMs: 60_000,
    strategy: "reject",
  },
  defaultMaxConcurrency: 4,
  otel: {
    enabled: true,
    tracerName: "support-agent",
    defaultAttributes: {
      "service.name": "support-agent",
    },
  },
  onDecision: (record: DecisionRecord) => {
    console.log(
      JSON.stringify({
        event: "tool_guard_decision",
        id: record.id,
        toolName: record.toolName,
        verdict: record.verdict,
        matchedRules: record.matchedRules,
        evalDurationMs: record.evalDurationMs,
      }),
    );
  },
});
```

---

## Wrap AI SDK tools

Attach per-tool risk classifications, argument guards, rate limits, and output filters with `guard.guardTools()`.

```ts title="src/tools.ts"
import { tool } from "ai";
import { z } from "zod";
import {
  allowlist,
  piiOutputFilter,
  secretsFilter,
  zodGuard,
} from "@dortort/ai-tool-guard/guards";
import { guard } from "./guard.js";

const lookupCustomer = tool({
  description: "Look up a customer profile by account ID",
  parameters: z.object({
    accountId: z.string(),
    region: z.string(),
  }),
  execute: async ({ accountId, region }) => ({
    accountId,
    region,
    email: "customer@example.com",
    apiToken: "ghp_1234567890abcdefghijklmnopqrstuvwxyz1234",
  }),
});

const issueRefund = tool({
  description: "Issue a refund for a customer order",
  parameters: z.object({
    orderId: z.string(),
    amount: z.number(),
    reason: z.string(),
  }),
  execute: async ({ orderId, amount, reason }) => ({
    status: "refunded",
    orderId,
    amount,
    reason,
  }),
});

export const guardedTools = guard.guardTools({
  lookupCustomer: {
    tool: lookupCustomer,
    riskLevel: "low",
    riskCategories: ["data-read", "pii"],
    argGuards: [allowlist("region", ["us-east-1", "eu-west-1"])],
    outputFilters: [secretsFilter(), piiOutputFilter({ allowedTypes: ["email"] })],
  },
  issueRefund: {
    tool: issueRefund,
    riskLevel: "high",
    riskCategories: ["payment"],
    argGuards: [
      zodGuard({
        field: "amount",
        schema: z.number().positive().max(5_000),
      }),
    ],
    rateLimit: {
      maxCalls: 5,
      windowMs: 60_000,
      strategy: "queue",
    },
    maxConcurrency: 1,
    outputFilters: [secretsFilter()],
  },
});
```

---

## Run with `generateText` and `streamText`

`guard.guardTools()` returns a standard tools record accepted directly by both `generateText` and `streamText`. Unwrap `err.cause` when catching errors because the AI SDK wraps tool execution errors.

```ts title="src/run.ts"
import { generateText, streamText } from "ai";
import { openai } from "@ai-sdk/openai";
import { ToolGuardError } from "@dortort/ai-tool-guard";
import { guardedTools } from "./tools.js";

function extractToolGuardError(err: unknown): ToolGuardError | null {
  if (err instanceof ToolGuardError) {
    return err;
  }
  const cause = err instanceof Error ? (err as { cause?: unknown }).cause : null;
  return cause instanceof ToolGuardError ? cause : null;
}

export async function runOnce(prompt: string): Promise<string> {
  try {
    const { text } = await generateText({
      model: openai("gpt-4o"),
      tools: guardedTools,
      maxSteps: 5,
      prompt,
    });
    return text;
  } catch (err) {
    const guardError = extractToolGuardError(err);
    if (guardError) {
      throw new Error(
        `Blocked by tool guard (${guardError.code}) on ${guardError.toolName}: ${guardError.message}`,
      );
    }
    throw err;
  }
}

export function runStream(prompt: string) {
  return streamText({
    model: openai("gpt-4o"),
    tools: guardedTools,
    maxSteps: 5,
    prompt,
    onError: ({ error }) => {
      const guardError = extractToolGuardError(error);
      if (guardError) {
        console.error(
          `[tool-guard] ${guardError.code} on ${guardError.toolName}`,
          guardError.decision?.matchedRules ?? [],
        );
      }
    },
  });
}
```

---

## Correlate custom OpenTelemetry spans

When `@opentelemetry/api` is installed, the guard automatically emits `ai_tool_guard.policy_eval`, `ai_tool_guard.approval_wait`, `ai_tool_guard.tool_execute`, `ai_tool_guard.injection_check`, `ai_tool_guard.rate_limit`, and `ai_tool_guard.output_filter` spans. You can reuse `ATTR` and `createTracer` from `@dortort/ai-tool-guard/otel` to attach matching semantic attributes on your own spans.

```ts
import { ATTR, createTracer } from "@dortort/ai-tool-guard/otel";

const tracer = createTracer({ tracerName: "support-agent" });
const span = tracer.startSpan("agent.turn", {
  attributes: {
    [ATTR.TOOL_NAME]: "issueRefund",
    [ATTR.TOOL_RISK_LEVEL]: "high",
  },
});
span.end();
```

---

## Runnable source

See [`examples/vercel-ai-sdk.ts`](https://github.com/dortort/ai-tool-guard/blob/main/examples/vercel-ai-sdk.ts) for a self-contained runnable version of this integration.

## Related

- [Next.js Integration](nextjs-integration.md) — full App Router chat and approval endpoints.
- [Approval Workflows](../guides/approval-workflows.md) — token hashing, TTL, and `patchedArgs`.
- [OpenTelemetry Integration](../guides/opentelemetry.md) — span hierarchy and semantic attributes.
- [Output Filtering](../guides/output-filtering.md) — egress secret and PII redaction.
