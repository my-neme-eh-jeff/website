/**
 * A WebMCP tool, the shape `document.modelContext.registerTool()` takes
 * (https://webmachinelearning.github.io/webmcp/), minus the result wrapping
 * that register.ts adds.
 *
 * Any `*.agent.ts` file under src/ that default-exports `defineTools([...])`
 * is found by register.ts's glob: a new feature adds one file beside itself
 * and nothing else. `pnpm run verify` checks every tool against these rules,
 * read from the built script.
 */
export type Property = {
  type: "string" | "number" | "boolean";
  description: string;
  enum?: readonly string[];
  /** JSON Schema `examples`: every value the tool knows works. */
  examples?: readonly string[];
};

export type AgentTool = {
  /** kebab-case, unique across the site. */
  name: string;
  title: string;
  /** What it does and when to use it, for a model choosing between tools. */
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, Property>;
    required?: string[];
  };
  /** Stated on every tool, so each one is a decision, not a default. */
  annotations: { readOnlyHint: boolean; untrustedContentHint?: boolean };
  /** Text or data for the agent. Throwing returns the message to the agent. */
  execute: (input: Record<string, unknown>) => Promise<string | object>;
};

export const defineTools = (tools: AgentTool[]) => tools;

/** A string input, trimmed; anything else is "". */
export const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
