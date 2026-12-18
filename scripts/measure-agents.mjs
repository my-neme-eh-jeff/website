/**
 * What a browser agent gets from the built site. Run (after `pnpm run build`):
 *
 *   node scripts/measure-agents.mjs           every check below
 *   node scripts/measure-agents.mjs --slow    also a chat that stalls (30 s)
 *   node scripts/measure-agents.mjs --verbose print what each tool returned
 *
 * Exits 1 if anything fails. Not in `pnpm run verify`, which has no browser;
 * verify checks the tools' shape, this checks they work. Everything is
 * enumerated from the site, so a new page, command or tool is covered without
 * editing this file:
 *
 * - Without WebMCP, the tools script is never fetched.
 * - With it (Chrome's WebMCP feature, driven over the DevTools protocol's
 *   WebMCP domain, as an agent's browser would), every tool registers on
 *   every page; read-page returns real text for every sitemap page, without
 *   the desk's art; open-page reaches each one in place.
 * - Every command the shell completes runs through run-shell-command.
 * - ask-aman answers, and says so when rate limited, busy or stalled, also
 *   after arriving at the home page by a client-side navigation.
 *
 * /api is stubbed here; nothing reaches production.
 */
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import { join, dirname, extname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/*
 * The shell's own completion list, from source: node strips the types, and
 * this resolves the `~/` alias and the extensionless imports Vite allows.
 */
registerHooks({
  resolve(spec, ctx, next) {
    const base = spec.startsWith("~/")
      ? join(ROOT, "src", spec.slice(2))
      : spec.startsWith(".") && ctx.parentURL?.includes("/src/")
        ? fileURLToPath(new URL(spec, ctx.parentURL))
        : null;
    const file =
      base &&
      [base, `${base}.ts`, join(base, "index.ts")].find(
        (f) => existsSync(f) && statSync(f).isFile(),
      );
    return next(file ? pathToFileURL(file).href : spec, ctx);
  },
});
const { MAX_TURNS } = await import("../src/content/chat.ts");
const { completions } = await import("../src/components/terminal/commands.ts");
const DIST = join(ROOT, "dist");
const SLOW = process.argv.includes("--slow");
const VERBOSE = process.argv.includes("--verbose");
const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

/* puppeteer-core arrives with lighthouse, as in measure-a11y.mjs. */
function fromStore(prefix, entry) {
  const store = join(ROOT, "node_modules", ".pnpm");
  const hit = readdirSync(store).find((d) => d.startsWith(prefix));
  if (!hit) throw new Error(`${prefix}* not found under node_modules/.pnpm`);
  return join(store, hit, "node_modules", entry);
}
const puppeteer = (
  await import(
    fromStore(
      "puppeteer-core@",
      "puppeteer-core/lib/puppeteer/puppeteer-core.js",
    )
  )
).default;

const failures = [];
const fail = (msg) => {
  failures.push(msg);
  console.log(`  FAIL  ${msg}`);
};
const ok = (msg) => console.log(`  ok    ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* dist/, with each page's CSP from dist/_headers, and a stubbed /api. */
const TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".mp4": "video/mp4",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".xml": "application/xml",
  ".txt": "text/plain",
};
const csp = new Map();
let rule = "";
for (const l of readFileSync(join(DIST, "_headers"), "utf8").split("\n")) {
  if (l.startsWith("/")) rule = l.trim();
  const m = l.match(/^\s+Content-Security-Policy:\s*(.*)$/);
  if (m) csp.set(rule, m[1]);
}
const api = { mode: "ok", hits: 0, cancelled: false };
const line = (o) => JSON.stringify(o) + "\n";
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname.startsWith("/api/")) {
    api.hits++;
    for await (const _ of req);
    if (url.pathname !== "/api/chat" || api.mode === "404")
      return res.writeHead(404).end();
    if (api.mode === "429")
      return res
        .writeHead(429, { "content-type": "application/json" })
        .end(JSON.stringify({ error: "rate_limited" }));
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    if (api.mode === "hold") {
      res.once("close", () => {
        api.cancelled = !res.writableEnded;
      });
      res.setTimeout(10000, () => res.end());
      res.write(line({ type: "desk", cold: true }));
      return;
    }
    res.write(line({ type: "desk", cold: false }));
    let words = "He builds agents and the platforms they run on.".split(
      /(?<= )/,
    );
    if (api.mode === "stall") words = ["He ", "builds"];
    if (api.mode === "sequence") words = [`Example answer ${api.hits}`];
    for (const w of words) {
      res.write(line({ type: "token", text: w }));
      await sleep(150);
    }
    if (api.mode === "stall") return; // the shell's 30 s stall timer must end it
    res.write(line({ type: "answered" }));
    res.write(line({ type: "next", text: "What is he working on now?" }));
    return res.end(
      line({
        type: "done",
        model: "stub",
        stats: { tokPerSec: 1, promptMs: 0, evalMs: 0, tokens: 1 },
      }),
    );
  }
  let f = join(DIST, decodeURIComponent(url.pathname));
  if (!f.startsWith(DIST)) return res.writeHead(400).end();
  if (existsSync(f) && statSync(f).isDirectory()) f = join(f, "index.html");
  if (!existsSync(f))
    return res
      .writeHead(404, { "content-type": "text/html" })
      .end(readFileSync(join(DIST, "404.html")));
  const headers = {
    "content-type": TYPES[extname(f)] ?? "application/octet-stream",
  };
  const policy = f.endsWith(".html") && csp.get(url.pathname);
  if (policy) headers["content-security-policy"] = policy;
  res.writeHead(200, headers).end(readFileSync(f));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${server.address().port}`;

const PAGES = [
  ...readFileSync(join(DIST, "sitemap.xml"), "utf8").matchAll(
    /<loc>([^<]+)<\/loc>/g,
  ),
].map((m) => new URL(m[1]).pathname);

const unprotected = PAGES.filter((path) => !csp.get(path));
if (unprotected.length) {
  console.log(`  FAIL  no CSP in dist/_headers for ${unprotected.join(", ")}`);
  process.exit(1);
}

async function launch(webmcp) {
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: [
      "--mute-audio",
      "--use-angle=metal",
      ...(webmcp ? ["--enable-features=WebMCP"] : []),
    ],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    if (/Content Security Policy|Refused to/i.test(m.text()))
      errors.push(m.text());
  });
  return { browser, page, errors };
}

