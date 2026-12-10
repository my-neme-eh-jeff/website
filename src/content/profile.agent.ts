import { defineTools } from "~/agent/types";
import {
  achievements,
  education,
  posts,
  profile,
  projects,
  roles,
  skills,
} from "./profile.ts";
import { ORIGIN } from "./seo.ts";

/** profile.ts as data. Its header says every fact in it is public. */
const facts = () => ({
  name: profile.name,
  title: profile.jobTitle,
  employer: profile.employer?.name ?? null,
  headline: profile.headline,
  summary: profile.tagline,
  bio: profile.bio,
  city: profile.city,
  contact: {
    email: profile.email,
    resume: profile.resume,
    profiles: profile.links.map((l) => ({ site: l.label, url: l.href })),
  },
  work: roles.map((r) => ({
    company: r.company,
    title: r.title,
    period: r.period,
    location: r.location,
    highlights: r.points,
  })),
  projects: projects.map((p) => ({
    title: p.title,
    summary: p.summary,
    detail: p.detail,
    stack: p.stack,
    code: p.repo ?? null,
    links: p.links ?? [],
  })),
  writing: posts.map((p) => ({
    title: p.title,
    date: p.date,
    summary: p.summary,
    url: `${ORIGIN}/blog/${p.slug}/`,
  })),
  education,
  achievements: achievements.map((a) =>
    a.note ? `${a.title}. ${a.note}` : a.title,
  ),
  skills: Object.fromEntries(skills.map((s) => [s.group, s.items])),
});

export default defineTools([
  {
    name: "get-profile",
    title: "Aman Nambisan's profile",
    description:
      "Returns everything this site says about Aman Nambisan as JSON: current role and employer, work history, projects with code links, blog posts, education, achievements, skills, email and social profiles. Use it to answer who he is, what he has built, or how to contact him.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    execute: async () => facts(),
  },
]);
