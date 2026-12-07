import { generateText, streamText, tool } from "ai";
import { z } from "zod";
import {
  createToolGuard,
  ToolGuardError,
  type ApprovalResolution,
  type ApprovalToken,
  type DecisionRecord,
} from "@dortort/ai-tool-guard";
import { allow, deny, requireApproval } from "@dortort/ai-tool-guard/policy";
import {
  allowlist,
  piiOutputFilter,
  secretsFilter,
  zodGuard,
} from "@dortort/ai-tool-guard/guards";
import { ATTR, createTracer } from "@dortort/ai-tool-guard/otel";

async function reviewApprovalToken(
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

export function extractToolGuardError(err: unknown): ToolGuardError | null {
  if (err instanceof ToolGuardError) {
    return err;
  }
  const cause = err instanceof Error ? (err as { cause?: unknown }).cause : null;
  return cause instanceof ToolGuardError ? cause : null;
}

export async function runGuardedGenerateText(
  model: Parameters<typeof generateText>[0]["model"],
  prompt: string,
): Promise<string> {
  const tracer = createTracer({ tracerName: "support-agent" });
  const span = tracer.startSpan("agent.generate_text", {
    attributes: {
      [ATTR.TOOL_RISK_LEVEL]: "high",
    },
  });

  try {
    const { text } = await generateText({
      model,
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
  } finally {
    span.end();
  }
}

export function runGuardedStreamText(
  model: Parameters<typeof streamText>[0]["model"],
  prompt: string,
) {
  return streamText({
    model,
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
