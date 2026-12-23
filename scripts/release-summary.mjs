// Companion to the monthly report: compares ideas with what shipped.
//   node scripts/release-summary.mjs gather [YYYY-MM]      prints JSON (default: last month)
//   node scripts/release-summary.mjs post YYYY-MM file.md  posts the file under the report
// `post` refuses unless that month's report is up and no summary follows it yet.

import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const [mode, ...args] = process.argv.slice(2);
const root = new URL("..", import.meta.url);
const vars = readFileSync(new URL(".dev.vars", root), "utf8");
const token = vars.match(/^DISCORD_BOT_TOKEN=(.*)$/m)[1].trim().replace(/^["']|["']$/g, "");
const channel = readFileSync(new URL("wrangler.toml", root), "utf8").match(/WHITE_COUNCIL_CHANNEL_ID = "(\d+)"/)[1];
const SUMMARY_HEADING = "## 🔎 Ideas and the game";

async function discord(path, init = {}) {
  const r = await fetch(`https://discord.com/api/v10${path}`, {
    ...init,
    headers: { Authorization: `Bot ${token}`, "User-Agent": "DiscordBot (https://mume.org, 1.0)", "Content-Type": "application/json" },
  });
  if (!r.ok) throw new Error(`Discord ${r.status}: ${await r.text()}`);
  return r.json();
}

const nameOf = (month) => {
  const [y, m] = month.split("-").map(Number);
  return `${new Date(Date.UTC(y, m - 1, 1)).toLocaleString("en-GB", { month: "long", timeZone: "UTC" })} ${y}`;
};

// What the bot has already posted for this month in the Council channel.
async function posted(month) {
  const [y, m] = month.split("-").map(Number);
  const start = ((BigInt(Date.UTC(y, m, 1)) - 1420070400000n) << 22n).toString();
  const me = await discord("/users/@me");
  let after = start, report = null, summary = false;
  for (let page = 0; page < 20; page++) {
    const msgs = await discord(`/channels/${channel}/messages?limit=100&after=${after}`);
    for (const x of msgs.filter((x) => x.author.id === me.id)) {
      if (x.content.startsWith(`## 📊 Ideas Bot · ${nameOf(month)}`)) report = x.content;
      if (x.content.startsWith(`${SUMMARY_HEADING} · ${nameOf(month)}`)) summary = true;
    }
    if (msgs.length < 100) break;
    after = msgs.reduce((a, x) => (BigInt(x.id) > BigInt(a) ? x.id : a), after);
  }
  return { report, summary };
}

const decode = (s) => s.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, n) => ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " })[n])
  .replace(/&([a-z])(acute|grave|circ|uml);/gi, (_, c, m) => (c + { acute: "\u0301", grave: "\u0300", circ: "\u0302", uml: "\u0308" }[m]).normalize("NFC"));

async function news(month) {
  const res = await fetch("https://mume.org/Import/News/rss.xml");
  if (!res.ok) throw new Error(`game news ${res.status}`);
  const items = [...(await res.text()).matchAll(/<item>([\s\S]*?)<\/item>/g)].map(([, x]) => {
    const f = (t) => decode(x.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`))?.[1] ?? "");
    return { title: f("title"), url: f("link"), date: new Date(f("pubDate")) };
  });
  if (!items.length) throw new Error("game news feed was empty");
  const wanted = items.filter((i) => i.date.toISOString().startsWith(month));
  return Promise.all(wanted.map(async (i) => {
    const page = await fetch(i.url);
    if (!page.ok) throw new Error(`${i.url} ${page.status}`);
    const html = await page.text();
    const text = decode(html.slice(Math.max(0, html.indexOf('class="content"'))).replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    return { title: i.title, url: i.url, date: i.date.toISOString().slice(0, 10), text: text.slice(0, 6000) };
  }));
}

function ideas() {
  const out = execFileSync("npx", ["wrangler", "d1", "execute", "mume_ideas", "--remote", "--json", "--command",
    "SELECT id, title, status, answers, date(created_at,'unixepoch') AS posted FROM ideas ORDER BY id"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 });
  return JSON.parse(out.slice(out.indexOf("[")))[0].results.map(({ answers, ...i }) => {
    const text = Object.values(JSON.parse(answers)).filter((v) => typeof v === "string" && v !== i.title && v.length > 20).join(" ");
    return { ...i, text: text.replace(/\s+/g, " ").slice(0, 900) };
  });
}

if (mode === "gather") {
  const now = new Date();
  const month = args[0] ?? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  const [p, n] = await Promise.all([posted(month), news(month)]);
  console.log(JSON.stringify({ month, heading: `${SUMMARY_HEADING} · ${nameOf(month)}`, reportPosted: !!p.report, summaryPosted: p.summary, report: p.report, news: n, ideas: ideas() }, null, 1));
} else if (mode === "post") {
  const [month, file] = args;
  const content = readFileSync(file, "utf8").trim();
  if (!content.startsWith(`${SUMMARY_HEADING} · ${nameOf(month)}`)) throw new Error("summary must start with the month's heading");
  if (content.length > 2000) throw new Error(`too long: ${content.length} of 2000 characters`);
  const p = await posted(month);
  if (!p.report) throw new Error("the monthly report isn't up yet");
  if (p.summary) throw new Error("this month's summary is already posted");
  const m = await discord(`/channels/${channel}/messages`, { method: "POST", body: JSON.stringify({ content, flags: 4, allowed_mentions: { parse: [] } }) });
  console.log("posted", m.id);
} else {
  console.error("usage: gather [YYYY-MM] | post YYYY-MM file.md");
  process.exit(1);
}