/* 1. No WebMCP: the tools script is never fetched. */
console.log("\nwithout WebMCP");
{
  const { browser, page, errors } = await launch(false);
  const fetched = [];
  page.on("request", (r) => fetched.push(new URL(r.url()).pathname));
  for (const path of PAGES)
    await page.goto(BASE + path, { waitUntil: "networkidle2" });
  const src = readFileSync(join(DIST, "index.html"), "utf8").match(
    /data-agent-tools="([^"]+)"/,
  )?.[1];
  if (!src) fail("no data-agent-tools on the layout root");
  else if (fetched.includes(src))
    fail(`${src} fetched by a browser without WebMCP`);
  else ok(`${src} never fetched on ${PAGES.length} pages`);
  if (errors.length) fail(`page errors: ${errors.join(" | ")}`);
  await browser.close();
}

/* 2. With WebMCP, over CDP. */
console.log("\nwith WebMCP");
const { browser, page, errors } = await launch(true);
const cdp = await page.createCDPSession();
const tools = new Map();
const responded = new Map();
cdp.on("WebMCP.toolsAdded", ({ tools: t }) =>
  t.forEach((x) => tools.set(x.name, x)),
);
cdp.on("WebMCP.toolsRemoved", ({ tools: t }) =>
  t.forEach((x) => tools.delete(x.name)),
);
cdp.on("WebMCP.toolResponded", (e) => responded.set(e.invocationId, e));
await cdp.send("WebMCP.enable");

async function load(path) {
  tools.clear();
  await page.goto(BASE + path, { waitUntil: "networkidle2" });
  for (let i = 0; i < 50 && tools.size === 0; i++) await sleep(100);
  await sleep(300);
}
/** The tool's text, or throws with why it failed. */
async function invoke(name, input = {}) {
  const t = tools.get(name);
  if (!t) throw new Error(`no ${name} tool on ${new URL(page.url()).pathname}`);
  const { invocationId } = await cdp.send("WebMCP.invokeTool", {
    frameId: t.frameId,
    toolId: t.toolId,
    input,
  });
  for (let i = 0; i < 1500 && !responded.has(invocationId); i++)
    await sleep(100);
  const r = responded.get(invocationId);
  if (!r) throw new Error(`${name} never responded`);
  if (r.status !== "Completed")
    throw new Error(`${name}: ${r.status} ${r.errorText ?? ""}`);
  const out = typeof r.output === "string" ? JSON.parse(r.output) : r.output;
  const text = out?.content?.map((c) => c.text).join("\n") ?? "";
  if (VERBOSE)
    console.log(
      `        ${name} ${JSON.stringify(input)} ->\n          ${text.slice(0, 600).replaceAll("\n", "\n          ")}`,
    );
  return text;
}
const check = async (name, fn) => {
  try {
    const note = await fn();
    ok(note ? `${name} — ${note}` : name);
  } catch (err) {
    fail(`${name}\n        ${err.message}`);
  }
};

