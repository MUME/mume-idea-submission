// Pure-logic tests. Run with `npm test` (node --test). Node strips the TS types
// on import, so these exercise the real source.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { decideTransition } from "../src/lib/transitions.ts";
import { validateAnswers } from "../src/lib/validate.ts";
import { mintSession, verifySession } from "../src/lib/session.ts";
import { assertValidConfig } from "../src/lib/config.ts";
import { answerText, truncate } from "../src/discord/embed.ts";

const config = JSON.parse(readFileSync(join(process.cwd(), "seed/form-config.v1.json"), "utf8"));

test("seed config passes shape validation", () => {
  assert.doesNotThrow(() => assertValidConfig(config));
});

test("transitions: author can move in_proposal -> final_draft and back", () => {
  assert.equal(decideTransition("in_proposal", "final_draft", { isCouncil: false, isAuthor: true }).ok, true);
  assert.equal(decideTransition("final_draft", "in_proposal", { isCouncil: false, isAuthor: true }).ok, true);
});

test("transitions: only council can submit", () => {
  assert.equal(decideTransition("final_draft", "submitted", { isCouncil: false, isAuthor: true }).ok, false);
  assert.equal(decideTransition("final_draft", "submitted", { isCouncil: true, isAuthor: false }).ok, true);
});

test("transitions: stranger cannot change someone else's idea", () => {
  const d = decideTransition("in_proposal", "final_draft", { isCouncil: false, isAuthor: false });
  assert.equal(d.ok, false);
});

test("transitions: council can reopen a submitted idea", () => {
  assert.equal(decideTransition("submitted", "final_draft", { isCouncil: true, isAuthor: false }).ok, true);
  assert.equal(decideTransition("submitted", "in_proposal", { isCouncil: false, isAuthor: true }).ok, false);
});

test("transitions: only council approves, and only from submitted", () => {
  assert.equal(decideTransition("submitted", "approved", { isCouncil: true, isAuthor: false }).ok, true);
  assert.equal(decideTransition("submitted", "approved", { isCouncil: false, isAuthor: true }).ok, false);
  assert.equal(decideTransition("final_draft", "approved", { isCouncil: true, isAuthor: false }).ok, false);
});

test("transitions: only council can reopen an approved idea", () => {
  assert.equal(decideTransition("approved", "submitted", { isCouncil: true, isAuthor: false }).ok, true);
  assert.equal(decideTransition("approved", "in_proposal", { isCouncil: false, isAuthor: true }).ok, false);
});

test("transitions: only council can resolve, from any stage", () => {
  assert.equal(decideTransition("in_proposal", "resolved", { isCouncil: true, isAuthor: false }).ok, true);
  assert.equal(decideTransition("approved", "resolved", { isCouncil: true, isAuthor: false }).ok, true);
  // author (non-council) cannot resolve, even their own idea
  assert.equal(decideTransition("final_draft", "resolved", { isCouncil: false, isAuthor: true }).ok, false);
});

test("transitions: only council can reopen a resolved idea", () => {
  assert.equal(decideTransition("resolved", "in_proposal", { isCouncil: true, isAuthor: false }).ok, true);
  assert.equal(decideTransition("resolved", "submitted", { isCouncil: false, isAuthor: true }).ok, false);
});

test("validate: missing required fields are reported", () => {
  const r = validateAnswers(config, {});
  assert.equal(r.ok, false);
  for (const id of ["title", "purpose", "proposal", "outcome", "affected", "systems", "impact"]) {
    assert.ok(r.errors[id], `expected error for ${id}`);
  }
  assert.ok(!r.errors.extra, "extra is optional");
});

test("validate: rejects an option value not in the config", () => {
  const r = validateAnswers(config, {
    title: "x",
    purpose: "not-a-real-option",
    proposal: "y",
    outcome: "z",
    affected: ["solo"],
    systems: ["mobs"],
    impact: "limited",
  });
  assert.ok(r.errors.purpose, "unknown radio value should be rejected");
});

test("validate: clean answers pass and are normalised", () => {
  const r = validateAnswers(config, {
    title: "  Stablehands  ",
    purpose: "qol",
    proposal: "A proposal",
    outcome: "Better",
    affected: ["solo", "pve", "solo"],
    systems: ["mobs"],
    impact: "limited",
    extra: "",
  });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.clean.title, "Stablehands");
  assert.deepEqual(r.clean.affected, ["solo", "pve"]); // de-duped, option order
  assert.equal(r.clean.extra, undefined);
});

test("validate: enforces maxLength", () => {
  const long = "a".repeat(101);
  const r = validateAnswers(config, {
    title: long,
    purpose: "qol",
    proposal: "p",
    outcome: "o",
    affected: ["solo"],
    systems: ["mobs"],
    impact: "limited",
  });
  assert.ok(r.errors.title);
});

test("session: round-trips and rejects tampering / expiry", async () => {
  const secret = "test-secret-please-ignore";
  const token = await mintSession({ u: "123", n: "Khófur", g: "999" }, secret);
  const ok = await verifySession(token, secret);
  assert.ok(ok);
  assert.equal(ok.u, "123");
  assert.equal(ok.g, "999");

  // tampered signature
  assert.equal(await verifySession(token.slice(0, -2) + "xx", secret), null);
  // wrong secret
  assert.equal(await verifySession(token, "other-secret"), null);
  // expired
  const past = Math.floor(Date.now() / 1000) + 4000; // check far in the future
  assert.equal(await verifySession(token, secret, past), null);
});

