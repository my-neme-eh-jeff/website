/**
 * Tools over every page in the sitemap, so a page added later is listed,
 * readable and openable with no change here. Only sitemap paths are accepted:
 * an agent's input is untrusted, and these fetch and navigate.
 */
import { ORIGIN } from "~/content/seo";
import { defineTools, str } from "./types";

let mapped: Promise<string[]> | undefined;

/** Paths from /sitemap.xml, the SSG's list of every page. */
function sitemap(): Promise<string[]> {
  mapped ??= fetch("/sitemap.xml")
    .then((r) => {
      if (!r.ok) throw new Error(`/sitemap.xml returned ${r.status}`);
      return r.text();
    })
    .then((xml) =>
      [
        ...new DOMParser()
          .parseFromString(xml, "application/xml")
          .querySelectorAll("loc"),
      ].map((loc) => new URL(loc.textContent ?? "/").pathname),
    );
  mapped.catch(() => (mapped = undefined));
  return mapped;
}

/** A sitemap path for `raw` (a path or a URL on this site), or an error. */
async function resolve(raw: string): Promise<string> {
  let path: string;
  try {
    const url = new URL(raw || location.pathname, location.origin);
    if (url.origin !== location.origin && url.origin !== ORIGIN)
      throw new Error();
    path = url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`;
  } catch {
    throw new Error(`"${raw}" is not a page on this site.`);
  }
  const paths = await sitemap();
  if (!paths.includes(path))
    throw new Error(
      `${path} is not a page on this site. Pages: ${paths.join(", ")}`,
    );
  return path;
}

const pages = new Map<string, Promise<Document>>();

function load(path: string): Promise<Document> {
  let doc = pages.get(path);
  if (!doc) {
    doc = fetch(path, { headers: { accept: "text/html" } }).then(async (r) => {
      if (!r.ok) throw new Error(`${path} returned ${r.status}`);
      return new DOMParser().parseFromString(await r.text(), "text/html");
    });
    doc.catch(() => pages.delete(path));
    pages.set(path, doc);
  }
  return doc;
}

const BLOCK: Record<string, string> = {
  H1: "# ",
  H2: "## ",
  H3: "### ",
  H4: "#### ",
  H5: "##### ",
  H6: "###### ",
  P: "",
  LI: "- ",
  BLOCKQUOTE: "> ",
  FIGCAPTION: "",
  DT: "",
  DD: "  ",
  TH: "",
  TD: "",
  CAPTION: "",
  PRE: "",
};

/**
 * The page's <main> as plain markdown-ish text, from structure alone: a
 * fetched page has no CSS, so what CSS hides would leak. Decoration is
 * `aria-hidden` here (a11y-ui). An element with Tailwind's bare `hidden` class
 * is display:none until a breakpoint shows it, and is dropped: the post's side
 * rail is `hidden xl:block`, a copy of the contents already in the post. A
 * closed <dialog> or <details> isn't rendered either (the post's sample
 * sessions open from a button). measure-agents checks every line returned is
 * text the browser draws. Text only counts inside a block
 * element, so a control's label shows only where it sits in a sentence.
 */
export function pageText(doc: Document, path: string): string {
  const base = new URL(path, ORIGIN);
  const main = (doc.querySelector("main") ?? doc.body).cloneNode(
    true,
  ) as Element;
  main
    .querySelectorAll(
      '[aria-hidden="true"], [hidden], [class~="hidden"], dialog:not([open]), details:not([open]) > :not(summary), script, style, noscript, template, svg, canvas, input, textarea, select',
    )
    // A space, so " · " between a date and a reading time still parts them.
    .forEach((n) => n.replaceWith(" "));
  const out: string[] = [];
  const inline = (el: Element): string => {
    let s = "";
    let last: Node | null = null;
    for (const n of el.childNodes) {
      // Two elements with no text between them, like a date and a reading
      // time, are separate words.
      if (n instanceof Element && last instanceof Element) s += " ";
      last = n;
      if (n.nodeType === 3) s += n.textContent;
      else if (n instanceof Element && !(n.tagName in BLOCK)) {
        const t = inline(n);
        const href = n.tagName === "A" ? n.getAttribute("href") : null;
        s +=
          href && t.trim()
            ? `[${t.trim()}](${new URL(href, base).href})`
            : n.tagName === "CODE"
              ? `\`${t}\``
              : t;
      }
    }
    return s;
  };
  const walk = (el: Element) => {
    for (const child of el.children) {
      if (child.tagName === "PRE") {
        const code = (child.textContent ?? "").replace(/\n+$/, "");
        if (code.trim()) out.push("```\n" + code + "\n```");
        continue;
      }
      if (child.tagName in BLOCK) {
        const t = inline(child).replace(/\s+/g, " ").trim();
        if (t) out.push(BLOCK[child.tagName] + t);
      }
      walk(child);
    }
  };
  walk(main);
  return out.join("\n\n");
}

const meta = (doc: Document) => ({
  title: doc.title,
  description:
    doc.querySelector('meta[name="description"]')?.getAttribute("content") ??
    "",
});

export default defineTools([
  {
    name: "list-pages",
    title: "List this site's pages",
    description:
      "Lists every page on Aman Nambisan's site with its URL path, title and description, including every blog post. Use it to find which page answers a question, then read-page or open-page.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    execute: async () =>
      Promise.all(
        (await sitemap()).map(async (path) => ({
          path,
          ...meta(await load(path)),
        })),
      ),
  },
  {
    name: "read-page",
    title: "Read a page",
    description:
      "Returns the text of one page on this site as markdown, without opening it: headings, paragraphs, lists, code and links. Omit path for the page that is open now.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            'A path from list-pages, such as "/about/", or a full URL on this site.',
        },
      },
    },
    annotations: { readOnlyHint: true },
    execute: async (input) => {
      const path = await resolve(str(input["path"]));
      const doc = await load(path);
      return `${doc.title}\n${path}\n\n${pageText(doc, path)}`;
    },
  },
  {
    name: "open-page",
    title: "Open a page",
    description:
      "Navigates the browser tab to a page on this site, so the person can see it. Use read-page instead when only the text is needed.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: 'A path from list-pages, such as "/blog/".',
        },
      },
      required: ["path"],
    },
    annotations: { readOnlyHint: false },
    execute: async (input) => {
      const path = await resolve(str(input["path"]));
      if (location.pathname === path) return `Already on ${path}.`;
      // A site link navigates in place, keeping this script and its tools.
      const link = document.querySelector<HTMLElement>(`a[href="${path}"]`);
      if (!link) {
        setTimeout(() => location.assign(path), 0);
        return `Loading ${path}.`;
      }
      link.click();
      for (let i = 0; i < 50 && location.pathname !== path; i++)
        await new Promise((r) => setTimeout(r, 100));
      return location.pathname === path
        ? `Opened ${path}: ${document.title}`
        : `Asked for ${path}; the tab is still on ${location.pathname}.`;
    },
  },
]);
