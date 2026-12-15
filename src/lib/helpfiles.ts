// Help-file change tracker. Each hourly run re-reads a small batch of help pages
// on mume.org and records when a page's text changes (layout ignored), so the
// monthly report can count help files changed that month. A full pass over all
// pages takes a few days; one KV blob holds the state.

import type { Env } from "../types";

const BASE = "https://mume.org/help";
export const HELP_KEY = "helpfiles:state";
export const PAGES_PER_RUN = 15;

export interface HelpState {
  topics: string[];
  cursor: number;
  // slug -> [text hash, unix seconds of the last change seen (0 = baseline)]
  pages: Record<string, [string, number]>;
}

const ENTITIES: Record<string, string> = {
  "&lt;": "<", "&gt;": ">", "&amp;": "&", "&quot;": '"', "&#39;": "'", "&apos;": "'",
  "&mdash;": "—", "&ndash;": "–", "&nbsp;": " ", "&hellip;": "…",
  "&rsquo;": "’", "&lsquo;": "‘", "&rdquo;": "”", "&ldquo;": "“",
};
const decode = (s: string) =>
  s.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&[a-z]+;/gi, (m) => ENTITIES[m] ?? m);
const stripTags = (html: string) => decode(html.replace(/<[^>]+>/g, ""));

export function parseTopics(html: string): string[] {
  const content = html.slice(Math.max(0, html.indexOf('<div class="content"')));
  const slugs = new Set<string>();
  for (const m of content.matchAll(/<a href="([a-z0-9_]+)"(?:[^>]*)>/g)) if (m[1] !== "subjects") slugs.add(m[1]);
  return [...slugs];
}

// The article's words only: no title, no site footer, whitespace collapsed, so
// re-wrapped lines don't count as a change.
export function helpText(html: string): string | null {
  const h1 = html.indexOf("<h1>");
  if (h1 === -1) return null;
  const end = html.indexOf("</article>", h1);
  const region = html.slice(h1, end === -1 ? undefined : end).replace(/<h1>[\s\S]*?<\/h1>/, "");
  const body = stripTags(region).replace(/\n+Generated on [\s\S]*$/, "");
  return body.split(/\s+/).filter(Boolean).join(" ");
}

export async function textHash(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Check the next batch of pages. Returns the number of outside calls made.
export async function sweepHelpFiles(env: Env, budget: number): Promise<number> {
  let calls = 0;
  const raw = await env.CONFIG.get(HELP_KEY);
  const state: HelpState = raw ? JSON.parse(raw) : { topics: [], cursor: 0, pages: {} };

  if (!state.topics.length || state.cursor >= state.topics.length) {
    if (budget < 1) return 0;
    calls++;
    const res = await fetch(`${BASE}/subjects`);
    if (!res.ok) return calls;
    const topics = parseTopics(await res.text());
    if (topics.length < 100) return calls; // page looks wrong; try again next run
    state.topics = topics;
    state.cursor = 0;
  }

  const now = Math.floor(Date.now() / 1000);
  const n = Math.min(PAGES_PER_RUN, budget - calls);
  for (let i = 0; i < n && state.cursor < state.topics.length; i++, state.cursor++) {
    const slug = state.topics[state.cursor];
    calls++;
    try {
      const res = await fetch(`${BASE}/${slug}`);
      if (!res.ok) continue;
      const text = helpText(await res.text());
      if (text === null) continue;
      const hash = await textHash(text);
      const prev = state.pages[slug];
      if (!prev) state.pages[slug] = [hash, 0]; // first sighting is the baseline
      else if (prev[0] !== hash) state.pages[slug] = [hash, now];
    } catch (e) {
      console.error(`help page ${slug} failed`, e);
    }
  }
  await env.CONFIG.put(HELP_KEY, JSON.stringify(state));
  return calls;
}

// Help files whose text changed in [from, to). Aliases (several topic names for
// one page) are counted once, by their current text.
export async function helpFilesChanged(env: Env, from: number, to: number): Promise<number> {
  const raw = await env.CONFIG.get(HELP_KEY);
  if (!raw) return 0;
  const state: HelpState = JSON.parse(raw);
  const hashes = new Set<string>();
  for (const [hash, at] of Object.values(state.pages)) if (at >= from && at < to) hashes.add(hash);
  return hashes.size;
}
