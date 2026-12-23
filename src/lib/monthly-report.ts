// Monthly engagement report, posted to the White Council channel on the 1st,
// covering the previous calendar month (UTC). Built up over several hourly runs
// so each run stays under the Workers call limit; progress is kept in KV.

import type { Env } from "../types";
import { discordJson, discordFetch } from "../discord/rest";
import { helpFilesChanged } from "./helpfiles";
import type { PollState } from "./council-poll";

export const FIRST_REPORT_MONTH = "2026-12"; // first report posts on 1 Jan 2027
const DISCORD_EPOCH = 1420070400000n;

interface Thread { idea: number; kind: "public" | "review"; id: string; after: string }

export interface ReportState {
  month: string; // YYYY-MM
  from: number;
  to: number;
  phase: "threads" | "reactions" | "polls" | "ingame" | "post" | "done";
  council: Record<string, string>; // userId -> display name, as of the report
  threads: Thread[];
  newIdeas: { id: number; title: string; threadId: string | null; messageId: string | null; authorId: string; authorName: string }[];
  titles: Record<string, string>;
  i: number;
  replies: number;
  perIdea: Record<string, number>;
  wc: Record<string, number>; // council replies in the review forum
  votes: Record<string, [number, number]>; // council member -> [polls voted in, polls ignored]
  pollsRead: number;
  inGame: number[]; // ideas newly tagged Done in the review forum
  posted: number; // message parts already sent
  likes: Record<string, [number, number]>;
  polls: { threadId: string; messageId: string; authorId: string | null }[];
  counts?: { submitted: number; sent: number; reviewed: number; resolved: number; help: number };
}

// Ideas already listed as in the game by an earlier report: { ideaId: month }.
export const IN_GAME_KEY = "report:in-game";
export const IN_GAME_TAG = "Done";

export const reportKey = (month: string) => `report:${month}`;

export function previousMonth(now: Date): { month: string; from: number; to: number } {
  const to = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const f = new Date(to - 1);
  const from = Date.UTC(f.getUTCFullYear(), f.getUTCMonth(), 1);
  const month = `${f.getUTCFullYear()}-${String(f.getUTCMonth() + 1).padStart(2, "0")}`;
  return { month, from: from / 1000, to: to / 1000 };
}

const snowflake = (unixSeconds: number) => ((BigInt(unixSeconds) * 1000n - DISCORD_EPOCH) << 22n).toString();
const tsOf = (iso: string) => Math.floor(Date.parse(iso) / 1000);

async function init(env: Env, month: string, from: number, to: number): Promise<{ state: ReportState; calls: number }> {
  let calls = 0;
  // Council members right now: the snapshot this month's report is credited to.
  const council: Record<string, string> = {};
  let after = "0";
  for (;;) {
    calls++;
    const page = await discordJson<{ nick?: string; roles: string[]; user: { id: string; username: string; global_name?: string; bot?: boolean } }[]>(
      env,
      `/guilds/${env.DISCORD_GUILD_ID}/members?limit=1000&after=${after}`,
    );
    for (const m of page) {
      if (!m.user.bot && m.roles.includes(env.COUNCIL_ROLE_ID)) council[m.user.id] = m.nick || m.user.global_name || m.user.username;
    }
    if (page.length < 1000) break;
    after = page[page.length - 1].user.id;
  }

  const ideas = (await env.DB.prepare("SELECT id, title, author_id, author_name, thread_id, message_id, review_thread_id, created_at FROM ideas WHERE created_at < ?")
    .bind(to)
    .all<{ id: number; title: string; author_id: string; author_name: string; thread_id: string | null; message_id: string | null; review_thread_id: string | null; created_at: number }>()).results ?? [];
  const start = snowflake(from);
  const threads: Thread[] = [];
  const titles: Record<string, string> = {};
  for (const i of ideas) {
    titles[i.id] = i.title;
    if (i.thread_id) threads.push({ idea: i.id, kind: "public", id: i.thread_id, after: start });
    if (i.review_thread_id) threads.push({ idea: i.id, kind: "review", id: i.review_thread_id, after: start });
  }
  const newIdeas = ideas
    .filter((i) => i.created_at >= from)
    .map((i) => ({ id: i.id, title: i.title, threadId: i.thread_id, messageId: i.message_id, authorId: i.author_id, authorName: i.author_name }));

  // Polls that finished in the month, so nobody is marked down for one still open.
  const authors = new Map(ideas.map((i) => [i.id, i.author_id]));
  const polls: ReportState["polls"] = [];
  const list = await env.CONFIG.list({ prefix: "poll:" });
  for (const k of list.keys) {
    const raw = await env.CONFIG.get(k.name);
    if (!raw) continue;
    const p = JSON.parse(raw) as PollState;
    if (p.endsAt >= from && p.endsAt < to) {
      polls.push({ threadId: p.threadId, messageId: p.messageId, authorId: authors.get(Number(k.name.slice(5))) ?? null });
    }
  }

  return {
    calls,
    state: {
      month, from, to, phase: "threads", council, threads, newIdeas, titles, i: 0, replies: 0, perIdea: {},
      wc: {}, votes: {}, pollsRead: 0, inGame: [], posted: 0, likes: {}, polls,
    },
  };
}

