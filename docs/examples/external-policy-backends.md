---
description: Integrate external authorization engines — Open Policy Agent (OPA), AWS Cedar, and custom ABAC adapters — with @dortort/ai-tool-guard via PolicyBackend.
---

# External Policy Backends (OPA, Cedar, ABAC)

`@dortort/ai-tool-guard` delegates policy decisions to any external authorization engine through the `PolicyBackend` interface. This example shows three concrete adapters — Open Policy Agent (OPA/Rego), AWS Cedar, and a custom Attribute-Based Access Control (ABAC) service — plus fail-closed wrapping and local escalation guardrails.

---

## How backends combine with local rules

`evaluatePolicy()` runs `options.backend.evaluate(ctx)` first and then evaluates any built-in `options.rules` with unidirectional escalation (`deny` > `require-approval` > `allow`). That means local safety rules can always tighten an external verdict, while never loosening a backend `deny`.

---

## Open Policy Agent (OPA / Rego) adapter

```ts title="src/backends/opa.ts"
import type {
  DecisionVerdict,
  PolicyBackend,
  PolicyBackendResult,
  PolicyContext,
} from "@dortort/ai-tool-guard";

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
```

---

## AWS Cedar authorization adapter

Map `PolicyContext` into a Cedar `principal`, `action`, `resource`, and `context` tuple. This adapter works with AWS Verified Permissions or a local Cedar authorization service.

```ts title="src/backends/cedar.ts"
import type {
  PolicyBackend,
  PolicyBackendResult,
  PolicyContext,
} from "@dortort/ai-tool-guard";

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
```

---

## Custom ABAC adapter with fail-closed wrapper

Combine attribute-based checks (tenant, clearance, region, and argument amount thresholds) with a fail-closed wrapper so transport outages never turn into silent allows.

```ts title="src/backends/abac.ts"
import {
  createToolGuard,
  deny,
  type PolicyBackend,
  type PolicyBackendResult,
  type PolicyContext,
} from "@dortort/ai-tool-guard";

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

export const guard = createToolGuard({
  backend: withFailClosed(createAbacBackend()),
  rules: [
    deny({
      tools: "*",
      riskLevels: ["critical"],
      description: "Hard stop for critical-risk tools regardless of backend verdict.",
      priority: 1000,
    }),
  ],
  resolveUserAttributes: () => ({
    userId: "usr_42",
    tenantId: "acme",
    department: "finance",
    clearance: 3,
  }),
  onApprovalRequired: async (token) => ({
    approved: true,
    approvedBy: "cfo-approver",
  }),
});
```

---

## Runnable source

See [`examples/external-policy-backends.ts`](https://github.com/dortort/ai-tool-guard/blob/main/examples/external-policy-backends.ts) for a self-contained runnable example exercising OPA, Cedar, and ABAC adapters together with local escalation rules.

## Related

- [External Backends Guide](../guides/external-backends.md) — evaluation lifecycle and escalation rules.
- [Policy Engine](../guides/policy-engine.md) — built-in `PolicyRule` priority and composition.
- [API Reference — Policy](../api/policy.md) — `PolicyBackend`, `PolicyBackendResult`, and `PolicyContext`.