test("embed: truncate and answerText resolve labels", () => {
  assert.equal(truncate("hello world", 8), "hello w…");
  const purpose = config.pages[0].fields.find((f) => f.id === "purpose");
  assert.equal(answerText(purpose, "qol"), "Improve quality of life");
  const affected = config.pages[1].fields.find((f) => f.id === "affected");
  assert.equal(answerText(affected, ["solo", "pve"]), "Solo players, PvE-focused players");
});

import { pollPasses, resultLine, tally } from "../src/lib/council-poll.ts";

test("council poll passes when Yes is 3+ ahead of No", () => {
  for (const [y, n] of [[3, 0], [4, 1], [5, 2], [6, 0]]) assert.equal(pollPasses(y, n), true, `${y}-${n}`);
  for (const [y, n] of [[2, 0], [3, 1], [0, 0], [4, 2], [1, 5]]) assert.equal(pollPasses(y, n), false, `${y}-${n}`);
  assert.match(resultLine(22, 4, 1), /passed 4–1/);
  assert.match(resultLine(22, 2, 1), /did not pass \(2–1\)/);
});

import { helpText, parseTopics } from "../src/lib/helpfiles.ts";
import { previousMonth, countPoll, topPosters, splitMessage } from "../src/lib/monthly-report.ts";

test("help text ignores line wrapping, title and site footer", () => {
  const a = "<h1>Eat</h1><article><pre>Syntax : eat\nquaff is an\nalias for drink.</pre>\nGenerated on Tue Dec 15 2026\nWhat is MUME?</article>";
  const b = "<h1>Eat (new)</h1><article><pre>Syntax : eat\nquaff is an alias for\ndrink.</pre>\n\nGenerated on Wed Dec 16 2026</article>";
  assert.equal(helpText(a), helpText(b));
  assert.notEqual(helpText(a), helpText(a.replace("drink", "quaff")));
  assert.deepEqual(parseTopics('<div class="content"><a href="eat">x</a><a href="subjects">y</a><a href="eat">z</a></div>'), ["eat"]);
});

test("monthly report covers the previous calendar month", () => {
  assert.deepEqual(previousMonth(new Date("2027-01-01T00:30:00Z")), { month: "2026-12", from: Date.UTC(2026, 11, 1) / 1000, to: Date.UTC(2027, 0, 1) / 1000 });
  assert.equal(previousMonth(new Date("2026-03-15T12:00:00Z")).month, "2026-02");
});

test("author and non-voting members are left out of the poll result", () => {
  assert.deepEqual(tally(["a", "b", "c"], ["d"], "a"), { yes: 2, no: 1, authorVote: "yes", nonVoters: 0 });
  assert.deepEqual(tally(["b", "c"], ["a", "d"], "a"), { yes: 2, no: 1, authorVote: "no", nonVoters: 0 });
  assert.deepEqual(tally(["b", "x"], ["d", "y"], "a", ["x", "y"]), { yes: 1, no: 1, authorVote: undefined, nonVoters: 2 });
  assert.deepEqual(tally(["x", "b"], [], "x", ["x"]), { yes: 1, no: 0, authorVote: "yes", nonVoters: 0 }); // not taken off twice
  assert.deepEqual(tally(["b"], [], null), { yes: 1, no: 0, authorVote: undefined, nonVoters: 0 });
  assert.match(resultLine(1, 3, 0, true), /author's own vote isn't counted/);
  assert.match(resultLine(1, 3, 0, false, 1), /Votes from non-voting members aren't counted/);
  assert.match(resultLine(1, 3, 0, true, 1), /author and non-voting members/);
  assert.doesNotMatch(resultLine(1, 3, 0), /counted/);
});

test("monthly report: polls voted in and ignored", () => {
  const s = { council: { a: "A", b: "B", n: "N" }, votes: {} };
  countPoll(s, ["a", "n", "outsider"], null, ["n"]);
  countPoll(s, ["a"], "a", ["n"]); // a's own idea: neither voted nor ignored
  assert.deepEqual(s.votes, { a: [1, 0], b: [0, 2] });
});

test("monthly report: top three posters leave out the Council, ties by likes", () => {
  const idea = (id, authorId) => ({ id, authorId, authorName: authorId.toUpperCase() });
  const newIdeas = [idea(1, "c"), idea(2, "c"), idea(3, "x"), idea(4, "x"), idea(5, "y"), idea(6, "z"), idea(7, "w")];
  assert.deepEqual(topPosters({ newIdeas, council: { c: "C" }, likes: { 5: [1, 0], 6: [4, 0], 7: [2, 9] } }), [
    { name: "X", ideas: 2 }, { name: "Z", ideas: 1 }, { name: "W", ideas: 1 },
  ]);
});

test("monthly report: long reports split between lines, nothing lost", () => {
  const text = Array.from({ length: 90 }, (_, i) => `line ${i} ${"x".repeat(40)}`).join("\n");
  const parts = splitMessage(text);
  assert.ok(parts.length > 1 && parts.every((p) => p.length <= 2000));
  assert.equal(parts.join("\n"), text);
});
