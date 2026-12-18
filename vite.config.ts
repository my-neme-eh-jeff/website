import tailwindcss from "@tailwindcss/vite";
import { qwikVite } from "@qwik.dev/core/optimizer";
import { qwikRouter } from "@qwik.dev/router/vite";
import { defineConfig, type UserConfig } from "vite";
import pkg from "./package.json" with { type: "json" };
import { GRIDS, rasterize, segments } from "./src/components/desk/desk.ts";

const deskArt = Object.entries(GRIDS).map(([size, { cols, rows }]) => ({
  size,
  parts: segments(rasterize(cols, rows)),
}));

// Keep startup small while fonts load. Once a Link is prefetched, its click
// handler should have goto and the route map without another round trip.
const clientGroups = [
  {
    name: "startup",
    test: /@qwik\.dev\/router\/.*\.mjs$|index\.qwik\.mjs_\w+_event_/,
    priority: 3,
  },
  {
    name: "navigation",
    test: /@qwik\.dev\/(router\/|core\/dist\/serializer)|@qwik-router-config/,
    priority: 2,
  },
  {
    name: "article",
    test: /\/src\/(components\/blog\/(?!date\.)|routes\/blog\/\(post\)\/)/,
    priority: 2,
  },
  {
    name: "terminal",
    test: /\/src\/(components\/(terminal|desk)\/|routes\/index\.tsx)/,
    priority: 2,
  },
  {
    name: "site",
    test: /\/src\/(agent|components|content|routes|worker\/follow-ups\.ts)\b|\/public\/blog\/|virtual:to-img/,
    priority: 1,
  },
];

type PkgDep = Record<string, string>;
const { dependencies = {}, devDependencies = {} } = pkg as any as {
  dependencies: PkgDep;
  devDependencies: PkgDep;
  [key: string]: unknown;
};
errorOnDuplicatesPkgDeps(devDependencies, dependencies);

export default defineConfig((): UserConfig => {
  return {
    define: { __DESK_ART__: JSON.stringify(deskArt) },
    plugins: [
      tailwindcss(),
      qwikRouter({
        // @qwik.dev/router rc.3 turns autolink on by default, which puts an
        // empty aria-hidden link in every MDX heading. Ids stay without it.
        mdxPlugins: {
          remarkGfm: true,
          rehypeSyntaxHighlight: true,
          rehypeAutolinkHeadings: false,
        },
      }),
      // Inlines the stylesheet (default limit 20,000 bytes) instead of linking
      // it. `pnpm run verify` fails once it outgrows this.
      qwikVite({ optimizerOptions: { inlineStylesUpToBytes: 68_000 } }),
    ],
    environments: {
      client: {
        build: {
          rolldownOptions: {
            output: { codeSplitting: { groups: clientGroups } },
          },
        },
      },
    },
    resolve: { tsconfigPaths: true },
    optimizeDeps: {
      exclude: [],
    },

    server: {
      headers: {
        "Cache-Control": "public, max-age=0",
      },
    },
    preview: {
      headers: {
        "Cache-Control": "public, max-age=600",
      },
    },
  };
});

function errorOnDuplicatesPkgDeps(
  devDependencies: PkgDep,
  dependencies: PkgDep,
) {
  const duplicateDeps = Object.keys(devDependencies).filter(
    (dep) => dependencies[dep],
  );
  if (duplicateDeps.length > 0) {
    throw new Error(
      `"${duplicateDeps.join(", ")}" is listed in both "devDependencies" and "dependencies". Keep it in one.`,
    );
  }
}
