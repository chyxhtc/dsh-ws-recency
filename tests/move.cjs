#!/usr/bin/env node
/**
 * Host-side check for the workspace move: the log is parked in the trash, the
 * session is re-created with the target cwd, the workspace bookkeeping follows,
 * and a failed attach rolls the original log back into place.
 */
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const modulePath = pathToFileURL(path.join(__dirname, "..", "index.js")).href;

function fixture(root, options = {}) {
  const useEnvironments = options.environments === true;
  const oldCwd = path.join(root, "old-workspace");
  const targetCwd = path.join(root, "target-workspace");
  fs.mkdirSync(oldCwd, { recursive: true });
  fs.mkdirSync(targetCwd, { recursive: true });
  const sourceDir = path.join(root, "sessions", "old-project", "sid");
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.writeFileSync(path.join(sourceDir, "session.v4.jsonl.zstd"), "log");

  const events = [
    { type: "user/message", seq: 0, data: { message: { content: [{ type: "text", text: "hi" }] } } },
    { type: "assistant/message", seq: 1, data: { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheReadTokens: 0 }, message: { content: [{ type: "text", text: "hello" }] } } },
  ];

  const state = {
    header: { id: "sid", cwd: oldCwd, createdAt: 1234, version: 4 },
    appended: null,
    newDir: path.join(root, "sessions", "target-project", "sid"),
    detached: [],
    attached: [],
    attachFails: false,
    projcacheDeleted: false,
    stopped: false,
    stopPayloads: [],
  };

  const persistence = {
    stat: async () => ({ header: state.header, sizeBytes: 3, revision: "r1" }),
    locate: (meta) => ({ path: path.join(root, "sessions", meta.cwd === targetCwd ? "target-project" : "old-project", meta.id, "session.v4.jsonl.zstd") }),
    open: async () => ({ read: async () => ({ events }), close: async () => {} }),
    create: async (header) => {
      fs.mkdirSync(state.newDir, { recursive: true });
      return {
        append: async (batch) => { state.appended = batch; },
        flush: async () => {},
        close: async () => {},
        header,
      };
    },
  };

  const oldWorkspace = {
    id: "w-old",
    sessionIds: ["sid"],
    title: "old",
    detachSession: async (id) => {
      state.detached.push(id);
      oldWorkspace.sessionIds = oldWorkspace.sessionIds.filter((candidate) => candidate !== id);
    },
    attachSession: async (id) => {
      state.attached.push(id);
      if (!oldWorkspace.sessionIds.includes(id)) oldWorkspace.sessionIds.push(id);
    },
  };
  if (useEnvironments) oldWorkspace.defaultEnvironmentId = "env-old";
  else oldWorkspace.path = oldCwd;
  const targetWorkspace = {
    id: "w-target",
    sessionIds: [],
    title: "target",
    attachSession: async (id) => {
      if (state.attachFails) throw new Error("refused");
      /* DSH 0.4 ownership rule: attach refuses while another workspace accounts for the session. */
      if (useEnvironments && oldWorkspace.sessionIds.includes(id)) throw new Error("WorkspaceSessionOwnedError");
      state.attached.push(id);
      if (!targetWorkspace.sessionIds.includes(id)) targetWorkspace.sessionIds.push(id);
    },
  };
  if (useEnvironments) targetWorkspace.defaultEnvironmentId = "env-target";
  else targetWorkspace.path = targetCwd;
  const workspaces = [oldWorkspace, targetWorkspace];
  const environments = useEnvironments
    ? {
        get: (id) => ({
          resources: [{ kind: "dir", path: id === "env-old" ? oldCwd : targetCwd }],
        }),
        mainDirectory: (id) => (id === "env-old" ? oldCwd : targetCwd),
      }
    : undefined;

  const live = { header: { ...state.header } };
  const ctx = {
    sessionPersistence: persistence,
    /* An open session must opt in: most cases move a closed one. */
    sessions: { get: (id) => (id === "sid" && state.liveOpen === true ? live : undefined) },
    workspaceRegistry: {
      list: () => workspaces,
      indexHeader: async (header) => { live.header = header; },
      readSessionHeader: async () => live.header,
      ...(environments === undefined ? {} : { environments }),
    },
    parallel: async (event, payload) => {
      if (event !== "workspace/session-stop") return;
      state.stopped = true;
      state.stopPayloads.push(payload);
    },
    get: (name) => (name === "storageDomain"
      ? { get: () => ({ table: () => ({ delete: async () => { state.projcacheDeleted = true; } }) }) }
      : undefined),
    emit() {},
  };

  return { ctx, state, live, oldCwd, targetCwd, sourceDir, root, oldWorkspace, targetWorkspace };
}

