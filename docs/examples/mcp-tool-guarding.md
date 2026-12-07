---
description: Guarding MCP-backed tools with @dortort/ai-tool-guard/mcp schema fingerprinting, drift detection, ToolGuardError enforcement, argument validation, and output filtering.
---

# Guarding MCP-Backed Tools

Model Context Protocol (MCP) servers expose tool schemas dynamically at runtime. This guide shows how to combine `@dortort/ai-tool-guard/mcp` schema fingerprinting and drift detection with `createToolGuard()` so your agent refuses to execute drifted or unpinned MCP tools while enforcing policies, argument guards, and egress filters on every approved tool call.

---

## Install

```bash
npm install @dortort/ai-tool-guard ai zod
```

---

## Pin approved MCP schemas

During deployment or review, hash each MCP tool schema with `pinFingerprint()` and persist the resulting `FingerprintStore` snapshot.

```ts title="src/pin-mcp-tools.ts"
import { writeFileSync } from "node:fs";
import { FingerprintStore, pinFingerprint } from "@dortort/ai-tool-guard/mcp";

export interface McpToolDescriptor {
  toolName: string;
  serverId: string;
  description: string;
  schema: Record<string, unknown>;
}

export async function exportApprovedPins(
  tools: McpToolDescriptor[],
  environment: string,
  outputPath: string,
): Promise<void> {
  const store = new FingerprintStore();

  for (const descriptor of tools) {
    const fingerprint = await pinFingerprint(
      descriptor.toolName,
      descriptor.serverId,
      descriptor.schema,
      environment,
    );
    store.set(fingerprint);
  }

  writeFileSync(outputPath, store.export(), "utf-8");
}
```

---

## Verify drift before registering MCP tools

At startup (or before refreshing MCP tool definitions), compare live server schemas against the pinned store with `detectDrift()`. Throw a `ToolGuardError` with code `"mcp-drift"` whenever a pinned schema changes or an unpinned tool appears.

```ts title="src/mcp-guard.ts"
import { readFileSync } from "node:fs";
import {
  createToolGuard,
  ToolGuardError,
  allow,
  requireApproval,
  type AiSdkTool,
} from "@dortort/ai-tool-guard";
import {
  allowlist,
  piiOutputFilter,
  secretsFilter,
} from "@dortort/ai-tool-guard/guards";
import {
  computeFingerprint,
  detectDrift,
  FingerprintStore,
} from "@dortort/ai-tool-guard/mcp";
import { ATTR, createTracer } from "@dortort/ai-tool-guard/otel";

export interface LiveMcpTool {
  serverId: string;
  toolName: string;
  schema: Record<string, unknown>;
  aiTool: AiSdkTool;
  riskLevel: "low" | "medium" | "high" | "critical";
}

export async function buildGuardedMcpTools(
  pinsPath: string,
  liveTools: LiveMcpTool[],
): Promise<Record<string, AiSdkTool>> {
  const store = new FingerprintStore();
  store.import(readFileSync(pinsPath, "utf-8"));

  const driftResult = await detectDrift(
    store.getAll(),
    liveTools.map(({ toolName, serverId, schema }) => ({
      toolName,
      serverId,
      schema,
    })),
  );

  if (driftResult.drifted) {
    const tracer = createTracer({ tracerName: "mcp-guard" });
    const span = tracer.startSpan("ai_tool_guard.mcp_drift", {
      attributes: {
        [ATTR.MCP_DRIFT_DETECTED]: true,
      },
    });
    span.end();

    const firstChange = driftResult.changes[0]!;
    const summary = driftResult.changes
      .map((change) => `${change.serverId}:${change.toolName} — ${change.remediation}`)
      .join("\n");

    throw new ToolGuardError(
      `MCP schema drift detected:\n${summary}`,
      "mcp-drift",
      firstChange.toolName,
    );
  }

  const guard = createToolGuard({
    rules: [
      allow({
        tools: ["readFile", "searchDocs"],
        riskLevels: ["low"],
        description: "Allow pinned read-only MCP tools.",
        priority: 10,
      }),
      requireApproval({
        tools: "*",
        riskLevels: ["medium", "high"],
        description: "Require approval for mutating MCP tools.",
        priority: 5,
      }),
    ],
    injectionDetection: {
      threshold: 0.5,
      action: "deny",
    },
    onApprovalRequired: async (token) => ({
      approved: true,
      approvedBy: "mcp-operator",
    }),
  });

  const guarded: Record<string, AiSdkTool> = {};

  for (const liveTool of liveTools) {
    const mcpFingerprint = await computeFingerprint(
      liveTool.toolName,
      liveTool.schema,
    );

    guarded[liveTool.toolName] = guard.guardTool(
      liveTool.toolName,
      liveTool.aiTool,
      {
        riskLevel: liveTool.riskLevel,
        riskCategories: ["network"],
        mcpFingerprint,
        argGuards:
          liveTool.toolName === "readFile"
            ? [allowlist("workspace", ["docs", "public"])]
            : [],
        outputFilters: [secretsFilter(), piiOutputFilter()],
      },
    );
  }

  return guarded;
}
```

---

## Handling `mcp-drift` failures

Catch `ToolGuardError` with `code === "mcp-drift"` to block agent startup, quarantine the affected MCP server, and surface the exact `remediation` guidance to operators.

```ts
import { ToolGuardError } from "@dortort/ai-tool-guard";

try {
  const tools = await buildGuardedMcpTools("fingerprints.json", liveMcpTools);
  console.log("Verified MCP tools:", Object.keys(tools));
} catch (err) {
  if (err instanceof ToolGuardError && err.code === "mcp-drift") {
    console.error("Blocked drifted MCP server:", err.message);
    process.exit(1);
  }
  throw err;
}
```

---

## Runnable source

See [`examples/mcp-guarded-tools.ts`](https://github.com/dortort/ai-tool-guard/blob/main/examples/mcp-guarded-tools.ts) for a self-contained runnable example that pins schemas, executes guarded MCP calls, and catches an injected schema change.

## Related

- [MCP Drift Detection Guide](../guides/mcp-drift-detection.md) — full API details and environment-scoped pinning.
- [MCP Drift Detection Example](mcp-drift-detection.md) — deploy-time pinning and runtime drift reporting.
- [API Reference — MCP](../api/mcp.md) — `computeFingerprint`, `pinFingerprint`, `detectDrift`, and `FingerprintStore`.