const nonVoterIds = (env: Env) => (env.POLL_NON_VOTERS ?? "").split(",").map((x) => x.trim()).filter(Boolean);

// Credit one finished poll: each Council member either voted or ignored it.
// Non-voting members, and the author on their own idea, are left out.
export function countPoll(s: Pick<ReportState, "council" | "votes">, voted: string[], authorId: string | null, nonVoters: string[]): void {
  for (const id of Object.keys(s.council)) {
    if (id === authorId || nonVoters.includes(id)) continue;
    const v = (s.votes[id] ??= [0, 0]);
    v[voted.includes(id) ? 0 : 1]++;
  }
}

// Ideas whose review thread is tagged Done and that no earlier report has listed.
async function ideasInGame(env: Env, threads: Thread[]): Promise<{ ids: number[]; calls: number }> {
  let calls = 1;
  const forum = await discordJson<{ available_tags: { id: string; name: string }[] }>(env, `/channels/${env.SUBMITTED_CHANNEL_ID}`);
  const tag = forum.available_tags.find((t) => t.name === IN_GAME_TAG)?.id;
  if (!tag) return { ids: [], calls };
  type T = { id: string; applied_tags?: string[]; thread_metadata?: { archive_timestamp: string } };
  calls++;
  const all = (await discordJson<{ threads: T[] }>(env, `/guilds/${env.DISCORD_GUILD_ID}/threads/active`)).threads;
  let before = "";
  for (let page = 0; page < 5; page++) {
    calls++;
    const r = await discordJson<{ threads: T[]; has_more: boolean }>(
      env,
      `/channels/${env.SUBMITTED_CHANNEL_ID}/threads/archived/public?limit=100${before && `&before=${encodeURIComponent(before)}`}`,
    );
    all.push(...r.threads);
    before = r.threads[r.threads.length - 1]?.thread_metadata?.archive_timestamp ?? "";
    if (!r.has_more || !before) break;
  }
  const done = new Set(all.filter((t) => t.applied_tags?.includes(tag)).map((t) => t.id));
  const seen = JSON.parse((await env.CONFIG.get(IN_GAME_KEY)) ?? "{}") as Record<string, string>;
  const ids = threads.filter((t) => t.kind === "review" && done.has(t.id) && !seen[t.idea]).map((t) => t.idea);
  return { ids: ids.sort((a, b) => a - b), calls };
}

// The three people outside the Council who posted most ideas; ties go to
// whoever's ideas got more 👍.
export function topPosters(s: Pick<ReportState, "newIdeas" | "council" | "likes">): { name: string; ideas: number }[] {
  const by = new Map<string, { name: string; ideas: number; likes: number }>();
  for (const n of s.newIdeas) {
    if (s.council[n.authorId]) continue;
    const p = by.get(n.authorId) ?? { name: n.authorName, ideas: 0, likes: 0 };
    p.name = n.authorName;
    p.ideas++;
    p.likes += s.likes[n.id]?.[0] ?? 0;
    by.set(n.authorId, p);
  }
  return [...by.values()].sort((a, b) => b.ideas - a.ideas || b.likes - a.likes).slice(0, 3).map(({ name, ideas }) => ({ name, ideas }));
}