(async () => {
  const mod = await import(modulePath);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wsr-move-"));
  process.env.DSH_HOME = root;

  /* ---------- success -------------------------------------------------- */
  {
    const f = fixture(path.join(root, "ok"));
    /* The rewritten header is what `stat` reports after the create. */
    const originalCreate = f.ctx.sessionPersistence.create;
    f.ctx.sessionPersistence.create = async (header) => {
      const handle = await originalCreate(header);
      f.state.header = header;
      return handle;
    };

    const result = await mod.moveSessionToWorkspace(f.ctx, "sid", "w-target");
    assert.strictEqual(result.ok, true, "the move reports success");
    assert.deepStrictEqual(f.state.appended, [
      { type: "user/message", seq: 0, data: { message: { content: [{ type: "text", text: "hi" }] } } },
      { type: "assistant/message", seq: 1, data: { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheReadTokens: 0 }, message: { content: [{ type: "text", text: "hello" }] } } },
    ], "every event is carried over");
    assert.strictEqual(f.state.stopped, true, "the session is stopped first");
    assert.deepStrictEqual(f.state.detached, ["sid"], "detached from the old workspace");
    assert.deepStrictEqual(f.state.attached, ["sid"], "attached to the target");
    assert.strictEqual(f.state.projcacheDeleted, true, "the projection cache is dropped");
    assert.strictEqual(fs.existsSync(f.sourceDir), false, "the old log directory is parked");
    assert.ok(fs.existsSync(result.backup), "the backup exists in the trash");
    assert.strictEqual(result.path, f.targetCwd);
  }

  /* ---------- DSH 0.4: environments replace workspace.path --------------- */
  {
    const f = fixture(path.join(root, "env"), { environments: true });
    const originalCreate = f.ctx.sessionPersistence.create;
    f.ctx.sessionPersistence.create = async (header) => {
      const handle = await originalCreate(header);
      f.state.header = header;
      return handle;
    };

    const result = await mod.moveSessionToWorkspace(f.ctx, "sid", "w-target");
    assert.strictEqual(result.ok, true, "the move works when a workspace has an environment instead of path");
    assert.strictEqual(result.path, f.targetCwd, "the environment's main directory is the target path");
    assert.deepStrictEqual(f.state.detached, ["sid"], "the old owner is detached before the attach");
    assert.deepStrictEqual(f.state.attached, ["sid"], "the target then accepts the session");
    assert.deepStrictEqual(f.oldWorkspace.sessionIds, [], "the old workspace no longer owns it");
    assert.deepStrictEqual(f.targetWorkspace.sessionIds, ["sid"], "the target workspace owns it");
    assert.ok(
      f.state.stopPayloads.every((payload) => Array.isArray(payload.sessionIds) && payload.sessionIds.includes("sid")),
      "session-stop carries the 0.4 list shape alongside the 0.3 id",
    );
  }

  /* ---------- an open session is refused, before anything moves -------- */
  {
    const f = fixture(path.join(root, "live"));
    f.state.liveOpen = true;
    const result = await mod.moveSessionToWorkspace(f.ctx, "sid", "w-target");
    assert.strictEqual(result.ok, false, "an open session is not moved");
    assert.strictEqual(result.code, "session-live", "the route can tell this case apart");
    assert.ok(String(result.error).indexOf("正开着") !== -1, result.error);
    assert.strictEqual(fs.existsSync(f.sourceDir), true, "the log is untouched");
    assert.strictEqual(f.state.stopped, false, "nothing was stopped for nothing");
    assert.deepStrictEqual(f.state.attached, [], "nothing was attached");
  }

  /* ---------- a stale in-memory header asks for a restart -------------- */
  {
    const f = fixture(path.join(root, "stale"));
    f.ctx.sessionPersistence.create = async (header) => {
      f.state.header = header;
      fs.mkdirSync(f.state.newDir, { recursive: true });
      return { append: async () => {}, flush: async () => {}, close: async () => {} };
    };
    f.ctx.workspaceRegistry.readSessionHeader = async () => ({ cwd: f.oldCwd });
    f.ctx.workspaceRegistry.indexHeader = async () => {};
    const result = await mod.moveSessionToWorkspace(f.ctx, "sid", "w-target");
    assert.strictEqual(result.ok, false);
    assert.ok(String(result.error).indexOf("restart") !== -1, result.error);
    assert.strictEqual(fs.existsSync(f.sourceDir), true, "nothing is left half moved");
  }

  /* ---------- a refused attach rolls the log back ---------------------- */
  {
    const f = fixture(path.join(root, "rollback"));
    f.state.attachFails = true;
    f.ctx.sessionPersistence.create = async (header) => {
      f.state.header = header;
      fs.mkdirSync(f.state.newDir, { recursive: true });
      return { append: async (batch) => { f.state.appended = batch; }, flush: async () => {}, close: async () => {} };
    };
    const result = await mod.moveSessionToWorkspace(f.ctx, "sid", "w-target");
    assert.strictEqual(result.ok, false, "a refused attach is reported");
    assert.ok(String(result.error).indexOf("refused") !== -1, result.error);
    assert.strictEqual(fs.existsSync(f.sourceDir), true, "the original log is back in place");
    assert.strictEqual(fs.existsSync(f.state.newDir), false, "the half-written log is removed");
  }

  /* ---------- input guards --------------------------------------------- */
  {
    const f = fixture(path.join(root, "guards"));
    assert.strictEqual((await mod.moveSessionToWorkspace(f.ctx, "sid", "nope")).ok, false);
    const same = await mod.moveSessionToWorkspace(f.ctx, "sid", f.oldCwd);
    assert.strictEqual(same.ok, true, "a session already in the target is repaired, not refused");
    assert.strictEqual(same.repaired, true);
    assert.deepStrictEqual(f.state.attached, ["sid"], "the repair attaches it to its own workspace");
  }

  /* ---------- adopting sessions that belong nowhere ------------------- */
  {
    const target = { id: "w", path: "D:\\proj", sessionIds: ["listed"], attachSession: async (id) => { target.sessionIds.push(id); } };
    const ctx = {
      sessionPersistence: {
        list: async () => [
          { header: { id: "orphan", cwd: "D:\\proj" } },
          { header: { id: "listed", cwd: "D:\\proj" } },
          { header: { id: "elsewhere", cwd: "D:\\other" } },
        ],
      },
      workspaceRegistry: { list: () => [target] },
    };
    const result = await mod.adoptOrphanSessions(ctx);
    assert.deepStrictEqual(result.adopted, ["orphan"], "only the unlisted matching session is adopted");
    assert.deepStrictEqual(target.sessionIds, ["listed", "orphan"]);
  }

  /* ---------- a stale membership is cleared ------------------------- */
  {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "wsr-dup-"));
    process.env.DSH_HOME = base;
    fs.mkdirSync(path.join(base, "storages"), { recursive: true });
    fs.writeFileSync(path.join(base, "storages", "workspace.json"), JSON.stringify({
      tables: { workspaces: { "w-old": { path: "D:\\old", sessionIds: ["sid"] }, "w-new": { path: "D:\\new", sessionIds: ["sid"] } } },
    }));
    const detached = [];
    const workspaces = [
      { id: "w-old", path: "D:\\old", sessionIds: [], detachSession: async (id) => { detached.push(id); } },
      { id: "w-new", path: "D:\\new", sessionIds: [], attachSession: async () => {} },
    ];
    const ctx = {
      sessionPersistence: { list: async () => [{ header: { id: "sid", cwd: "D:\\new" } }] },
      workspaceRegistry: { list: () => workspaces },
    };
    const result = await mod.adoptOrphanSessions(ctx);
    assert.deepStrictEqual(detached, ["sid"], "the workspace that no longer owns the cwd lets go");
    assert.strictEqual(result.cleaned, 1);
    fs.rmSync(base, { recursive: true, force: true });
    process.env.DSH_HOME = root;
  }

  fs.rmSync(root, { recursive: true, force: true });
  console.log("move ok: success path, rollback, guards");
})();
