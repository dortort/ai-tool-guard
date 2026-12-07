# Examples

Self-contained TypeScript integration examples for `@dortort/ai-tool-guard`.

| File | Integration Pattern | Documentation Guide |
|------|---------------------|---------------------|
| [`vercel-ai-sdk.ts`](./vercel-ai-sdk.ts) | Vercel AI SDK `generateText` / `streamText` with policy rules, approval tokens, `patchedArgs`, rate limits, output redaction, and OpenTelemetry spans | [Vercel AI SDK Integration](https://ai-tool-guard.readthedocs.io/en/latest/examples/vercel-ai-sdk-integration/) |
| [`mcp-guarded-tools.ts`](./mcp-guarded-tools.ts) | MCP tool schema fingerprinting, drift detection (`@dortort/ai-tool-guard/mcp`), `ToolGuardError("mcp-drift")`, and guarded MCP tool wrapping | [Guarding MCP-Backed Tools](https://ai-tool-guard.readthedocs.io/en/latest/examples/mcp-tool-guarding/) |
| [`external-policy-backends.ts`](./external-policy-backends.ts) | External `PolicyBackend` adapters for OPA/Rego, AWS Cedar, and custom ABAC with fail-closed wrapping and local escalation rules | [External Policy Backends](https://ai-tool-guard.readthedocs.io/en/latest/examples/external-policy-backends/) |
| [`agent-loop-guardrails.ts`](./agent-loop-guardrails.ts) | Multi-step agent loop guardrails with `resolveConversationContext`, session risk escalation, global dry-run, and `simulate()` trace validation | [Agent Loop Guardrails](https://ai-tool-guard.readthedocs.io/en/latest/examples/agent-loop-guardrails/) |

## Running locally

Install dependencies in a project with `@dortort/ai-tool-guard`, `ai`, and `zod`:

```bash
npm install @dortort/ai-tool-guard ai zod
```

Run any example with `tsx`:

```bash
npx tsx examples/mcp-guarded-tools.ts
npx tsx examples/external-policy-backends.ts
npx tsx examples/agent-loop-guardrails.ts
```

For `examples/vercel-ai-sdk.ts`, install `@ai-sdk/openai` and set `OPENAI_API_KEY` if you want to invoke live `generateText` / `streamText` calls.
