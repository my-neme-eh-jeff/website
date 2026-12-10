---
name: agent-ready
description: Use when adding or changing a page, a shell command, or anything interactive in this repo, or when working on how AI agents use the site (browser-use, computer use, WebMCP, ChatGPT or Claude browsing). Covers what agents already get for free, when a feature needs its own `*.agent.ts` tool file, the surface contract that lets a tool drive on-screen UI, and the checks that hold it.
---

# Agents on this site

Three kinds of agent read this site, each through a different door. Two need
nothing from a new feature except following the a11y-ui skill; the third is
where `*.agent.ts` files come in.

| Agent                                                                            | Reads                                  | A new feature gets it by                                                                                   |
| -------------------------------------------------------------------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Fetchers (ChatGPT and Claude browsing, `ChatGPT-User`, `Claude-User`)            | the prerendered HTML, no JS            | SSG, automatically. They get all of it, decoration included: `aria-hidden` does not hide text from them.   |
| Browser-use and computer-use agents                                              | the accessibility tree, or pixels      | a11y-ui's rules: named controls, visible labels. A canvas-only feature is invisible to them; give it text. |
| WebMCP agents (a browser's built-in agent calling `document.modelContext` tools) | tools in `src/agent/` and `*.agent.ts` | automatically for pages and shell commands; by adding a `*.agent.ts` file for anything else (below).       |

## What is automatic

`src/agent/register.ts` registers every tool in every `*.agent.ts` under
`src/`, found by `import.meta.glob`. These cover new work with no change:

- **A new page:** `list-pages`, `read-page` and `open-page` work from
  `/sitemap.xml` (`src/agent/pages.agent.ts`). It needs exactly one `<main>`;
  verify checks.
- **A new shell command:** `run-shell-command` lists `commandHelp()` in its
  description (`src/components/terminal/terminal.agent.ts`) and runs commands
  in the visible shell. Add the command to `registry()` and `completions()` in
  `commands.ts`, as for a person; measure-agents runs every completion.
- **A new fact in `profile.ts`:** `get-profile` returns it
  (`src/content/profile.agent.ts`); `ask-aman` answers from it.

## When a feature needs its own tool

When an agent can't do it through the above: an action with no shell command
and no page of its own. Prefer a shell command, since a person gets it too.
Then add `<feature>.agent.ts` beside the feature:

```ts
import { defineTools, str } from "~/agent/types";
export default defineTools([{
  name: "kebab-name",          // unique site-wide
  title: "Short title",
  description: "What it does and when to use it, 60-2000 chars.",
  inputSchema: { type: "object", properties: { x: { type: "string", description: "..." } } },
  annotations: { readOnlyHint: false },   // stated on every tool
  execute: async (input) => { ... },      // return text or data; throw to tell the agent why not
}]);
```

- **Input is untrusted.** Accept an allowlist (pages.agent.ts takes sitemap
  paths only), never a URL to fetch or a selector to click.
- **Keep the count small.** Every tool's schema costs the agent's context.
  Don't add one that a shell command already does.
- **Not under `src/routes/`.** Unchecked whether the router ignores the file.
- **State an untrusted output:** `untrustedContentHint: true` for text a model
  wrote (ask-aman).
- **Nothing at module scope may touch the page.** register.ts imports every
  tool file on load, and verify runs the built script with only a stub
  `document`; read the DOM inside `execute`.

### Driving UI Qwik owns: surfaces

A tool that changes what the person sees should do it through the component,
so the screen and the agent agree. `src/agent/surface.ts` has the contract:

- The component marks its root `data-agent-surface="<name>"` and listens with
  `useOnDocument(SURFACE_EVENT, $(...))`, returning unless
  `detail.surface === "<name>"`; it calls `ack()` at once and `reply()` when
  done. The shell's handler in `terminal.tsx` is the example.
- The tool calls `callSurface("<name>", action, input)`, which is `null` when
  the surface isn't on this page: say which page has it (`open-page`).
- One event for every surface, so verify's `WAKES` has one `d:agent` entry.

## Checks

- `pnpm run build && pnpm run verify` runs the built tools script in a
  sandbox and checks: tools ship and no `Permissions-Policy` sets `tools=()`;
  every `*.agent.ts` tool is in the built script, named kebab-case, described,
  with every input typed and described and `readOnlyHint` stated; every
  surface a tool calls is marked on a built page that listens; every sitemap
  page has one `<main>`. Mutation-tested 2026-12-10: each fails on its fault.
- `node scripts/measure-agents.mjs` (after a build; `--verbose` prints what
  each tool returned, `--slow` adds a 30 s stalled chat) drives Chrome with
  WebMCP on, over the DevTools protocol's WebMCP domain. Without WebMCP: the
  tools script is never fetched. With it: every tool on every page, read-page
  on every sitemap page (real text, no desk art, and only text the browser
  draws at phone width), open-page to each, every
  completion through run-shell-command, ask-aman answered, rate limited, busy
  and offline (and stalled, with `--slow`), and after a client-side
  navigation. It also checks each page is served its CSP and that Qwik is
  still paused once the tools have registered. `/api` is stubbed. All passed
  2026-12-10, Chrome 159, `--slow` included.

## Why it loads the way it does

Visitors without WebMCP pay nothing: the layout's qidle `sync$` adds the
script only where `"modelContext" in document`, as the desk light is added
(`src/routes/layout.tsx`). The script is a `?worker&url` build of
`register.ts`, so it carries its own copy of what it imports and wakes no
Qwik. It was 38.9 KB, 15.7 KB gzipped, on 2026-12-10:
`grep -o 'data-agent-tools="[^"]*"' dist/index.html`

## Where WebMCP stands

Checked 2026-12-10; re-check before telling anyone it works somewhere.

- **Who calls page tools.** The spec repo lists ChatGPT Desktop as
  supporting it, Chrome 149 and Edge 150 in origin trials, Brave from 1.102.2
  (January 2027):
  `gh api repos/webmachinelearning/webmcp/contents/implementation-status.md -H 'Accept: application/vnd.github.raw'`
  Chrome's own docs name only extensions as callers, separate from Gemini in
  Chrome: <https://developer.chrome.com/docs/ai/webmcp>
- **Chrome stable has no `document.modelContext`** without the flag
  (`chrome://flags/#enable-webmcp-testing`, or `--enable-features=WebMCP`) or
  an origin-trial token for the domain. No token is set. One would go in
  `public/_headers` under `/*` as `Origin-Trial: <token>`; tokens are public.
  The trial's end milestone is not on Chrome's pages.
- **Chrome 159 with WebMCP on exposes `document.modelContext` and no
  `navigator.modelContext`**, and register.ts uses only the first.
- **The DevTools protocol's WebMCP domain** (what measure-agents drives):
  `gh api repos/ChromeDevTools/devtools-protocol/contents/json/browser_protocol.json -H 'Accept: application/vnd.github.raw' | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.stringify(JSON.parse(s).domains.find(d=>d.domain==="WebMCP").commands.map(c=>c.name))))'`

## Side effects an agent can cause

Deliberate, and worth knowing before adding more:

- `run-shell-command` and `ask-aman` write to the visitor's shell history
  (localStorage), as typing would.
- `theme <name>` saves a colour choice for the visitor.
- `ask-aman` goes to `/api/chat`: the Worker's rate limit applies, and the
  desk may log it as /privacy/ says. `ping desk` and `traceroute desk` call
  `/api/ping`.
