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
  phase: "threads" | "reactions" | "polls" | "post" | "done";
  council: Record<string, string>; // userId -> display name, as of the report
  threads: Thread[];
  newIdeas: { id: number; title: string; threadId: string | null; messageId: string | null }[];
  titles: Record<string, string>;
  i: number;
  replies: number;
  perIdea: Record<string, number>;
  wc: Record<string, number>;
  likes: Record<string, [number, number]>;
  polls: { threadId: string; messageId: string }[];
  counts?: { submitted: number; sent: number; reviewed: number; resolved: number; help: number };
}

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

  const ideas = (await env.DB.prepare("SELECT id, title, thread_id, message_id, review_thread_id, created_at FROM ideas WHERE created_at < ?")
    .bind(to)
    .all<{ id: number; title: string; thread_id: string | null; message_id: string | null; review_thread_id: string | null; created_at: number }>()).results ?? [];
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
    .map((i) => ({ id: i.id, title: i.title, threadId: i.thread_id, messageId: i.message_id }));

  const polls: { threadId: string; messageId: string }[] = [];
  const list = await env.CONFIG.list({ prefix: "poll:" });
  for (const k of list.keys) {
    const raw = await env.CONFIG.get(k.name);
    if (!raw) continue;
    const p = JSON.parse(raw) as PollState;
    if (p.openedAt >= from && p.openedAt < to) polls.push({ threadId: p.threadId, messageId: p.messageId });
  }

  return {
    calls,
    state: { month, from, to, phase: "threads", council, threads, newIdeas, titles, i: 0, replies: 0, perIdea: {}, wc: {}, likes: {}, polls },
  };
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
    while (s.i < s.polls.length && calls + 2 <= budget) {
      const p = s.polls[s.i++];
      for (const answer of [1, 2]) {
        calls++;
        try {
          const r = await discordJson<{ users: { id: string }[] }>(
            env,
            `/channels/${p.threadId}/polls/${p.messageId}/answers/${answer}?limit=100`,
          );
          for (const u of r.users) if (s.council[u.id]) s.wc[u.id] = (s.wc[u.id] ?? 0) + 1;
        } catch {
          /* poll gone */
        }
      }
    }
    if (s.i >= s.polls.length) s.phase = "post";
    return calls;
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
    if (budget < 1) return 0;
    calls++;
    await discordFetch(env, `/channels/${env.WHITE_COUNCIL_CHANNEL_ID}/messages`, {
      method: "POST",
      body: { content: renderReport(s), allowed_mentions: { parse: [] } },
    });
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

  const ranked = Object.entries(s.wc).sort((a, b) => b[1] - a[1]);
  const idle = Object.entries(s.council).filter(([id]) => !s.wc[id]).map(([, n]) => n).sort((a, b) => a.localeCompare(b));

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
  lines.push("", "**3. White Council**");
  if (ranked.length) ranked.forEach(([id, n], i) => lines.push(`${i + 1}. ${s.council[id]} · ${n}`));
  else lines.push("No Council activity this month.");
  if (idle.length) lines.push(`No activity: ${idle.join(", ")}`);
  lines.push(
    "",
    "**4. Progression**",
    `Moved to Reviewed: **${c.reviewed}** · Moved to Resolved: **${c.resolved}**`,
    "",
    "**5. Help files**",
    `Help files changed on mume.org: **${c.help}**`,
  );
  return lines.join("\n").slice(0, 2000);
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
