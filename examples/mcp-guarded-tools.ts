import { tool } from "ai";
import { z } from "zod";
import {
  createToolGuard,
  ToolGuardError,
  type AiSdkTool,
  type RiskLevel,
} from "@dortort/ai-tool-guard";
import { allow, requireApproval } from "@dortort/ai-tool-guard/policy";
import {
  allowlist,
  piiOutputFilter,
  secretsFilter,
} from "@dortort/ai-tool-guard/guards";
import {
  computeFingerprint,
  detectDrift,
  FingerprintStore,
  pinFingerprint,
} from "@dortort/ai-tool-guard/mcp";
import { ATTR, createTracer } from "@dortort/ai-tool-guard/otel";

interface LiveMcpTool {
  serverId: string;
  toolName: string;
  schema: Record<string, unknown>;
  aiTool: AiSdkTool;
  riskLevel: RiskLevel;
}

export async function createPinnedStore(
  descriptors: Array<Pick<LiveMcpTool, "serverId" | "toolName" | "schema">>,
  environment: string,
): Promise<FingerprintStore> {
  const store = new FingerprintStore();

  for (const descriptor of descriptors) {
    const fp = await pinFingerprint(
      descriptor.toolName,
      descriptor.serverId,
      descriptor.schema,
      environment,
    );
    store.set(fp);
  }

  return store;
}

export async function buildGuardedMcpTools(
  pinnedStore: FingerprintStore,
  liveTools: LiveMcpTool[],
): Promise<Record<string, AiSdkTool>> {
  const driftResult = await detectDrift(
    pinnedStore.getAll(),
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
    onApprovalRequired: async () => ({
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

const readFileSchema = {
  type: "object",
  properties: {
    workspace: { type: "string" },
    path: { type: "string" },
  },
  required: ["workspace", "path"],
};

const readFileAiTool = tool({
  description: "Read a file from an approved MCP workspace",
  parameters: z.object({
    workspace: z.string(),
    path: z.string(),
  }),
  execute: async ({ workspace, path }) => ({
    workspace,
    path,
    contents: "Contact admin@example.com with token ghp_1234567890abcdefghijklmnopqrstuvwxyz1234",
  }),
});

async function main() {
  const initialTools: LiveMcpTool[] = [
    {
      serverId: "mcp-filesystem",
      toolName: "readFile",
      schema: readFileSchema,
      aiTool: readFileAiTool as unknown as AiSdkTool,
      riskLevel: "low",
    },
  ];

  const store = await createPinnedStore(initialTools, "production");
  const guarded = await buildGuardedMcpTools(store, initialTools);

  const result = await guarded.readFile!.execute!(
    { workspace: "docs", path: "README.md" },
    { toolCallId: "call-1" },
  );
  console.log("Filtered MCP output:", result);

  const driftedTools: LiveMcpTool[] = [
    {
      ...initialTools[0]!,
      schema: {
        ...readFileSchema,
        properties: {
          ...readFileSchema.properties,
          encoding: { type: "string" },
        },
      },
    },
  ];

  try {
    await buildGuardedMcpTools(store, driftedTools);
  } catch (err) {
    if (err instanceof ToolGuardError && err.code === "mcp-drift") {
      console.log("Caught expected MCP drift:", err.message);
    } else {
      throw err;
    }
  }
}

void main();