const read = new Map();
await load("/");
const expected = [...tools.keys()].sort();
await check("tools register", () => {
  if (!expected.length) throw new Error("none");
  return expected.join(", ");
});
await check("Qwik is still paused once they have", async () => {
  const state = await page.evaluate(() =>
    document.documentElement.getAttribute("q:container"),
  );
  if (state !== "paused") throw new Error(`q:container is ${state}`);
});

for (const path of PAGES) {
  await load(path);
  await check(`${path}: same tools, read-page`, async () => {
    const here = [...tools.keys()].sort().join();
    if (here !== expected.join()) throw new Error(`tools here: ${here}`);
    const text = await invoke("read-page", { path });
    const body = text.split("\n").slice(3).join("\n");
    if (body.length < 30)
      throw new Error(`only ${body.length} chars: ${JSON.stringify(body)}`);
    // The desk's art and the shell's face are aria-hidden decoration.
    const art = body.match(/o_o|\|\.{6,}|:{8,}|-{12,}/);
    if (art) throw new Error(`decoration leaked: "${art[0]}"`);
    read.set(path, body);
    return `${body.length} chars`;
  });
}

/*
 * Nothing read-page returns may be text the browser doesn't draw, with
 * JavaScript or without (the privacy page's switch says it needs JS until JS
 * replaces that line). Compared as runs of words, at phone width (read-page
 * drops what Tailwind hides until a breakpoint), so separators and markdown
 * don't count.
 */
const words = (s) =>
  s
    .replaceAll("`", "")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu)
    ?.join(" ") ?? "";
const drawnText = async (path, js) => {
  await page.setJavaScriptEnabled(js);
  await page.goto(BASE + path, { waitUntil: "networkidle2" });
  const text = await page.evaluate(
    () => (document.querySelector("main") ?? document.body).innerText,
  );
  await page.setJavaScriptEnabled(true);
  return words(text);
};
await page.setViewport({ width: 390, height: 844 });
for (const path of PAGES) {
  await check(`${path}: read-page returns only drawn text`, async () => {
    const drawn = [await drawnText(path, true), await drawnText(path, false)];
    const unseen = (read.get(path) ?? "")
      .replace(/\]\([^)]*\)/g, "]")
      .split("\n")
      .map(words)
      .filter(
        (line) =>
          line.split(" ").length >= 3 && !drawn.some((d) => d.includes(line)),
      );
    if (unseen.length)
      throw new Error(
        `${unseen.length} not drawn, e.g. "${unseen[0].slice(0, 100)}"`,
      );
  });
}
await page.setViewport({ width: 1280, height: 900 });

await load(PAGES[0]);
await check("list-pages lists the sitemap", async () => {
  const listed = JSON.parse(await invoke("list-pages")).map((p) => p.path);
  const missing = PAGES.filter((p) => !listed.includes(p));
  if (missing.length) throw new Error(`missing ${missing}`);
  return `${listed.length} pages`;
});
await check("read-page refuses paths outside the sitemap", async () => {
  for (const path of ["/api/chat", "https://example.com/", "/nope/"]) {
    const text = await invoke("read-page", { path });
    if (!/not a page on this site/.test(text))
      throw new Error(`${path}: ${text.slice(0, 80)}`);
  }
});
for (const path of PAGES) {
  await check(`open-page ${path}`, async () => {
    const text = await invoke("open-page", { path });
    await sleep(300);
    const at = new URL(page.url()).pathname;
    if (at !== path) throw new Error(`on ${at}: ${text}`);
  });
}

/* Every command the shell completes, through run-shell-command. */
await load("/");
const commands = completions();
await check("the shell's completions load from source", () => {
  if (!commands.length) throw new Error("completions() returned none");
  return `${commands.length}`;
});
for (const command of commands) {
  if (/^\/?theme$/.test(command)) continue; // refused on purpose: opens a picker
  await check(`run-shell-command "${command}"`, async () => {
    const text = await invoke("run-shell-command", { command });
    if (!text.trim()) throw new Error("empty");
    if (/did not respond|took too long|busy/.test(text)) throw new Error(text);
  });
}
await check("bare theme is refused, not left open", async () => {
  const text = await invoke("run-shell-command", { command: "theme" });
  if (!/picker/.test(text)) throw new Error(text);
  const open = await page.$("#theme-pick:not([hidden]) #theme-list");
  if (open) throw new Error("the picker opened");
});

