/**
 * The script the layout adds where `document.modelContext` exists (WebMCP).
 * A script of its own, not a Qwik bundle: other visitors never fetch it, and
 * loading it wakes nothing.
 *
 * Tools register once, for the whole visit: they outlive client-side
 * navigation, and each decides at call time whether it can run on the page it
 * finds (the WebMCP README's advice for a handful of tools).
 */
import type { AgentTool } from "./types";

const modules = import.meta.glob<{ default: AgentTool[] }>(
  "/src/**/*.agent.ts",
  { eager: true },
);

const tools = Object.values(modules).flatMap((m) => m.default);

type ModelContext = {
  registerTool: (tool: object) => unknown;
};

const text = (value: string | object) => ({
  content: [
    {
      type: "text",
      text: typeof value === "string" ? value : JSON.stringify(value, null, 1),
    },
  ],
});

async function register() {
  // The spec's name. Chrome 159 with WebMCP on has no other (2026-12-10).
  const mc = (document as { modelContext?: ModelContext }).modelContext;
  if (!mc) return;
  for (const tool of tools) {
    try {
      await mc.registerTool({
        ...tool,
        execute: async (input: Record<string, unknown> | undefined) => {
          try {
            return text(await tool.execute(input ?? {}));
          } catch (err) {
            return text(err instanceof Error ? err.message : String(err));
          }
        },
      });
    } catch (err) {
      // A browser whose API has moved on from this shape keeps the page working.
      console.warn(`WebMCP: ${tool.name} not registered`, err);
    }
  }
}

void register();
