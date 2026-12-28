#!/usr/bin/env node
/**
 * Host-side check for the optional global AGENTS.md editor: the real global
 * file under DSH_HOME, version-conflict protection, BOM/CRLF preservation,
 * backups/history, the byte limit, and the route guards.
 */
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const modulePath = pathToFileURL(path.join(__dirname, "..", "index.js")).href;

function request(body, method = "POST", headers = {}) {
  const payload = Buffer.from(JSON.stringify(body ?? {}), "utf8");
  return {
    method,
    url: "/ws-recency/instructions",
    headers: { "content-type": "application/json", ...headers },
    async *[Symbol.asyncIterator]() {
      yield payload;
    },
  };
}

function response() {
  const state = { status: 0, body: "" };
  return {
    state,
    setHeader() {},
    writeHead(status) { state.status = status; },
    end(value) { state.body = String(value ?? ""); },
  };
}

(async () => {
  const originalHome = process.env.DSH_HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wsr-instr-"));
  process.env.DSH_HOME = home;
  const mod = await import(modulePath);
  const file = path.join(home, "AGENTS.md");

  /* Missing file: the editor gets an empty document and no version. */
  const missing = await mod.readGlobalInstructions();
  assert.strictEqual(missing.ok, true);
  assert.strictEqual(missing.path, file);
  assert.strictEqual(missing.exists, false);
  assert.strictEqual(missing.content, "");
  assert.strictEqual(missing.version, "");
  assert.deepStrictEqual(missing.history, []);

  /* Create on save, with the first save using the empty base version. */
  const created = await mod.saveGlobalInstructions("# 全局\n", "");
  assert.strictEqual(created.ok, true);
  assert.ok(/^[0-9a-f]{64}$/.test(created.version), "the save returns a content version");
  assert.strictEqual(fs.readFileSync(file, "utf8"), "# 全局\n");
  const firstRead = await mod.readGlobalInstructions();
  assert.strictEqual(firstRead.exists, true);
  assert.strictEqual(firstRead.content, "# 全局\n");
  assert.strictEqual(firstRead.version, created.version);

  /* A file changed behind the editor refuses the save and hands back the new
     snapshot; the next save with that version succeeds and backs up the file
     that was just replaced. */
  fs.writeFileSync(file, "# external\n", "utf8");
  const conflict = await mod.saveGlobalInstructions("# stale draft\n", created.version);
  assert.strictEqual(conflict.ok, false);
  assert.strictEqual(conflict.code, "conflict");
  assert.strictEqual(conflict.current.content, "# external\n");
  assert.strictEqual(fs.readFileSync(file, "utf8"), "# external\n", "a conflict writes nothing");
  assert.deepStrictEqual(conflict.history, [], "the conflict path does not create a backup");
  const merged = await mod.saveGlobalInstructions("# mine\n", conflict.current.version);
  assert.strictEqual(merged.ok, true);
  assert.strictEqual(fs.readFileSync(file, "utf8"), "# mine\n");
  assert.strictEqual(merged.history.length, 1, "the overwritten version is kept");
  const old = await mod.readInstructionHistory(merged.history[0].name);
  assert.strictEqual(old.ok, true);
  assert.strictEqual(old.content, "# external\n");

  /* Saving identical text is a no-op and adds no history entry. */
  const same = await mod.saveGlobalInstructions("# mine\n", merged.version);
  assert.strictEqual(same.ok, true);
  assert.strictEqual(same.version, merged.version);
  assert.strictEqual(same.history.length, merged.history.length, "an identical save does not grow history");

  /* A bad history name is rejected before touching the filesystem. */
  const badHistory = await mod.readInstructionHistory("../AGENTS.md");
  assert.strictEqual(badHistory.ok, false);
  assert.strictEqual(badHistory.code, "invalid");

  /* BOM and CRLF are preserved while the editor receives LF text. */
  const home2 = fs.mkdtempSync(path.join(os.tmpdir(), "wsr-instr-eol-"));
  process.env.DSH_HOME = home2;
  const file2 = path.join(home2, "AGENTS.md");
  fs.writeFileSync(file2, Buffer.from("\uFEFF# 标题\r\n正文\r\n", "utf8"));
  const eolRead = await mod.readGlobalInstructions();
  assert.strictEqual(eolRead.bom, true);
  assert.strictEqual(eolRead.eol, "crlf");
  assert.strictEqual(eolRead.content, "# 标题\n正文\n");
  const eolSave = await mod.saveGlobalInstructions("# 标题\n改过\n", eolRead.version);
  assert.strictEqual(eolSave.ok, true);
  const eolRaw = fs.readFileSync(file2, "utf8");
  assert.strictEqual(eolRaw, "\uFEFF# 标题\r\n改过\r\n");

  /* The save cap is a real 1 MiB limit; a too-large draft leaves the file. */
  const beforeHuge = fs.readFileSync(file2, "utf8");
  const huge = await mod.saveGlobalInstructions("x".repeat(1024 * 1024 + 1), eolSave.version);
  assert.strictEqual(huge.ok, false);
  assert.strictEqual(huge.code, "too-large");
  assert.strictEqual(fs.readFileSync(file2, "utf8"), beforeHuge);

  /* Route: read, save beyond the 16 KiB default body cap, conflict, and guards. */
  const beforeRoute = await mod.readGlobalInstructions();
  const readRes = response();
  await mod.handleInstructionsRequest(request({ action: "read" }), readRes);
  assert.strictEqual(readRes.state.status, 200);
  const readBody = JSON.parse(readRes.state.body);
  assert.strictEqual(readBody.ok, true);
  assert.ok(Array.isArray(readBody.history), "the read route returns history metadata");

  const bigContent = "y".repeat(100 * 1024);
  const saveRes = response();
  await mod.handleInstructionsRequest(request({ action: "save", content: bigContent, baseVersion: beforeRoute.version }), saveRes);
  assert.strictEqual(saveRes.state.status, 200, "the instructions route accepts bodies larger than 16 KiB");
  const saveBody = JSON.parse(saveRes.state.body);
  assert.strictEqual(saveBody.ok, true);
  assert.strictEqual(fs.readFileSync(file2, "utf8"), "\uFEFF" + bigContent, "the existing BOM survives a large save");

  const tooLargeRes = response();
  await mod.handleInstructionsRequest(request({
    action: "save",
    content: "x".repeat(1024 * 1024 + 1),
    baseVersion: saveBody.version,
  }), tooLargeRes);
  assert.strictEqual(tooLargeRes.state.status, 413, "the route reports an over-limit draft as 413");

  const staleRes = response();
  await mod.handleInstructionsRequest(request({ action: "save", content: "small", baseVersion: beforeRoute.version }), staleRes);
  assert.strictEqual(staleRes.state.status, 409);
  assert.strictEqual(JSON.parse(staleRes.state.body).code, "conflict");

  const badHistoryRes = response();
  await mod.handleInstructionsRequest(request({ action: "history", name: "../AGENTS.md" }), badHistoryRes);
  assert.strictEqual(badHistoryRes.state.status, 400);

  const unknownRes = response();
  await mod.handleInstructionsRequest(request({ action: "nope" }), unknownRes);
  assert.strictEqual(unknownRes.state.status, 400);

  const getRes = response();
  await mod.handleInstructionsRequest(request({}, "GET"), getRes);
  assert.strictEqual(getRes.state.status, 405);

  const foreignRes = response();
  await mod.handleInstructionsRequest(request({ action: "read" }, "POST", {
    host: "127.0.0.1:43120",
    origin: "http://foreign.example",
  }), foreignRes);
  assert.strictEqual(foreignRes.state.status, 403);

  /* History keeps the newest 20 overwrites and drops the rest. */
  const home3 = fs.mkdtempSync(path.join(os.tmpdir(), "wsr-instr-history-"));
  process.env.DSH_HOME = home3;
  let historyVersion = "";
  for (let i = 0; i < 22; i += 1) {
    const result = await mod.saveGlobalInstructions(`v${i}\n`, historyVersion);
    assert.strictEqual(result.ok, true, `save ${i} succeeds`);
    historyVersion = result.version;
  }
  const limited = await mod.readGlobalInstructions();
  assert.strictEqual(limited.content, "v21\n");
  assert.strictEqual(limited.history.length, 20, "history is capped at 20 entries");
  const retained = [];
  for (const entry of limited.history) {
    const item = await mod.readInstructionHistory(entry.name);
    assert.strictEqual(item.ok, true);
    retained.push(item.content);
  }
  assert.strictEqual(retained[0], "v20\n", "the newest backup is the version replaced last");
  assert.strictEqual(retained[retained.length - 1], "v1\n", "the oldest retained backup is the 20th newest");

  if (originalHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = originalHome;
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(home2, { recursive: true, force: true });
  fs.rmSync(home3, { recursive: true, force: true });
  console.log("instructions ok: global file, conflict, history cap, BOM/CRLF, size cap, route guards");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
