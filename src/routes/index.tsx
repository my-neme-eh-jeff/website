import { component$ } from "@qwik.dev/core";
import type { DocumentHead } from "@qwik.dev/router";
import { DeskArt } from "~/components/desk/desk-art";
import { Terminal } from "~/components/terminal/terminal";
import { profile } from "~/content/profile";
import { homeGraph, ld, seoMeta } from "~/content/seo";

export default component$(() => (
  <div class="home-workspace">
    <div class="home-profile">
      <div>
        <p class="text-accent mb-3 font-mono text-xs">
          {profile.headline}
          {profile.employer && ` at ${profile.employer.name}`}
        </p>
        <p class="home-name text-text m-0">{profile.name}</p>
        <p class="text-muted mt-5 text-lg leading-relaxed">
          {profile.terminalIntro}
        </p>
      </div>
    </div>
    <Terminal>
      <DeskArt q:slot="idle" />
    </Terminal>
  </div>
));

const title = `${profile.name} — ${profile.jobTitle}`;

export const head: DocumentHead = {
  title,
  frontmatter: { column: "stage" },
  meta: seoMeta({
    path: "/",
    title,
    description: profile.tagline,
    ogType: "video.other",
    video: "/og/home.mp4",
  }),
  scripts: [
    {
      type: "application/ld+json",
      key: "ld-home",
      dangerouslySetInnerHTML: ld(homeGraph()),
    },
  ],
};