// Discord caps a message at 2,000 characters; split between lines.
export function splitMessage(text: string, max = 2000): string[] {
  const parts: string[] = [];
  let cur = "";
  for (const line of text.split("\n")) {
    if (cur && cur.length + 1 + line.length > max) { parts.push(cur); cur = line.slice(0, max); }
    else cur = cur ? `${cur}\n${line}` : line.slice(0, max);
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

interface Msg { id: string; type: number; timestamp: string; author: { id: string; bot?: boolean } }

// One step of work. Returns calls used; mutates state.
async function step(env: Env, s: ReportState, budget: number): Promise<number> {
  let calls = 0;
  if (s.phase === "threads") {
    while (s.i < s.threads.length && calls < budget) {
      const t = s.threads[s.i];
      calls++;
      let page: Msg[] = [];
      try {
        page = await discordJson<Msg[]>(env, `/channels/${t.id}/messages?limit=100&after=${t.after}`);
      } catch {
        page = []; // deleted or unreadable thread
      }
      let pastEnd = false;
      for (const m of page) {
        const at = tsOf(m.timestamp);
        if (at >= s.to) { pastEnd = true; continue; }
        if (at < s.from || m.author.bot || (m.type !== 0 && m.type !== 19)) continue;
        s.replies++;
        s.perIdea[t.idea] = (s.perIdea[t.idea] ?? 0) + 1;
        if (t.kind === "review" && s.council[m.author.id]) s.wc[m.author.id] = (s.wc[m.author.id] ?? 0) + 1;
      }
      if (page.length === 100 && !pastEnd) {
        t.after = page.reduce((max, m) => (BigInt(m.id) > BigInt(max) ? m.id : max), t.after); // more in this thread
      } else s.i++;
    }
    if (s.i >= s.threads.length) { s.phase = "reactions"; s.i = 0; }
    return calls;
  }

  if (s.phase === "reactions") {
    while (s.i < s.newIdeas.length && calls < budget) {
      const n = s.newIdeas[s.i++];
      if (!n.threadId || !n.messageId) continue;
      calls++;
      try {
        const m = await discordJson<{ reactions?: { emoji: { name: string }; count: number; me: boolean }[] }>(
          env,
          `/channels/${n.threadId}/messages/${n.messageId}`,
        );
        const c = (name: string) => {
          const r = m.reactions?.find((x) => x.emoji.name === name);
          return r ? r.count - (r.me ? 1 : 0) : 0; // leave out the bot's starter reaction
        };
        s.likes[n.id] = [c("👍"), c("👎")];
      } catch {
        /* post gone */
      }
    }
    if (s.i >= s.newIdeas.length) { s.phase = "polls"; s.i = 0; }
    return calls;
  }

  if (s.phase === "polls") {
    const nonVoters = nonVoterIds(env);
    while (s.i < s.polls.length && calls + 2 <= budget) {
      const p = s.polls[s.i++];
      const voted: string[] = [];
      try {
        for (const answer of [1, 2]) {
          calls++;
          const r = await discordJson<{ users: { id: string }[] }>(
            env,
            `/channels/${p.threadId}/polls/${p.messageId}/answers/${answer}?limit=100`,
          );
          voted.push(...r.users.map((u) => u.id));
        }
      } catch {
        continue; // poll gone
      }
      s.pollsRead++;
      countPoll(s, voted, p.authorId, nonVoters);
    }
    if (s.i >= s.polls.length) s.phase = "ingame";
    return calls;
  }

  if (s.phase === "ingame") {
    if (budget < 8) return 0; // do it in one go on the next run
    const r = await ideasInGame(env, s.threads);
    s.inGame = r.ids;
    s.phase = "post";
    return r.calls;
  }

  if (s.phase === "post") {
    const one = async (sql: string) =>
      (await env.DB.prepare(sql).bind(s.from, s.to).first<{ n: number }>())?.n ?? 0;
    s.counts = {
      submitted: s.newIdeas.length,
      sent: await one("SELECT COUNT(DISTINCT idea_id) n FROM status_log WHERE to_status='submitted' AND created_at >= ? AND created_at < ?"),
      reviewed: await one("SELECT COUNT(DISTINCT idea_id) n FROM status_log WHERE to_status='approved' AND created_at >= ? AND created_at < ?"),
      resolved: await one("SELECT COUNT(DISTINCT idea_id) n FROM status_log WHERE to_status='resolved' AND created_at >= ? AND created_at < ?"),
      help: await helpFilesChanged(env, s.from, s.to),
    };
    const parts = splitMessage(renderReport(s));
    while (s.posted < parts.length && calls < budget) {
      calls++;
      try {
        await discordFetch(env, `/channels/${env.WHITE_COUNCIL_CHANNEL_ID}/messages`, {
          method: "POST",
          body: { content: parts[s.posted], allowed_mentions: { parse: [] } },
        });
      } catch (e) {
        console.error("monthly report post failed", e);
        return Math.max(calls, budget); // stop here; the next hourly run retries this part
      }
      s.posted++;
    }
    if (s.posted < parts.length) return calls;
    if (s.inGame.length) {
      const seen = JSON.parse((await env.CONFIG.get(IN_GAME_KEY)) ?? "{}") as Record<string, string>;
      for (const id of s.inGame) seen[id] = s.month;
      await env.CONFIG.put(IN_GAME_KEY, JSON.stringify(seen));
    }
    s.phase = "done";
    return calls;
  }
  return 0;
}

export function renderReport(s: ReportState): string {
  const [y, m] = s.month.split("-").map(Number);
  const monthName = new Date(Date.UTC(y, m - 1, 1)).toLocaleString("en-GB", { month: "long", timeZone: "UTC" });
  const c = s.counts!;
  const likes = Object.values(s.likes);
  const liked = likes.filter(([u, d]) => u > d).length;
  const disliked = likes.filter(([u, d]) => d > u).length;
  const reactions = likes.reduce((n, [u, d]) => n + u + d, 0);

  const eng: Record<string, number> = { ...s.perIdea };
  for (const [id, [u, d]] of Object.entries(s.likes)) eng[id] = (eng[id] ?? 0) + u + d;
  const top = Object.entries(eng).sort((a, b) => b[1] - a[1] || Number(a[0]) - Number(b[0])).slice(0, 5);

  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const members = Object.entries(s.council).map(([id, name]) => {
    const replies = s.wc[id] ?? 0;
    const [voted, ignored] = s.votes[id] ?? [0, 0];
    return { name, replies, voted, ignored, canVote: !!s.votes[id], total: replies + voted };
  });
  const active = members.filter((x) => x.total > 0).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
  const idle = members.filter((x) => !x.total).map((x) => x.name).sort((a, b) => a.localeCompare(b));
  const posters = topPosters(s);

  const lines = [
    `## 📊 Ideas Bot · ${monthName} ${y}`,
    "",
    "**1. Ideas**",
    `Submitted: **${c.submitted}** · Sent to the Council: **${c.sent}**`,
    `👍 Mostly liked: **${liked}** · 👎 Mostly disliked: **${disliked}**`,
    "",
    "**2. Engagement**",
    `Replies: **${s.replies}** · Reactions: **${reactions}** · Total: **${s.replies + reactions}**`,
  ];
  if (top.length) {
    lines.push("Most engaged:");
    top.forEach(([id, n], i) => lines.push(`${i + 1}. Idea ${id} · ${(s.titles[id] ?? "").slice(0, 70)} (${n})`));
  }
  if (posters.length) {
    lines.push("Top posters outside the Council:");
    posters.forEach((p, i) => lines.push(`${i + 1}. ${p.name} · ${plural(p.ideas, "idea", "ideas")}`));
  }
  lines.push("", "**3. White Council**", `Active: **${active.length} of ${members.length}** · Polls finished: **${s.pollsRead}**`);
  active.forEach((x, i) => {
    const votes = x.canVote ? ` · ${plural(x.voted, "vote", "votes")} · ${x.ignored} ignored` : "";
    lines.push(`${i + 1}. ${x.name} · ${plural(x.replies, "reply", "replies")}${votes}`);
  });
  if (idle.length) lines.push(`No activity: ${idle.join(", ")}`);
  lines.push(
    "",
    "**4. Progression**",
    `Moved to Reviewed: **${c.reviewed}** · Moved to Resolved: **${c.resolved}**`,
    `Went into the game: **${s.inGame.length}**`,
    ...s.inGame.map((id) => `- Idea ${id} · ${(s.titles[id] ?? "").slice(0, 70)}`),
    "",
    "**5. Help files**",
    `Help files changed on mume.org: **${c.help}**`,
  );
  return lines.join("\n");
}

// Hourly: work on last month's report until it's posted. Returns calls used.
export async function runMonthlyReport(env: Env, budget: number, now = new Date()): Promise<number> {
  if (!env.WHITE_COUNCIL_CHANNEL_ID || budget < 3) return 0;
  const { month, from, to } = previousMonth(now);
  if (month < FIRST_REPORT_MONTH) return 0;
  const key = reportKey(month);
  const raw = await env.CONFIG.get(key);
  let calls = 0;
  let state: ReportState;
  if (raw) {
    state = JSON.parse(raw);
    if (state.phase === "done") return 0;
  } else {
    const r = await init(env, month, from, to);
    state = r.state;
    calls += r.calls;
  }
  while (state.phase !== "done" && calls < budget) {
    const before = `${state.phase}:${state.i}`;
    calls += await step(env, state, budget - calls);
    if (`${state.phase}:${state.i}` === before) break; // out of budget for this step
  }
  await env.CONFIG.put(key, JSON.stringify(state));
  return calls;
}
