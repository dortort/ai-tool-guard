import { tool } from "ai";
import { z } from "zod";
import {
  createToolGuard,
  ToolGuardError,
  type AiSdkTool,
  type DecisionVerdict,
  type PolicyBackend,
  type PolicyBackendResult,
  type PolicyContext,
} from "@dortort/ai-tool-guard";
import { deny } from "@dortort/ai-tool-guard/policy";

interface OpaDecisionResponse {
  result?: {
    verdict?: unknown;
    reason?: string;
    matched_rules?: string[];
  };
}

function isDecisionVerdict(value: unknown): value is DecisionVerdict {
  return value === "allow" || value === "deny" || value === "require-approval";
}

export function createOpaBackend(policyUrl: string): PolicyBackend {
  return {
    name: "opa",
    async evaluate(ctx: PolicyContext): Promise<PolicyBackendResult> {
      const response = await fetch(policyUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          input: {
            toolName: ctx.toolName,
            args: ctx.args,
            user: ctx.userAttributes,
            conversation: ctx.conversation,
            dryRun: ctx.dryRun ?? false,
          },
        }),
      });

      if (!response.ok) {
        throw new Error(`OPA policy endpoint returned HTTP ${response.status}`);
      }

      const payload = (await response.json()) as OpaDecisionResponse;
      const decision = payload.result;

      if (!isDecisionVerdict(decision?.verdict)) {
        return {
          verdict: "deny",
          reason: "OPA returned an unrecognized or missing verdict; failing closed.",
          matchedRules: ["opa:default-deny"],
        };
      }

      return {
        verdict: decision.verdict,
        reason: decision.reason ?? `OPA returned ${decision.verdict}.`,
        matchedRules: decision.matched_rules ?? ["opa:policy"],
        attributes: { policyEngine: "opa" },
      };
    },
  };
}

export interface CedarDecision {
  decision: "ALLOW" | "DENY";
  determiningPolicies: string[];
  errors: string[];
}

export interface CedarAuthorizer {
  isAuthorized(request: {
    principal: string;
    action: string;
    resource: string;
    context: Record<string, unknown>;
  }): Promise<CedarDecision>;
}

export function createCedarBackend(
  authorizer: CedarAuthorizer,
  namespace = "AiToolGuard",
): PolicyBackend {
  return {
    name: "cedar",
    async evaluate(ctx: PolicyContext): Promise<PolicyBackendResult> {
      const userId = String(ctx.userAttributes.userId ?? "anonymous");
      const tenantId = String(ctx.userAttributes.tenantId ?? "default");

      const result = await authorizer.isAuthorized({
        principal: `${namespace}::User::"${userId}"`,
        action: `${namespace}::Action::"${ctx.toolName}"`,
        resource: `${namespace}::Tenant::"${tenantId}"`,
        context: {
          args: ctx.args,
          role: ctx.userAttributes.role ?? "guest",
          sessionRiskScore: ctx.conversation?.riskScore ?? 0,
        },
      });

      if (result.errors.length > 0) {
        return {
          verdict: "deny",
          reason: `Cedar evaluation error: ${result.errors.join("; ")}`,
          matchedRules: ["cedar:error-deny"],
        };
      }

      const allowed = result.decision === "ALLOW";
      return {
        verdict: allowed ? "allow" : "deny",
        reason: allowed
          ? `Cedar authorized ${ctx.toolName} for ${userId}.`
          : `Cedar denied ${ctx.toolName} for ${userId}.`,
        matchedRules: result.determiningPolicies.map((id) => `cedar:${id}`),
        attributes: {
          policyEngine: "cedar",
          tenantId,
        },
      };
    },
  };
}

export function withFailClosed(backend: PolicyBackend): PolicyBackend {
  return {
    name: `${backend.name}-fail-closed`,
    async evaluate(ctx: PolicyContext): Promise<PolicyBackendResult> {
      try {
        return await backend.evaluate(ctx);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          verdict: "deny",
          reason: `Policy backend "${backend.name}" failed (${message}); failing closed.`,
          matchedRules: [`${backend.name}:fail-closed`],
        };
      }
    },
  };
}

export function createAbacBackend(): PolicyBackend {
  return {
    name: "custom-abac",
    async evaluate(ctx: PolicyContext): Promise<PolicyBackendResult> {
      const clearance = Number(ctx.userAttributes.clearance ?? 0);
      const department = String(ctx.userAttributes.department ?? "general");
      const amount = Number(ctx.args.amount ?? 0);

      if (ctx.toolName === "wireTransfer") {
        if (department !== "finance" || clearance < 3) {
          return {
            verdict: "deny",
            reason: "Wire transfers require finance department clearance >= 3.",
            matchedRules: ["abac:finance-clearance"],
          };
        }
        if (amount > 10_000) {
          return {
            verdict: "require-approval",
            reason: "Wire transfers above $10,000 require dual sign-off.",
            matchedRules: ["abac:high-value-approval"],
            attributes: { department, clearance },
          };
        }
      }

      return {
        verdict: "allow",
        reason: "ABAC attributes satisfied.",
        matchedRules: ["abac:default-allow"],
        attributes: { department, clearance },
      };
    },
  };
}

async function main() {
  const wireTransferTool = tool({
    description: "Initiate an outgoing wire transfer",
    parameters: z.object({
      recipient: z.string(),
      amount: z.number().positive(),
    }),
    execute: async ({ recipient, amount }) => ({
      status: "sent",
      recipient,
      amount,
    }),
  });

  const guard = createToolGuard({
    backend: withFailClosed(createAbacBackend()),
    rules: [
      deny({
        tools: "*",
        riskLevels: ["critical"],
        description: "Critical-risk tools are always denied locally.",
        priority: 1000,
      }),
    ],
    resolveUserAttributes: () => ({
      userId: "usr_42",
      tenantId: "acme",
      department: "finance",
      clearance: 3,
    }),
    onApprovalRequired: async (token) => {
      console.log(`Approval requested for ${token.toolName}:`, token.originalArgs);
      return { approved: true, approvedBy: "cfo-approver" };
    },
    onDecision: (record) => {
      console.log(`[${record.verdict}] ${record.toolName} (${record.matchedRules.join(", ")})`);
    },
  });

  const guarded = guard.guardTools({
    wireTransfer: {
      tool: wireTransferTool as unknown as AiSdkTool,
      riskLevel: "high",
      riskCategories: ["payment"],
    },
    purgeLedger: {
      tool: wireTransferTool as unknown as AiSdkTool,
      riskLevel: "critical",
      riskCategories: ["data-delete"],
    },
  });

  const transferResult = await guarded.wireTransfer.execute!(
    { recipient: "vendor-9", amount: 25_000 },
    { toolCallId: "call-1" },
  );
  console.log("Wire transfer result:", transferResult);

  try {
    await guarded.purgeLedger.execute!(
      { recipient: "none", amount: 1 },
      { toolCallId: "call-2" },
    );
  } catch (err) {
    if (err instanceof ToolGuardError && err.code === "policy-denied") {
      console.log("Local escalation blocked critical tool:", err.message);
    } else {
      throw err;
    }
  }
}

void main();
