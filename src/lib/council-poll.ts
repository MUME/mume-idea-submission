// Council poll: 7 days after an idea enters Submitted, the bot opens a 7-day
// Yes/No Discord poll in the idea's private review thread, tagging the White
// Council. When it ends, the bot posts the result. Passing = Yes at least 3
// ahead of No (3-0, 4-1, 5-2 …). The poll never changes the idea's status.
//
// State lives in KV (poll:<ideaId>), one poll per idea, ever.

import type { Env, IdeaRow } from "../types";
import { discordFetch, discordJson } from "../discord/rest";

export const POLL_DELAY_SECONDS = 7 * 24 * 60 * 60;
export const POLL_HOURS = 7 * 24;
export const PASS_MARGIN = 3;

export const pollKey = (ideaId: number) => `poll:${ideaId}`;

export interface PollState {
  threadId: string;
  messageId: string;
  openedAt: number;
  endsAt: number;
  closed?: { yes: number; no: number; passed: boolean; at: number };
}

export function pollPasses(yes: number, no: number): boolean {
  return yes - no >= PASS_MARGIN;
}

export function resultLine(ideaId: number, yes: number, no: number): string {
  return pollPasses(yes, no)
    ? `✅ Poll closed: Idea ${ideaId} passed ${yes}–${no}. Someone can take it forward.`
    : `❌ Poll closed: Idea ${ideaId} did not pass (${yes}–${no}). It needed Yes to be at least ${PASS_MARGIN} ahead of No.`;
}

// Ideas currently in Submitted, with a review thread, whose latest entry into
// Submitted is at least `cutoff` (unix seconds) ago.
async function ideasDueForPoll(env: Env, cutoff: number): Promise<IdeaRow[]> {
  const res = await env.DB.prepare(
    `SELECT i.* FROM ideas i
       JOIN (SELECT idea_id, MAX(created_at) AS at FROM status_log
              WHERE to_status = 'submitted' GROUP BY idea_id) s ON s.idea_id = i.id
      WHERE i.status = 'submitted' AND i.review_thread_id IS NOT NULL AND s.at <= ?
      ORDER BY i.id ASC`,
  )
    .bind(cutoff)
    .all<IdeaRow>();
  return res.results ?? [];
}

// Workers on the free plan get 50 outside calls per run; stay under it.
const CALL_BUDGET = 45;
interface Run { calls: number; tags?: Map<string, string> }

// Set a single workflow tag on a review thread, by name. Best-effort. The
// forum's tag list is fetched once per run.
async function setReviewTag(env: Env, run: Run, threadId: string, name: string): Promise<void> {
  try {
    if (!run.tags) {
      run.calls++;
      const ch = await discordJson<{ available_tags: { id: string; name: string }[] }>(
        env,
        `/channels/${env.SUBMITTED_CHANNEL_ID}`,
      );
      run.tags = new Map(ch.available_tags.map((t) => [t.name, t.id]));
    }
    const id = run.tags.get(name);
    if (!id) return;
    run.calls++;
    await discordFetch(env, `/channels/${threadId}`, { method: "PATCH", body: { archived: false, applied_tags: [id] } });
  } catch (e) {
    console.error(`could not tag ${threadId} ${name}`, e);
  }
}

async function openPoll(env: Env, run: Run, idea: IdeaRow): Promise<void> {
  const threadId = idea.review_thread_id as string;
  const role = env.COUNCIL_ROLE_ID;
  const ping = role && role !== "everyone";
  const now = Math.floor(Date.now() / 1000);
  run.calls++;
  const msg = await discordJson<{ id: string }>(env, `/channels/${threadId}/messages`, {
    method: "POST",
    body: {
      content: `🗳️ Idea ${idea.id} has been with the Council for 7 days. Vote below: it passes if Yes is at least ${PASS_MARGIN} ahead of No.${ping ? ` <@&${role}>` : ""}`,
      allowed_mentions: ping ? { roles: [role] } : { parse: [] },
      poll: {
        question: { text: `Take Idea ${idea.id} forward?` },
        answers: [
          { poll_media: { text: "Yes", emoji: { name: "👍" } } },
          { poll_media: { text: "No", emoji: { name: "👎" } } },
        ],
        duration: POLL_HOURS,
        allow_multiselect: false,
      },
    },
  });
  const state: PollState = { threadId, messageId: msg.id, openedAt: now, endsAt: now + POLL_HOURS * 3600 };
  await env.CONFIG.put(pollKey(idea.id), JSON.stringify(state));
  await setReviewTag(env, run, threadId, "Voting");
}

interface PollMessage {
  poll?: {
    answers: { answer_id: number; poll_media: { text?: string } }[];
    results?: { is_finalized: boolean; answer_counts: { id: number; count: number }[] };
  };
}

async function closePollIfDone(env: Env, run: Run, ideaId: number, state: PollState): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  if (now < state.endsAt) return;
  run.calls++;
  const msg = await discordJson<PollMessage>(env, `/channels/${state.threadId}/messages/${state.messageId}`);
  const p = msg.poll;
  if (!p) return;
  // Discord marks results final some time after expiry (and may be slow with no
  // votes). Wait for that, but after an hour use the counts as they stand.
  if (!p.results?.is_finalized && now < state.endsAt + 3600) return;
  const counts = p.results?.answer_counts ?? [];
  const count = (text: string) => {
    const a = p.answers.find((x) => x.poll_media.text === text);
    return counts.find((c) => c.id === a?.answer_id)?.count ?? 0;
  };
  const yes = count("Yes");
  const no = count("No");
  run.calls++;
  await discordFetch(env, `/channels/${state.threadId}/messages`, {
    method: "POST",
    body: { content: resultLine(ideaId, yes, no), allowed_mentions: { parse: [] } },
  });
  state.closed = { yes, no, passed: pollPasses(yes, no), at: now };
  await env.CONFIG.put(pollKey(ideaId), JSON.stringify(state));
  await setReviewTag(env, run, state.threadId, "Discussing");
}

export async function runCouncilPolls(env: Env): Promise<number> {
  const run: Run = { calls: 0 };
  // Close any finished polls (up to 3 calls each).
  const open = await env.CONFIG.list({ prefix: "poll:" });
  for (const k of open.keys) {
    const raw = await env.CONFIG.get(k.name);
    if (!raw) continue;
    const state = JSON.parse(raw) as PollState;
    if (state.closed || state.endsAt > Math.floor(Date.now() / 1000)) continue;
    if (run.calls + 3 > CALL_BUDGET) return run.calls; // the rest wait for the next hourly run
    await closePollIfDone(env, run, Number(k.name.slice(5)), state).catch((e) => console.error(`close ${k.name} failed`, e));
  }

  // Open polls for ideas 7+ days into Submitted that have never had one.
  const cutoff = Math.floor(Date.now() / 1000) - POLL_DELAY_SECONDS;
  for (const idea of await ideasDueForPoll(env, cutoff)) {
    if (await env.CONFIG.get(pollKey(idea.id))) continue;
    if (run.calls + 3 > CALL_BUDGET) return run.calls; // the rest open on the next hourly run
    await openPoll(env, run, idea).catch((e) => console.error(`open poll for idea ${idea.id} failed`, e));
  }
  return run.calls;
}
