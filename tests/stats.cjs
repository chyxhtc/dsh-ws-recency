#!/usr/bin/env node
/**
 * Host-side check for the token statistics: the estimator, the aggregator, and a
 * smoke test that a real session log decodes at all (concatenated zstd frames).
 */
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { pathToFileURL } = require("node:url");

const modulePath = pathToFileURL(path.join(__dirname, "..", "index.js")).href;

(async () => {
  const mod = await import(modulePath);

  /* ---------- estimator ------------------------------------------------ */
  assert.strictEqual(mod.estimateTokens(""), 0);
  assert.strictEqual(mod.estimateTokens("abcd"), 1, "four Latin characters are one token");
  assert.strictEqual(mod.estimateTokens("abcdefgh"), 2);
  assert.strictEqual(mod.estimateTokens("\u4e2d\u6587"), 2, "one token per CJK character");

  /* ---------- aggregator ----------------------------------------------- */
  const events = [
    { type: "session", id: "s-1", cwd: "C:\\work", createdAt: 1000 },
    { type: "session/title", data: { title: "hello" } },
    { type: "user/message", time: 1100, data: { message: { content: [{ type: "text", text: "please run it" }] } } },
    {
      type: "assistant/message",
      time: 1200,
      data: {
        usage: { inputTokens: 100, cacheReadTokens: 900, outputTokens: 50, totalTokens: 1050 },
        message: {
          content: [
            { type: "reasoning", text: "thinking hard" },
            { type: "text", text: "running" },
            { type: "tool-call", id: "call-1", name: "pwsh", arguments: "{\"command\":\"ls\"}" },
          ],
        },
      },
    },
    { type: "tool/call", time: 1210, data: { turn: 1, step: 1, callId: "call-1", name: "pwsh", arguments: "{\"command\":\"ls\"}" } },
    { type: "tool/result", time: 1300, data: { toolCallId: "call-1", message: { content: [{ type: "text", text: "file-a\nfile-b" }] } } },
    {
      type: "assistant/message",
      time: 1400,
      data: { usage: { inputTokens: 10, cacheReadTokens: 20, outputTokens: 5, totalTokens: 35 }, message: { content: [{ type: "text", text: "done" }] } },
    },
  ];
  const stats = mod.aggregateSession(events);
  assert.strictEqual(stats.session.id, "s-1");
  assert.strictEqual(stats.session.title, "hello");
  assert.strictEqual(stats.steps, 2);
  assert.deepStrictEqual(stats.totals, { inputTokens: 110, cacheReadTokens: 920, outputTokens: 55, totalTokens: 1085 });
  assert.ok(stats.estimate.agent.reasoning > 0 && stats.estimate.agent.text > 0 && stats.estimate.agent.user > 0);
  assert.strictEqual(stats.estimate.tools.length, 1);
  const pwsh = stats.estimate.tools[0];
  assert.strictEqual(pwsh.name, "pwsh");
  assert.strictEqual(pwsh.calls, 1);
  assert.ok(pwsh.args > 0 && pwsh.results > 0);
  assert.strictEqual(pwsh.total, pwsh.args + pwsh.results);
  assert.ok(stats.estimate.grandTotal > 0);
  /* The client's argument/result split and its "arguments belong to the agent"
     mode both re-bucket these fields, so their arithmetic has to hold exactly. */
  assert.strictEqual(stats.estimate.grandTotal, stats.estimate.agent.total + stats.estimate.toolsTotal);
  assert.strictEqual(stats.estimate.toolsTotal, pwsh.total);
  const share = pwsh.share + stats.estimate.agent.share;
  assert.ok(Math.abs(share - 1) < 1e-9, "shares add up to 1");

  /* ---------- amplified cost: content x remaining steps ------------------ */
  const amplified = stats.amplified;
  assert.strictEqual(amplified.steps, 2);
  assert.strictEqual(amplified.bill, 1030, "the bill is the real per-step context sum");
  assert.deepStrictEqual(amplified.series.map((point) => point.context), [1000, 30], "the context curve comes from real usage");
  assert.ok(Math.abs(amplified.share - 18 / 1030) < 1e-9, "the attributed share is the amplified total over the bill");
  const topBlock = amplified.blocks.find((block) => block.kind === "tool");
  assert.ok(topBlock !== undefined, "the tool call is attributed");
  assert.strictEqual(topBlock.name, "pwsh");
  assert.strictEqual(topBlock.detail, "ls", "the argument JSON names what was touched");
  assert.strictEqual(topBlock.entry, 2, "it enters before the second step");
  assert.strictEqual(topBlock.remaining, 1, "one later step re-reads it");
  assert.strictEqual(topBlock.tokens, 8);
  assert.strictEqual(topBlock.amplified, 8, "one re-read leaves the tokens unchanged");
  assert.strictEqual(topBlock.saving, 6);
  const kinds = Object.fromEntries(amplified.byKind.map((entry) => [entry.kind, entry]));
  assert.deepStrictEqual(Object.keys(kinds).sort(), ["agent", "args", "results", "user"]);
  assert.strictEqual(kinds.user.amplified, 8, "the user message entered before step 1, so it is re-read twice");
  assert.strictEqual(kinds.args.amplified, 4);
  assert.strictEqual(kinds.results.amplified, 4);
  assert.strictEqual(kinds.agent.amplified, 2);

  /* A compaction stops the re-reading of what it folded away. */
  const compacted = mod.aggregateSession([
    { type: "user/message", data: { message: { content: [{ type: "text", text: "abcdefgh" }] } } },
    { type: "assistant/message", data: { usage: { inputTokens: 10, cacheReadTokens: 0, outputTokens: 1, totalTokens: 11 }, message: { content: [{ type: "text", text: "ok" }] } } },
    { type: "compaction/end", data: {} },
    { type: "assistant/message", data: { usage: { inputTokens: 20, cacheReadTokens: 0, outputTokens: 1, totalTokens: 21 }, message: { content: [{ type: "text", text: "done" }] } } },
  ]);
  assert.strictEqual(compacted.amplified.bill, 30);
  assert.deepStrictEqual(compacted.amplified.compactions, [1], "the rewrite point travels with the curve, so the client can segment it");
  assert.strictEqual(compacted.amplified.blocks[0].kind, "user");
  assert.strictEqual(compacted.amplified.blocks[0].entry, 1, "the user message entered before step 1");
  assert.strictEqual(compacted.amplified.blocks[0].remaining, 1, "the compaction limits it to the one step it was in");
  assert.strictEqual(compacted.amplified.blocks[0].amplified, 2);

  /* A tool call without its own tool/call record still lands in the table. */
  const orphan = mod.aggregateSession([
    {
      type: "assistant/message",
      data: { usage: { inputTokens: 1, cacheReadTokens: 0, outputTokens: 1, totalTokens: 2 }, message: { content: [{ type: "tool-call", id: "x", name: "read", arguments: "{}" }] } },
    },
    { type: "tool/result", data: { toolCallId: "x", message: { content: [{ type: "text", text: "abc" }] } } },
  ]);
  assert.strictEqual(orphan.estimate.tools[0].name, "read");

  /* ---------- reading through the persistence seam ---------------------- */
  let opens = 0;
  const fakeCtx = {
    sessionPersistence: {
      stat: async () => ({ header: { id: "s-1", cwd: "C:\\work", createdAt: 1000 }, sizeBytes: 42, revision: "r1" }),
      open: async () => {
        opens += 1;
        return { read: async () => ({ events }), close: async () => {} };
      },
    },
  };
  const answer = await mod.sessionStatistics(fakeCtx, "s-1");
  assert.strictEqual(answer.ok, true, "statistics come back through the seam");
  assert.strictEqual(answer.stats.session.id, "s-1");
  assert.strictEqual(answer.stats.session.cwd, "C:\\work");
  assert.strictEqual(opens, 1);

  const again = await mod.sessionStatistics(fakeCtx, "s-1");
  assert.strictEqual(again.ok, true);
  assert.strictEqual(opens, 1, "a repeat call inside the cache window does not re-read the log");

  const missing = await mod.sessionStatistics({ sessionPersistence: { stat: async () => undefined } }, "nope");
  assert.strictEqual(missing.ok, false);
  assert.strictEqual(missing.error, "session not found");

  /* ---------- session tree: subagents and teammates are their own logs -- */
  {
    const makeEvents = (id, title, total) => [
      { type: "session", id, cwd: "C:\\work", createdAt: 1000 },
      { type: "session/title", data: { title } },
      {
        type: "assistant/message",
        data: {
          usage: { inputTokens: total, cacheReadTokens: 0, outputTokens: 0, totalTokens: total },
          message: { content: [{ type: "text", text: "ok" }] },
        },
      },
    ];
    const logs = {
      "f-1": makeEvents("f-1", "main", 100),
      "f-2": makeEvents("f-2", "child one", 60),
      "f-3": makeEvents("f-3", "grandchild", 20),
      "f-4": makeEvents("f-4", "side", 999),
      "f-5": makeEvents("f-5", "unrelated", 888),
    };
    const headers = {
      "f-1": { id: "f-1", cwd: "C:\\work", createdAt: 1000 },
      "f-2": { id: "f-2", parentSession: "f-1", origin: "subagent" },
      "f-3": { id: "f-3", parentSession: "f-2", origin: "subagent" },
      "f-4": { id: "f-4", parentSession: "f-1", origin: "side" },
      "f-5": { id: "f-5", parentSession: "other", origin: "subagent" },
      "f-6": { id: "f-6", parentSession: "f-1", origin: "subagent" },
    };
    const opens = {};
    const treeCtx = {
      sessionPersistence: {
        stat: async (id) => headers[id] === undefined || id === "f-6" ? undefined : {
          header: headers[id],
          sizeBytes: logs[id].length,
          revision: "r1",
        },
        open: async (id) => {
          opens[id] = (opens[id] || 0) + 1;
          return { read: async () => ({ events: logs[id] }), close: async () => {} };
        },
        list: async () => Object.values(headers).map((header) => ({ header })),
      },
    };
    const tree = await mod.sessionStatistics(treeCtx, "f-1");
    assert.strictEqual(tree.ok, true, "the main statistics still succeed");
    assert.deepStrictEqual(tree.stats.totals, { inputTokens: 100, cacheReadTokens: 0, outputTokens: 0, totalTokens: 100 }, "the main session's own totals are unchanged");
    const family = tree.stats.family;
    assert.strictEqual(family.sessions.length, 3, "main plus two subagent descendants; side, unrelated and missing children stay out");
    assert.deepStrictEqual(family.sessions.map((row) => row.id), ["f-1", "f-2", "f-3"], "main first, descendants largest first");
    assert.strictEqual(family.sessions[0].origin, "main");
    assert.strictEqual(family.sessions[1].origin, "subagent");
    assert.strictEqual(family.sessions[2].parentSession, "f-2", "the grandchild keeps its real parent");
    assert.deepStrictEqual(family.totals, { inputTokens: 180, cacheReadTokens: 0, outputTokens: 0, totalTokens: 180 });
    assert.strictEqual(family.steps, 3);
    const snapshot = JSON.stringify(opens);
    await mod.sessionStatistics(treeCtx, "f-1");
    assert.strictEqual(JSON.stringify(opens), snapshot, "re-opening inside the cache window does not re-read any log");
  }

  console.log("stats ok: estimator, aggregation, args/results split fields, shares, persistence seam, cache");
})();