/* ask-aman. */
await load("/");
await check("ask-aman answers in the shell", async () => {
  api.mode = "ok";
  const r = JSON.parse(
    await invoke("ask-aman", { question: "What has he built?" }),
  );
  if (!r.answer?.includes("agents")) throw new Error(JSON.stringify(r));
  const shown = await page.evaluate(
    () => document.querySelector(".term-log")?.innerText ?? "",
  );
  if (!shown.includes("What has he built?"))
    throw new Error("the question isn't on screen");
});
await check(
  "ask-aman returns the new answer after its history fills",
  async () => {
    api.mode = "sequence";
    const count = Math.ceil(MAX_TURNS / 2) + 2;
    for (let i = 0; i < count; i++) {
      const expected = `Example answer ${api.hits + 1}`;
      const r = JSON.parse(
        await invoke("ask-aman", { question: `Example question ${i + 1}?` }),
      );
      if (r.answer !== expected)
        throw new Error(`Expected "${expected}", got "${r.answer}"`);
    }
  },
);

await check(
  "Tab completes a command and leaves a free-form question",
  async () => {
    const input = "#term-input";
    await page.focus(input);
    await page.type(input, "whoa");
    await page.keyboard.press("Tab");
    await page.waitForFunction(
      () => document.querySelector("#term-input").value === "whoami",
    );
    await page.$eval(input, (el) => {
      el.value = "A free-form question";
    });
    await page.keyboard.press("Tab");
    if (await page.$eval(input, (el) => el === document.activeElement))
      throw new Error("Tab stayed in the textarea");
  },
);

await check("ask-aman when rate limited", async () => {
  api.mode = "429";
  const text = await invoke("ask-aman", { question: "Who is he?" });
  if (!/Too many questions/.test(text)) throw new Error(text);
});
await check("two simultaneous asks share one shell request", async () => {
  api.mode = "ok";
  const before = api.hits;
  const replies = await Promise.all([
    invoke("ask-aman", { question: "What does he do?" }),
    invoke("ask-aman", { question: "And?" }),
  ]);
  if (
    api.hits !== before + 1 ||
    !replies.some((r) => /busy/.test(r)) ||
    !replies.some((r) => r.includes("He builds agents"))
  )
    throw new Error(JSON.stringify(replies));
});
await check("ask-aman when the desk is off", async () => {
  api.mode = "404";
  const text = await invoke("ask-aman", { question: "Is he hiring?" });
  if (!/offline/.test(text)) throw new Error(text);
});
if (SLOW)
  await check("ask-aman when an answer stalls", async () => {
    api.mode = "stall";
    const text = await invoke("ask-aman", { question: "Stall?" });
    if (!/stopped partway/.test(text)) throw new Error(text);
  });
await check("leaving Home cancels a pending shell answer", async () => {
  await load("/");
  api.mode = "hold";
  api.cancelled = false;
  await page.type("#term-input", "Example pending question?");
  await page.keyboard.press("Enter");
  await page.waitForSelector("[data-shell][data-cold]");
  await page.click('header nav a[href="/about/"]');
  await page.waitForFunction(
    () =>
      location.pathname === "/about/" &&
      !document.querySelector("[data-shell]"),
  );
  for (let i = 0; i < 30 && !api.cancelled; i++) await sleep(100);
  if (!api.cancelled) throw new Error("the chat connection stayed open");
});
await check("ask-aman off the home page", async () => {
  api.mode = "ok";
  await load("/about/");
  const r = JSON.parse(
    await invoke("ask-aman", { question: "Where does he work?" }),
  );
  if (!r.answer) throw new Error(JSON.stringify(r));
});
await check("shell tools after a client-side navigation to /", async () => {
  await load("/about/");
  await page.click('nav a[href="/"]');
  for (let i = 0; i < 50 && !(await page.$("[data-agent-surface~=shell]")); i++)
    await sleep(100);
  const text = await invoke("run-shell-command", { command: "whoami" });
  if (/home page/.test(text)) throw new Error(text);
  const r = JSON.parse(
    await invoke("ask-aman", { question: "What has he built?" }),
  );
  if (!r.answer) throw new Error(JSON.stringify(r));
});
await check(
  "run-shell-command off the home page says where the shell is",
  async () => {
    await load("/blog/");
    const text = await invoke("run-shell-command", { command: "help" });
    if (!/open-page/.test(text)) throw new Error(text);
  },
);

if (errors.length) fail(`page errors: ${[...new Set(errors)].join(" | ")}`);
await browser.close();
server.close();
console.log(
  failures.length
    ? `\n${failures.length} failed.`
    : `\nall passed (${api.hits} stubbed /api calls).`,
);
process.exit(failures.length ? 1 : 0);
