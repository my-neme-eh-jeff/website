/**
 * The home page's shell, for agents. Both tools run in the shell when it is on
 * the page (its `shell` surface in terminal.tsx), so a person watching sees
 * the command or question and its answer, as if typed.
 */
import { callSurface } from "~/agent/surface";
import { defineTools, str } from "~/agent/types";
import { CHAT_LOG_DAYS, MAX_USER_CHARS } from "~/content/chat";
import { ORIGIN } from "~/content/seo";
import { sendChat } from "./chat";
import { commandHelp, completions } from "./commands";

const NOT_HERE =
  'The shell is on the home page. Call open-page with path "/", then call this again.';

/** Off the home page there is no shell to show it in, so ask directly. */
async function askDirectly(question: string) {
  let answer = "";
  const next: string[] = [];
  const outcome = await sendChat([{ role: "user", content: question }], {
    desk: () => {},
    fallback: () => {},
    token: (t) => (answer += t),
    answered: () => {},
    next: (q) => next.push(q),
  });
  if (!outcome.ok)
    throw new Error(
      {
        rate_limited: "Too many questions from this network. Wait a minute.",
        offline: "The model on Aman's desk is offline right now.",
        stalled: "The answer stopped partway.",
      }[outcome.code] ?? `The chat failed (${outcome.code}).`,
    );
  return { answer: answer.trim(), followUps: outcome.next };
}

const commands = commandHelp()
  .map((c) => `${c.usage}: ${c.summary}`)
  .join("\n");

export default defineTools([
  {
    name: "run-shell-command",
    title: "Run a command in the site's shell",
    description: `Runs one command in the terminal on Aman Nambisan's home page and returns what it printed, for example \`k get projects\` or \`theme kanagawa\` (which changes the site's colours for this visitor). Only on the home page. Anything that isn't a command is asked of the chat, so use ask-aman for questions.\n\nCommands:\n${commands}`,
    inputSchema: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "The command line, as typed at the prompt.",
          examples: completions(),
        },
      },
      required: ["command"],
    },
    annotations: { readOnlyHint: false },
    execute: async (input) => {
      const command = str(input["command"]);
      if (!command) throw new Error("Pass a command, such as `help`.");
      // Bare `theme` opens a picker that waits for a person.
      if (/^\/?theme$/i.test(command))
        throw new Error(
          "Bare `theme` opens a picker for a person. Pass a name, such as `theme kanagawa`; `help` lists them.",
        );
      const r = await callSurface("shell", "run", { text: command });
      if (!r) throw new Error(NOT_HERE);
      if (!r.ok) throw new Error(r.error);
      return r.text;
    },
  },
  {
    name: "ask-aman",
    title: "Ask the site's chat",
    description: `Asks the chat on Aman Nambisan's site a question in plain language and returns its answer and the follow-up questions it suggests. A language model answers from the same facts as get-profile, so prefer get-profile for facts and use this for open questions. Answers take 5 to 30 seconds. The site may keep a log of the exchange for up to ${CHAT_LOG_DAYS} days, as ${ORIGIN}/privacy/ describes.`,
    inputSchema: {
      type: "object",
      properties: {
        question: {
          type: "string",
          description: `The question, as the user would ask it. Under ${MAX_USER_CHARS} characters.`,
        },
      },
      required: ["question"],
    },
    // Written by a language model, so the agent should treat it as data.
    annotations: { readOnlyHint: false, untrustedContentHint: true },
    execute: async (input) => {
      const question = str(input["question"]);
      if (!question) throw new Error("Pass a question.");
      if (question.length > MAX_USER_CHARS)
        throw new Error(
          `That question is ${question.length} characters; keep it under ${MAX_USER_CHARS}.`,
        );
      const r = await callSurface("shell", "ask", { text: question });
      if (!r) return askDirectly(question);
      if (!r.ok)
        throw new Error(
          `${r.error} get-profile has the facts the chat answers from, without waiting.`,
        );
      return JSON.parse(r.text) as object;
    },
  },
]);
