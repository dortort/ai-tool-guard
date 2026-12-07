import { tool } from "ai";
import { z } from "zod";
import {
  createToolGuard,
  ToolGuardError,
  type AiSdkTool,
  type ConversationContext,
  type DecisionRecord,
  type GuardOptions,
  type ToolGuardConfig,
} from "@dortort/ai-tool-guard";
import {
  allow,
  deny,
  requireApproval,
  simulate,
  type RecordedToolCall,
} from "@dortort/ai-tool-guard/policy";
import { denylist, regexGuard, secretsFilter } from "@dortort/ai-tool-guard/guards";

interface AgentSessionState {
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

  return { guard, decisionLog, shellArgGuards };
}

export async function simulateAgentTrace() {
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

  return simulate(recordedTrace, candidatePolicy, toolConfigs);
}

async function main() {
  const session: AgentSessionState = {
    sessionId: "sess-101",
    riskScore: 0.1,
    priorFailures: 0,
    recentApprovals: [],
    stepCount: 0,
  };

  const { guard, shellArgGuards } = createAgentLoopGuard(session);

  const readFileTool = tool({
    description: "Read a file from the workspace",
    parameters: z.object({ path: z.string() }),
    execute: async ({ path }) => `contents of ${path}`,
  });

  const runShellTool = tool({
    description: "Execute a shell command in the workspace",
    parameters: z.object({ command: z.string(), cwd: z.string() }),
    execute: async ({ command, cwd }) => `ran "${command}" in ${cwd}`,
  });

  const tools = guard.guardTools({
    readFile: {
      tool: readFileTool as unknown as AiSdkTool,
      riskLevel: "low",
      riskCategories: ["filesystem", "data-read"],
      outputFilters: [secretsFilter()],
    },
    runShell: {
      tool: runShellTool as unknown as AiSdkTool,
      riskLevel: "high",
      riskCategories: ["filesystem"],
      argGuards: shellArgGuards,
      outputFilters: [secretsFilter()],
    },
  });

  console.log(await tools.readFile.execute!({ path: "src/index.ts" }, { toolCallId: "step-1" }));
  console.log(await tools.runShell.execute!({ command: "npm test", cwd: "/workspace" }, { toolCallId: "step-2" }));

  session.riskScore = 0.9;
  try {
    await tools.readFile.execute!({ path: "src/index.ts" }, { toolCallId: "step-3" });
  } catch (err) {
    if (err instanceof ToolGuardError && err.code === "policy-denied") {
      console.log("Circuit breaker triggered:", err.message);
    } else {
      throw err;
    }
  }

  const simulation = await simulateAgentTrace();
  console.log("Trace simulation summary:", simulation.summary);
}

void main();
