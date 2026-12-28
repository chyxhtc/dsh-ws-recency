/**
 * Host half of dsh-ws-recency: the one part that needs the file system.
 *
 * Deleting a conversation is the only sidebar operation the Client cannot do on
 * its own: DSH only offers "archive" (a flag in `archivedSessionIds`), while the
 * log directory and the projection cache stay on disk forever. This module moves
 * a session into a trash folder instead of erasing it:
 *
 *   1. stop whatever the session is running (`workspace/session-stop`)
 *   2. drop the archive flag and the pin
 *   3. detach it from every workspace that lists it
 *   4. delete its projection-cache row
 *   5. move `<home>/sessions/<project>/<sessionId>` to
 *      `<home>/.trash/ws-recency/<sessionId>-<timestamp>`
 *   6. broadcast `api-session/removed` so the browser drops the row
 *
 * Nothing is erased irreversibly: the log directory is renamed, so restoring is
 * a move back. The route only answers loopback origins and only accepts POST.
 *
 * The same module owns the other kind of put-away: the Host's archive set. An
 * archived Session keeps its slot and its log but is hidden from every grouping
 * surface, so the trash panel lists it too and can unarchive it, delete it into
 * the trash above, or erase it for good.
 *
 * @module dsh-ws-recency
 */
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, stat as statPath, writeFile } from "node:fs/promises";
import zlib from "node:zlib";
import { dirname, join } from "node:path";

/** Cordis plugin name shown by the loader. */
export const name = "ws-recency";

/** Version marker reported by the health route. */
export const HOST_VERSION = "0.38.10";

/**
 * Exact routes the client half calls. Registered on the bare web server, so they
 * win over the SPA's fallback (which answers unknown POSTs with an empty 405).
 */
export const TRASH_SESSION_PATH = "/ws-recency/session-trash";
export const STATS_SESSION_PATH = "/ws-recency/session-stats";
export const HEALTH_PATH = "/ws-recency/health";
export const MOVE_SESSION_PATH = "/ws-recency/session-move";
export const ADOPT_SESSION_PATH = "/ws-recency/session-adopt";
export const TRASH_LIST_PATH = "/ws-recency/trash";
export const SEARCH_CONTENT_PATH = "/ws-recency/search";

export const HANDOFF_PATH = "/ws-recency/handoff";
export const INSTRUCTIONS_PATH = "/ws-recency/instructions";

const TRASH_SIDECAR = ".wsr-trash.json";

const STOP_SETTLE_MS = 500;
const MAX_BODY_BYTES = 16 * 1024;
const GLOBAL_INSTRUCTIONS_FILE = "AGENTS.md";
const INSTRUCTIONS_HISTORY_DIR = ".wsr/instructions-history";
const INSTRUCTIONS_HISTORY_LIMIT = 20;
const INSTRUCTIONS_MAX_BYTES = 1024 * 1024;
const INSTRUCTIONS_WARN_BYTES = 64 * 1024;
const INSTRUCTIONS_READ_LIMIT = 4 * 1024 * 1024;
/* JSON escaping can multiply a byte several times; keep a full 1 MiB draft acceptable. */
const INSTRUCTIONS_BODY_BYTES = INSTRUCTIONS_MAX_BYTES * 6 + 64 * 1024;
const RENAME_RETRY = 4;
const RENAME_GAP_MS = 150;

/** `?sessionId=` first, then the JSON body: a middleware may have consumed the body. */
function sessionIdFrom(req, body) {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    const fromQuery = url.searchParams.get("sessionId");
    if (typeof fromQuery === "string" && fromQuery.trim() !== "") return fromQuery.trim();
  } catch {
    /* fall through to the body */
  }
  return body !== null && body !== undefined && typeof body.sessionId === "string" ? body.sessionId.trim() : "";
}

/** Hostnames that are this machine, whatever port is in front of them. */
function isLoopbackHostname(hostname) {
  const name = String(hostname ?? "").toLowerCase().replace(/^\[|\]$/g, "");
  return name === "localhost" || name === "127.0.0.1" || name === "::1" || name.endsWith(".localhost");
}

/**
 * Whether a request comes from the app itself.
 *
 * The old rule demanded a loopback origin, which refused every page that reached
 * the app through a LAN address or a gateway - those pages are the app too, and
 * the user could not delete a session from them.
 *
 * What actually has to be stopped is a foreign page driving these destructive
 * routes at a local server (a browser will send its own origin). So the rule is
 * same-origin: the origin has to name the host the request was addressed to, as
 * seen either directly or through a proxy's forwarded headers. A request with no
 * origin comes from a non-browser client and is allowed, as before.
 */
function trustedOrigin(req) {
  const origin = req.headers.origin;
  if (origin === undefined || origin === null || origin === "") return true;
  let originHost = "";
  let originName = "";
  try {
    const parsed = new URL(String(origin));
    originHost = parsed.host.toLowerCase();
    originName = parsed.hostname.toLowerCase();
  } catch {
    return false;
  }
  const headers = req.headers ?? {};
  const candidates = [headers.host, headers["x-forwarded-host"]]
    .filter((value) => typeof value === "string" && value !== "")
    .flatMap((value) => String(value).split(","))
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value !== "");
  for (const candidate of candidates) {
    if (candidate === originHost) return true;
    const name = candidate.replace(/:\d+$/, "");
    if (name === originName) return true;
  }
  /* No host header at all: a non-browser client, judged by the old rule. */
  if (candidates.length === 0) return isLoopbackHostname(originName);
  /* Loopback to loopback stays allowed even if a proxy rewrote the host. */
  return isLoopbackHostname(originName) && candidates.some((value) => isLoopbackHostname(value.replace(/:\d+$/, "")));
}

async function readJsonBody(req, limit = MAX_BODY_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("request body too large");
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(body);
}

async function dshHome() {
  try {
    const module = await import("@deepseek-ai/dsh-home-paths");
    if (typeof module.resolveDshHome === "function") return module.resolveDshHome();
  } catch {
    /* fall through to the environment */
  }
  const fromEnv = process.env.DSH_HOME;
  if (typeof fromEnv === "string" && fromEnv !== "") return fromEnv;
  return join(process.env.USERPROFILE ?? process.env.HOME ?? ".", ".dsh");
}

/** Absolute path of a session's log file, or undefined when it cannot be located. */
function locateLog(ctx, meta) {
  const persistence = ctx.sessionPersistence;
  if (persistence !== undefined && typeof persistence.locate === "function") {
    try {
      const located = persistence.locate(meta);
      if (located !== undefined && located !== null && typeof located.path === "string" && located.path !== "") return located.path;
    } catch {
      /* fall back to the scan below */
    }
  }
  return undefined;
}

/** Rename with a short retry: Windows can hold a handle for a moment. */
async function moveWithRetry(source, target) {
  for (let attempt = 0; attempt < RENAME_RETRY; attempt += 1) {
    try {
      await rename(source, target);
      return true;
    } catch (error) {
      /* Only a momentary lock is worth retrying; "not there" means the move
         cannot happen at all, and treating it as success would leave the caller
         with an empty trash entry and no error. */
      if (error?.code === "ENOENT") return false;
      if (attempt === RENAME_RETRY - 1) throw error;
      await new Promise((resolve) => setTimeout(resolve, RENAME_GAP_MS));
    }
  }
  return false;
}

/** Move the session log directory into the trash; returns the new path. */
async function trashSessionLog(ctx, meta, trashRoot, sharedStamp) {
  const stamp = typeof sharedStamp === "string" && sharedStamp !== "" ? sharedStamp : new Date().toISOString().replace(/[:.]/g, "-");
  const target = join(trashRoot, `${meta.id}-${stamp}`);
  await mkdir(trashRoot, { recursive: true });

  const located = locateLog(ctx, meta);
  if (located !== undefined) {
    if (await moveWithRetry(dirname(located), target)) return target;
  }

  /* No `locate()` (older host): scan `<home>/sessions/<project>/<sessionId>`. */
  const home = await dshHome();
  const root = join(home, "sessions");
  let projects;
  try {
    projects = await readdir(root, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    try {
      if (await moveWithRetry(join(root, project.name, meta.id), target)) return target;
    } catch {
      /* not in this project directory */
    }
  }
  return undefined;
}

/** Stop the session, drop its bookkeeping, trash its logs, tell the browser. */
export async function trashSession(ctx, sessionId) {
  const live = typeof ctx.sessions?.get === "function" ? ctx.sessions.get(sessionId) : undefined;
  let meta;
  if (live !== undefined) {
    meta = live.header;
  } else {
    const stat = await ctx.sessionPersistence.stat(sessionId);
    if (stat === undefined) return { ok: false, error: "session not found" };
    meta = stat.header;
  }

  try {
    await ctx.parallel("workspace/session-stop", { sessionId, sessionIds: [sessionId] });
  } catch {
    /* stopping is best effort, exactly like "stop and archive" */
  }
  await new Promise((resolve) => setTimeout(resolve, STOP_SETTLE_MS));

  try { await ctx.workspaceRegistry.unpinSession(sessionId); } catch { /* not pinned */ }

  /* Keep the archive flag instead of clearing it. A trashed session whose log
     moved out of `sessions/` is invisible to the Host's listing, and the flag is
     the only state other plugins can read; dropping it is what made a deleted
     session look alive on boards that keep their own cache. The move below is
     undone with the flag when it fails, so the session returns to its place. */
  const wasArchived = archivedSessionIds(ctx).includes(sessionId);
  if (!wasArchived) {
    try { await ctx.workspaceRegistry.archiveSession(sessionId); } catch { /* an older Host may not offer it */ }
  }

  /* Same filtered-view trap as the move: the workspace's own sessionIds may
     already hide the id while the stored record still lists it. */
  const rawMembers = await rawWorkspaceMembership();
  for (const workspace of ctx.workspaceRegistry.list()) {
    const record = rawMembers === null ? undefined : rawMembers.get(workspace.id);
    const listed = record !== undefined
      ? record.sessionIds.includes(sessionId)
      : Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId);
    if (!listed) continue;
    try { await workspace.detachSession(sessionId); } catch { /* keep going */ }
  }

  try {
    const domain = ctx.get("storageDomain");
    const projcache = typeof domain?.get === "function" ? domain.get("session_projcache") : undefined;
    if (projcache !== undefined) await projcache.table("sessions").delete(sessionId);
  } catch {
    /* the cache is derived data: a miss only costs a cold read */
  }

  const home = await dshHome();
  const trashRoot = join(home, ".trash", "ws-recency");
  /* One stamp for the whole batch, so the group is visible in the folder name too. */
  const batchStamp = new Date().toISOString().replace(/[:.]/g, "-");
  const descendants = await descendantSessions(ctx, sessionId);
  const skipped = [];
  let moved;
  try {
    moved = await trashSessionLog(ctx, meta, trashRoot, batchStamp);
    if (moved === undefined) {
      /* Nothing was parked and nothing was lost: the session could not even be
         listed, so it may have been erased out of band. Roll the flag back. */
      if (!wasArchived) {
        try { await ctx.workspaceRegistry.unarchiveSession(sessionId); } catch { /* best effort */ }
      }
      return { ok: false, error: "the session's log is not on disk" };
    }
    /* Card facts are captured now, while the log is still on this machine:
       the list only has to read the sidecar afterwards. */
    const card = await trashEntryMetadata(moved);
    await writeTrashSidecar(moved, {
      sessionId: meta.id,
      cwd: typeof meta.cwd === "string" ? meta.cwd : null,
      reason: "delete",
      at: Date.now(),
      /* Restore has to know it owes the Host an unarchive. */
      archived: true,
      group: meta.id,
      groupSize: descendants.length + 1,
      parentSession: null,
      ...(card === null ? {} : { meta: card }),
    });

    /* The children go with it; a child that cannot be parked is reported, not
       silently dropped, because its log would then be the leftover this is meant
       to avoid. */
    for (const child of descendants) {
      try {
        try { await ctx.parallel("workspace/session-stop", { sessionId: child.id, sessionIds: [child.id] }); } catch { /* best effort */ }
        try { await ctx.workspaceRegistry.archiveSession(child.id); } catch { /* an older Host may not offer it */ }
        const childTrash = await trashSessionLog(ctx, child, trashRoot, batchStamp);
        if (childTrash === undefined) {
          skipped.push(child.id);
          continue;
        }
        const childCard = await trashEntryMetadata(childTrash);
        await writeTrashSidecar(childTrash, {
          sessionId: child.id,
          cwd: typeof child.cwd === "string" ? child.cwd : null,
          reason: "delete",
          at: Date.now(),
          archived: true,
          group: meta.id,
          groupSize: descendants.length + 1,
          parentSession: meta.id,
          ...(childCard === null ? {} : { meta: childCard }),
        });
      } catch (error) {
        skipped.push(child.id);
      }
    }
  } catch (error) {
    /* The flag would otherwise hide a session whose log never left the disk. */
    if (!wasArchived) {
      try { await ctx.workspaceRegistry.unarchiveSession(sessionId); } catch { /* best effort */ }
    }
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  ctx.emit("api-session/removed", sessionId);
  for (const child of descendants) ctx.emit("api-session/removed", child.id);
  return { ok: true, trash: moved, archivedKept: true, descendants: descendants.length, skipped };
}

/** POST { sessionId } -> move that session into the trash folder. */
export async function handleTrashRequest(ctx, req, res) {
  if ((req.method ?? "POST").toUpperCase() !== "POST") {
    sendJson(res, 405, { ok: false, error: "method not allowed" });
    return;
  }
  if (!trustedOrigin(req)) {
    sendJson(res, 403, { ok: false, error: "origin not trusted" });
    return;
  }
  try {
    const body = await readJsonBody(req);
    const sessionId = sessionIdFrom(req, body);
    if (sessionId === "") {
      sendJson(res, 400, { ok: false, error: "sessionId required" });
      return;
    }
    const result = await trashSession(ctx, sessionId);
    sendJson(res, result.ok ? 200 : 500, result);
  } catch (error) {
    sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

/* ------------------------------------------------------------------------- *
 * Token statistics
 *
 * The Client knows nothing about what a finished session cost, and a session may
 * be months old, so this reads the session's own log. Recorded usage is exact
 * (per assistant step: input / cache-read / output); the split between the agent
 * itself and each tool is an estimate over the recorded content, because a
 * prompt's tokens cannot be attributed to a single message - the whole context
 * is billed every step.
 *
 * The log is a sequence of independent Zstandard frames, one per append, and the
 * standard decoder stops after the first one. Splitting on the frame magic and
 * decoding each frame is what makes the whole transcript readable.
 * ------------------------------------------------------------------------- */

const STATS_CACHE_MS = 10 * 1000;
const statsCache = new Map();

/** Archived sessions keep their log, so their card facts never change: key by size. */
const archiveMetaCache = new Map();

/** bytes/4 per Latin character, ~1 token per CJK character. */
export function estimateTokens(text) {
  if (typeof text !== "string" || text === "") return 0;
  let cjk = 0;
  let other = 0;
  for (const character of text) {
    const code = character.codePointAt(0);
    if ((code >= 0x2e80 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0x3000 && code <= 0x303f) || (code >= 0xff00 && code <= 0xffef)) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk + other / 4);
}

/** Text of one content block / a whole content array, whatever shape it takes. */
function blockText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const block of content) {
    if (block === null || typeof block !== "object") continue;
    if (typeof block.text === "string") text += block.text;
    else if (typeof block.arguments === "string") text += block.arguments;
    else if (typeof block.content === "string") text += block.content;
  }
  return text;
}

/**
 * A one-line hint of what a tool call touched, for the amplified ranking.
 *
 * The argument text is the model's own JSON; the interesting field is the first
 * path/command/query it names, and a malformed or non-string argument simply
 * yields no hint.
 */
function toolDetail(args) {
  if (typeof args !== "string") return "";
  try {
    const parsed = JSON.parse(args);
    const value = parsed?.file_path ?? parsed?.path ?? parsed?.command ?? parsed?.pattern ?? parsed?.query ?? parsed?.url ?? parsed?.name;
    if (typeof value === "string" && value.trim() !== "") return value.trim().replace(/\s+/g, " ").slice(0, 80);
  } catch {
    /* not JSON: no hint */
  }
  return "";
}

/** First non-empty line, trimmed, for a user/system block's label. */
function snippetOf(text, limit = 80) {
  const line = String(text ?? "").split("\n")[0].trim().replace(/\s+/g, " ");
  return line.slice(0, limit);
}

/**
 * Aggregate one session's events into costs.
 *
 * Pure on purpose: the tests call it with hand-written events, and the route
 * calls it with the decoded log.
 */
export function aggregateSession(events) {
  const summary = {
    session: { id: "", title: "", cwd: "", createdAt: 0, lastAt: 0 },
    steps: 0,
    totals: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0 },
    estimate: { agent: { reasoning: 0, text: 0, user: 0, system: 0, total: 0 }, tools: [], toolsTotal: 0, grandTotal: 0 },
  };
  const tools = new Map();
  const callNames = new Map();
  /* Real per-step context, so the bill can be attributed back to the content
     that produced it instead of to the step that happened to be running. */
  const steps = [];
  /** Content blocks with the step before which they enter the prompt. */
  const blocks = [];
  /** Tool-call blocks by call id, so a result can extend its own call. */
  const callBlocks = new Map();
  /** Steps at which a compaction dropped the prefix; blocks stop being re-read. */
  const compactions = [];
  const toolOf = (name) => {
    const key = typeof name === "string" && name !== "" ? name : "unknown";
    let entry = tools.get(key);
    if (entry === undefined) {
      entry = { name: key, calls: 0, args: 0, results: 0, total: 0, share: 0 };
      tools.set(key, entry);
    }
    return entry;
  };

  for (const event of events) {
    if (event === null || typeof event !== "object") continue;
    const data = event.data ?? {};
    const eventType = typeof event.type === "string" ? event.type.toLowerCase() : "";
    /* Only a finished compaction rewrites the window. The same family also emits
       start/summary/prune events, and a prune does not reset the context, so
       counting every "compaction*" type would cut the curve at the wrong places. */
    if (eventType === "compaction/end") {
      compactions.push(steps.length);
    }
    if (typeof event.time === "number") {
      if (summary.session.createdAt === 0 || event.time < summary.session.createdAt) summary.session.createdAt = event.time;
      if (event.time > summary.session.lastAt) summary.session.lastAt = event.time;
    }
    switch (event.type) {
      case "session": {
        if (typeof event.id === "string") summary.session.id = event.id;
        if (typeof event.cwd === "string") summary.session.cwd = event.cwd;
        if (typeof event.createdAt === "number") summary.session.createdAt = event.createdAt;
        if (typeof data.createdAt === "number") summary.session.createdAt = data.createdAt;
        break;
      }
      case "session/title": {
        const title = typeof data === "string" ? data : data.title;
        if (typeof title === "string" && title !== "") summary.session.title = title;
        break;
      }
      case "assistant/message": {
        const usage = data.usage;
        if (usage !== null && typeof usage === "object") {
          summary.steps += 1;
          summary.totals.inputTokens += Number(usage.inputTokens) || 0;
          summary.totals.cacheReadTokens += Number(usage.cacheReadTokens) || 0;
          summary.totals.outputTokens += Number(usage.outputTokens) || 0;
          summary.totals.totalTokens += Number(usage.totalTokens) || 0;
          steps.push({
            input: Number(usage.inputTokens) || 0,
            cacheRead: Number(usage.cacheReadTokens) || 0,
            output: Number(usage.outputTokens) || 0,
          });
        }
        /* Whatever this reply said or requested enters the prompt of the next
           step. Reasoning is deliberately left out: providers usually do not
           resend it, so it would be counted as amplified when it never is. */
        const content = data.message !== null && data.message !== undefined ? data.message.content : undefined;
        for (const block of Array.isArray(content) ? content : []) {
          if (block === null || typeof block !== "object") continue;
          if (block.type === "reasoning") summary.estimate.agent.reasoning += estimateTokens(block.text);
          else if (block.type === "text") {
            const tokens = estimateTokens(block.text);
            summary.estimate.agent.text += tokens;
            if (tokens > 0) blocks.push({ kind: "agent", name: "agent", detail: snippetOf(block.text), tokens, entry: steps.length });
          } else if (block.type === "tool-call" && block.id !== undefined) callNames.set(String(block.id), block.name);
        }
        break;
      }
      case "tool/call": {
        const name = data.name;
        if (data.callId !== undefined) callNames.set(String(data.callId), name);
        const entry = toolOf(name);
        entry.calls += 1;
        const args = estimateTokens(data.arguments);
        entry.args += args;
        const block = {
          kind: "tool",
          name: typeof name === "string" && name !== "" ? name : "unknown",
          detail: toolDetail(data.arguments),
          tokens: args,
          args,
          results: 0,
          entry: steps.length,
        };
        blocks.push(block);
        if (data.callId !== undefined) callBlocks.set(String(data.callId), block);
        break;
      }
      case "tool/result": {
        const callId = String(data.toolCallId ?? data.message?.source?.callId ?? "");
        const name = callNames.get(callId);
        const entry = toolOf(name);
        const results = estimateTokens(blockText(data.message !== null && data.message !== undefined ? data.message.content : data.content));
        entry.results += results;
        const block = callBlocks.get(callId);
        if (block !== undefined) {
          block.results += results;
          block.tokens += results;
        } else if (results > 0) {
          blocks.push({ kind: "tool", name: typeof name === "string" && name !== "" ? name : "unknown", detail: "", tokens: results, args: 0, results, entry: steps.length });
        }
        break;
      }
      case "user/message": {
        const text = blockText(data.message !== null && data.message !== undefined ? data.message.content : data.content);
        const tokens = estimateTokens(text);
        summary.estimate.agent.user += tokens;
        if (tokens > 0) blocks.push({ kind: "user", name: "user", detail: snippetOf(text), tokens, entry: steps.length });
        break;
      }
      case "system/message": {
        const text = blockText(data.message !== null && data.message !== undefined ? data.message.content : data.content);
        const tokens = estimateTokens(text);
        summary.estimate.agent.system += tokens;
        if (tokens > 0) blocks.push({ kind: "system", name: "system", detail: snippetOf(text), tokens, entry: steps.length });
        break;
      }
      default:
        break;
    }
  }

  const agent = summary.estimate.agent;
  agent.total = agent.reasoning + agent.text + agent.user + agent.system;
  const list = [...tools.values()].sort((a, b) => (b.args + b.results) - (a.args + a.results));
  for (const entry of list) entry.total = entry.args + entry.results;
  summary.estimate.tools = list;
  summary.estimate.toolsTotal = list.reduce((sum, entry) => sum + entry.total, 0);
  summary.estimate.grandTotal = agent.total + summary.estimate.toolsTotal;
  const grand = summary.estimate.grandTotal;
  if (grand > 0) {
    for (const entry of list) entry.share = entry.total / grand;
    summary.estimate.agent.share = agent.total / grand;
  }

  /* -------------------------------------------------------------------------
   * Amplified cost: the bill is `sum(context per step)`, so a block that enters
   * early is paid for again on every later step. Its share of the bill is
   * `tokens x remaining steps`, not the tokens it showed at the moment it
   * appeared. That is what makes "top steps" useless and "top content" useful.
   * ----------------------------------------------------------------------- */
  const totalSteps = steps.length;
  const bill = steps.reduce((sum, step) => sum + step.input + step.cacheRead, 0);
  const limitFor = (entry) => {
    let limit = totalSteps;
    /* Conservative: a compaction recorded before step k replaces everything up
       to k, so a block that entered at k is not re-read afterwards either. */
    for (const at of compactions) if (at >= entry && at < limit) limit = at;
    return limit;
  };
  const byKind = new Map();
  const addKind = (kind, tokens, remaining) => {
    let entry = byKind.get(kind);
    if (entry === undefined) {
      entry = { kind, tokens: 0, amplified: 0 };
      byKind.set(kind, entry);
    }
    entry.tokens += tokens;
    entry.amplified += tokens * remaining;
  };
  for (const block of blocks) {
    const limit = limitFor(block.entry);
    block.remaining = Math.max(0, limit - block.entry);
    block.amplified = block.tokens * block.remaining;
    if (block.kind === "tool") {
      addKind("results", block.results, block.remaining);
      addKind("args", block.args, block.remaining);
    } else {
      addKind(block.kind, block.tokens, block.remaining);
    }
  }
  const attributed = [...byKind.values()].reduce((sum, entry) => sum + entry.amplified, 0);
  /* The same file read twice shows up as two entries, so a per-target total
     answers "what content is actually costing me" better than a per-read list
     does. Only repeats are interesting here: a single big read is already in
     the ranking below. */
  const byTarget = new Map();
  for (const block of blocks) {
    if (!(block.amplified > 0)) continue;
    const detail = typeof block.detail === "string" ? block.detail.trim() : "";
    if (detail === "") continue;
    const key = block.kind + "\u0000" + block.name + "\u0000" + detail;
    let entry = byTarget.get(key);
    if (entry === undefined) {
      entry = { kind: block.kind, name: block.name, detail, count: 0, tokens: 0, amplified: 0 };
      byTarget.set(key, entry);
    }
    entry.count += 1;
    entry.tokens += block.tokens;
    entry.amplified += block.amplified;
  }
  const repeated = [...byTarget.values()]
    .filter((entry) => entry.count > 1)
    .sort((a, b) => b.amplified - a.amplified)
    .slice(0, 10)
    .map((entry) => ({
      ...entry,
      share: bill > 0 ? entry.amplified / bill : 0,
      saving: Math.round(entry.amplified * 0.8),
    }));

  const ranked = blocks
    .filter((block) => block.amplified > 0)
    .sort((a, b) => b.amplified - a.amplified)
    .slice(0, 15)
    .map((block) => ({
      kind: block.kind,
      name: block.name,
      detail: block.detail,
      entry: block.entry + 1,
      remaining: block.remaining,
      tokens: block.tokens,
      args: block.args || 0,
      results: block.results || 0,
      amplified: block.amplified,
      share: bill > 0 ? block.amplified / bill : 0,
      saving: Math.round(block.amplified * 0.8),
    }));

  /* Downsample the context curve: at most 96 points keeps the panel cheap. */
  const series = [];
  if (totalSteps > 0) {
    const buckets = Math.min(96, totalSteps);
    const size = Math.ceil(totalSteps / buckets);
    for (let start = 0; start < totalSteps; start += size) {
      const end = Math.min(totalSteps, start + size);
      let sum = 0;
      for (let index = start; index < end; index += 1) sum += steps[index].input + steps[index].cacheRead;
      /* What entered during this bucket: the biggest block that first appears
         between these steps. The panel says "step 58 grew 33K" - this is the
         content behind that number. The host is the only side that sees every
         block (the payload carries the top 15), so the attribution is done here
         and each curve point only carries one small label. */
      let entered = null;
      for (const block of blocks) {
        if (block.entry < start || block.entry >= end) continue;
        if (entered === null || block.tokens > entered.tokens) entered = block;
      }
      series.push({
        step: start + 1,
        context: Math.round(sum / (end - start)),
        entered: entered === null
          ? null
          : {
            kind: entered.kind,
            name: entered.name,
            detail: typeof entered.detail === "string" ? entered.detail.slice(0, 80) : "",
            tokens: entered.tokens,
          },
      });
    }
  }
  summary.amplified = {
    bill,
    attributed,
    share: bill > 0 ? attributed / bill : 0,
    steps: totalSteps,
    series,
    /* Steps after which the window was rewritten. The curve restarts there, so the
       client reads each segment on its own instead of comparing across a rewrite. */
    compactions: [...compactions],
    repeated,
    blocks: ranked,
    byKind: [...byKind.values()]
      .map((entry) => ({ ...entry, share: bill > 0 ? entry.amplified / bill : 0 }))
      .sort((a, b) => b.amplified - a.amplified),
  };
  return summary;
}

/**
 * Read a session's events through the host's own persistence seam.
 *
 * Decoding the log by hand looked simpler, but it is a chain of independent
 * Zstandard frames, and the host's Node build is not guaranteed to ship a zstd
 * decoder. The persistence service owns both concerns (it carries its own frame
 * decoder), so ask it instead of touching the file.
 */
async function readSessionEvents(ctx, sessionId) {
  const handle = await ctx.sessionPersistence.open(sessionId, "read");
  const all = [];
  try {
    /* Page through in slices: one huge read holds the whole transcript plus its
       parse alive at the same time, which is a lot for a months-old session. */
    let offset = 0;
    const page = 5000;
    for (;;) {
      const slice = await handle.read(offset, page);
      const events = slice !== null && slice !== undefined && Array.isArray(slice.events) ? slice.events : [];
      for (const event of events) all.push(event);
      if (events.length < page) break;
      offset += events.length;
      if (offset >= 400000) break;
    }
  } finally {
    try {
      if (typeof handle.close === "function") await handle.close();
    } catch {
      /* closing is best effort */
    }
  }
  return all;
}

/* ------------------------------------------------------------------------- *
 * Session content search
 *
 * Literal search over what was actually said: the user's prompts and the
 * assistant's text blocks. Each session keeps a small cache of that text keyed
 * by the log's size+revision, so a query only decodes sessions that changed;
 * it stops when its time budget is spent and reports how many are still
 * pending, which is what the panel shows as "still indexing".
 * ------------------------------------------------------------------------- */

const SEARCH_INDEX_VERSION = 4;
/** Longer messages are cut for the cache: snippets never need the tail. */
const SEARCH_MESSAGE_CAP = 200000;
const SEARCH_PER_SESSION = 3;
const SEARCH_TOTAL_CAP = 60;
const SEARCH_BUDGET_MS = 6000;
const SEARCH_NEW_PER_QUERY = 8;

/** Same normalisation on both sides of a cwd comparison. */
function normalizedPath(value) {
  return typeof value === "string" ? value.replace(/[\\/]+$/, "").toLowerCase() : "";
}

/**
 * Directories a workspace owns.
 *
 * DSH 0.3 puts the single directory on `workspace.path`; DSH 0.4 (workspace
 * storage v3) removes it and gives the workspace an environment whose
 * resources list its directories (`defaultEnvironmentId` names that
 * environment). Read both shapes, so one plugin serves either Host.
 */
function workspaceDirectories(ctx, workspace) {
  const directories = [];
  if (workspace === null || workspace === undefined) return directories;
  const environmentId = typeof workspace.defaultEnvironmentId === "string" ? workspace.defaultEnvironmentId : "";
  const environments = ctx !== null && ctx !== undefined && ctx.workspaceRegistry !== undefined && ctx.workspaceRegistry !== null
    ? ctx.workspaceRegistry.environments
    : undefined;
  if (environmentId !== "" && environments !== undefined && environments !== null && typeof environments.get === "function") {
    try {
      const environment = environments.get(environmentId);
      const resources = environment !== null && environment !== undefined && Array.isArray(environment.resources) ? environment.resources : [];
      for (const resource of resources) {
        if (resource !== null && resource !== undefined && resource.kind === "dir" && typeof resource.path === "string" && resource.path !== "") {
          directories.push(resource.path);
        }
      }
    } catch {
      /* an unreadable environment falls through to the 0.3 fields */
    }
  }
  if (directories.length === 0) {
    if (typeof workspace.path === "string" && workspace.path !== "") directories.push(workspace.path);
    else if (typeof workspace.cwd === "string" && workspace.cwd !== "") directories.push(workspace.cwd);
  }
  return directories;
}

/** The directory a moved session or new conversation starts in. */
function workspaceMainDirectory(ctx, workspace) {
  if (workspace === null || workspace === undefined) return "";
  const environmentId = typeof workspace.defaultEnvironmentId === "string" ? workspace.defaultEnvironmentId : "";
  const environments = ctx !== null && ctx !== undefined && ctx.workspaceRegistry !== undefined && ctx.workspaceRegistry !== null
    ? ctx.workspaceRegistry.environments
    : undefined;
  if (environmentId !== "" && environments !== undefined && environments !== null && typeof environments.mainDirectory === "function") {
    try {
      const directory = environments.mainDirectory(environmentId);
      if (typeof directory === "string" && directory !== "") return directory;
    } catch {
      /* fall through */
    }
  }
  if (typeof workspace.path === "string" && workspace.path !== "") return workspace.path;
  return typeof workspace.cwd === "string" ? workspace.cwd : "";
}

/** The first workspace that owns the given directory, across its resources. */
function workspaceByDirectory(ctx, workspaces, directory) {
  if (typeof directory !== "string" || directory === "") return undefined;
  const wanted = normalizedPath(directory);
  for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
    if (workspaceDirectories(ctx, workspace).some((candidate) => normalizedPath(candidate) === wanted)) return workspace;
  }
  return undefined;
}

/** DSH 0.4+: workspaces own an environment (possibly several directories). */
function workspacesHaveEnvironments(ctx) {
  return ctx !== null && ctx !== undefined && ctx.workspaceRegistry !== undefined && ctx.workspaceRegistry !== null
    && ctx.workspaceRegistry.environments !== undefined && ctx.workspaceRegistry.environments !== null;
}

async function searchIndexDirectory() {
  return join(await dshHome(), ".wsr", "search");
}

function searchCacheKey(stat) {
  const size = Number(stat !== null && stat !== undefined ? stat.sizeBytes : 0) || 0;
  const revision = stat !== null && stat !== undefined && stat.revision !== undefined && stat.revision !== null ? String(stat.revision) : "";
  return `${size}:${revision}`;
}

/** The cached text of one session, or null when it is missing or stale. */
async function readSearchCache(directory, sessionId) {
  try {
    const raw = await readFile(join(directory, `${sessionId}.json`), "utf8");
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object") return null;
    if (parsed.v !== SEARCH_INDEX_VERSION || typeof parsed.key !== "string" || !Array.isArray(parsed.messages)) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function writeSearchCache(directory, sessionId, payload) {
  try {
    await mkdir(directory, { recursive: true });
    const target = join(directory, `${sessionId}.json`);
    const temporary = `${target}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(payload), "utf8");
    await rename(temporary, target);
  } catch {
    /* the cache is best effort: a failed write only costs a re-decode */
  }
}

/**
 * The prose of one message.
 *
 * Deliberately narrower than `blockText`: reasoning and tool-call arguments are
 * not conversation text, and indexing them would make the search hit things the
 * user never read.
 */
function conversationText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (block === null || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("\n");
}

/**
 * One session's searchable transcript.
 *
 * Turns come from `data.turn` when the event carries it and from the running
 * `turn/start` count otherwise, so a hit can name the turn the chat view uses
 * for its own anchors.
 */
function extractSearchMessages(events) {
  const messages = [];
  let turn = 0;
  for (const event of events) {
    if (event === null || typeof event !== "object") continue;
    if (event.type === "turn/start") {
      turn += 1;
      continue;
    }
    if (event.type !== "user/message" && event.type !== "assistant/message") continue;
    const data = event.data ?? {};
    const content = data.message !== null && data.message !== undefined ? data.message.content : data.content;
    let text = conversationText(content).trim();
    if (text === "") continue;
    if (text.length > SEARCH_MESSAGE_CAP) text = text.slice(0, SEARCH_MESSAGE_CAP);
    const declared = Number(data.turn);
    const declaredStep = Number(data.step);
    messages.push({
      turn: Number.isSafeInteger(declared) ? declared : turn,
      /* Assistant messages carry their step inside the turn; user messages do not
         (they arrive before the turn's steps), so the step stays null there. */
      step: Number.isSafeInteger(declaredStep) ? declaredStep : null,
      seq: Number.isSafeInteger(Number(event.seq)) ? Number(event.seq) : 0,
      at: Number.isFinite(Number(event.time)) ? Number(event.time) : 0,
      role: event.type === "user/message" ? "user" : "assistant",
      text,
    });
  }
  return messages;
}

/**
 * The session's own title, read from the events already in hand.
 *
 * A session writes the title twice: a fallback that is just the first prompt's
 * prefix, then the real one from the title provider. The first one is not the
 * name shown in the sidebar, so the provider title wins and the fallback is only
 * used when the provider never answered.
 */
function titleFromEvents(events) {
  let provider = "";
  let fallback = "";
  let firstPrompt = "";
  for (const event of events) {
    if (event === null || typeof event !== "object") continue;
    if (event.type === "session/title") {
      const raw = typeof event.data === "string" ? event.data : event.data?.title;
      const value = typeof raw === "string" ? raw.trim() : "";
      if (value === "") continue;
      if (event.data?.source?.kind === "fallback") fallback = value;
      else provider = value;
      continue;
    }
    if (firstPrompt === "" && event.type === "user/message") {
      const text = conversationText(event.data?.message?.content ?? event.data?.content).trim();
      const first = text.split("\n")[0].trim();
      if (first !== "") firstPrompt = first.slice(0, 120);
    }
  }
  if (provider !== "") return provider;
  if (fallback !== "") return fallback;
  return firstPrompt;
}

/**
 * Fragments of the message to find again in the rendered transcript.
 *
 * The conversation view exposes no per-turn DOM anchor, so a jump locates what
 * to scroll to by its text - and the log's text is markdown while the DOM's is
 * not. `**bold**`, backticks, table pipes and heading marks all disappear when
 * the message renders, so the raw window would never match. Several candidates
 * are returned because a match can sit inside bold, inside a table cell, or at
 * the start of a line the renderer rewrites.
 */
function searchSeeks(text, needle) {
  const stripped = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^\s{0,6}#{1,6}\s+/gm, "")
    .replace(/^\s{0,6}>\s?/gm, "")
    .replace(/^\s{0,6}(?:[-*+]|\d+\.)\s+/gm, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/\|/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const index = needle === "" ? -1 : stripped.toLowerCase().indexOf(needle);
  const out = [];
  const push = (from) => {
    const body = stripped.slice(Math.max(0, from), Math.max(0, from) + 70).trim();
    if (body.length >= 8 && out.indexOf(body) === -1) out.push(body);
  };
  if (index >= 0) {
    push(index);
    push(index - 30);
  }
  push(0);
  return out.slice(0, 3);
}

/**
 * A window of the message around the match.
 *
 * Jumping into a long session makes the chat mount a large page of history, and
 * that is slow; the panel can show the neighbourhood of a hit on its own. The
 * window is collapsed to single spaces and capped because it crosses the IPC
 * boundary for every hit.
 */
function searchContext(text, needle, radius) {
  const span = Number.isFinite(radius) ? radius : 420;
  /* Only spaces and tabs collapse: the line breaks carry the structure, and a
     collapsed paragraph is much harder to read than a long one. */
  const flat = text
    .replace(/\r/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n");
  const index = needle === "" ? -1 : flat.toLowerCase().indexOf(needle);
  if (index < 0) return flat.slice(0, span * 2).trim();
  const from = Math.max(0, index - span);
  const to = Math.min(flat.length, index + needle.length + span);
  const head = from > 0 ? "\u2026" : "";
  const tail = to < flat.length ? "\u2026" : "";
  return head + flat.slice(from, to).trim() + tail;
}

function searchSnippet(text, needle) {
  const haystack = text.toLowerCase();
  const index = needle === "" ? -1 : haystack.indexOf(needle);
  if (index < 0) return { snippet: text.slice(0, 160), lead: true, tail: text.length > 160 };
  const start = Math.max(0, index - 60);
  const end = Math.min(text.length, index + needle.length + 120);
  const body = text.slice(start, end).replace(/\s+/g, " ").trim();
  return { snippet: body, lead: start > 0, tail: end < text.length };
}

/**
 * Search every session's transcript.
 *
 * `terms` are the whitespace-separated pieces of the query; all of them have to
 * appear in the same message, so a two-word query narrows instead of widening.
 */
/**
 * Turn a typed query into groups of alternatives plus filters.
 *
 * Plain words are ANDed, `or` (or `|`) joins alternatives inside one group, a
 * quoted phrase stays whole, a leading `-` excludes, and `ws:` / `in:` / `role:`
 * narrow the sessions rather than the text. Parsing lives on the host because
 * that is where the transcript is matched; the client only shows the result.
 */
function parseSearchQuery(raw) {
  const filters = { workspace: "", session: "", role: "" };
  const groups = [[]];
  const exclude = [];
  const positive = [];
  const tokens = String(raw ?? "").match(/"[^"]*"|\S+/g) || [];
  let joinNext = false;
  const closeGroup = () => {
    if (groups[groups.length - 1].length > 0) groups.push([]);
  };
  for (const token of tokens) {
    const quoted = token.length > 1 && token.startsWith('"') && token.endsWith('"');
    const text = quoted ? token.slice(1, -1) : token;
    if (text === "") continue;
    const lower = text.toLowerCase();
    const filter = lower.match(/^(ws|in|role|工作区|会话|角色):(.*)$/);
    if (filter !== null && filter[2] !== "") {
      const value = filter[2];
      if (filter[1] === "ws" || filter[1] === "工作区") filters.workspace = value.toLowerCase();
      else if (filter[1] === "in" || filter[1] === "会话") filters.session = value.toLowerCase();
      else filters.role = value.toLowerCase();
      continue;
    }
    if (!quoted && (lower === "or" || text === "|")) {
      /* Reopen the group the previous term closed: `a or b` is one
         requirement satisfied by either, not two requirements. */
      if (groups.length > 0 && groups[groups.length - 1].length === 0) groups.pop();
      joinNext = true;
      continue;
    }
    if (!quoted && text.length > 1 && text.startsWith("-")) {
      exclude.push(text.slice(1).toLowerCase());
      continue;
    }
    const term = text.toLowerCase();
    groups[groups.length - 1].push(term);
    if (positive.indexOf(term) === -1) positive.push(term);
    if (!joinNext) closeGroup();
    joinNext = false;
  }
  const cleaned = groups.filter((group) => group.length > 0);
  return { groups: cleaned, filters, exclude, terms: positive };
}

/** Whether a message satisfies the parsed query. */
function matchesQuery(parsed, haystack) {
  for (const group of parsed.groups) {
    if (!group.some((term) => haystack.indexOf(term) !== -1)) return false;
  }
  for (const term of parsed.exclude) {
    if (haystack.indexOf(term) !== -1) return false;
  }
  return true;
}

/**
 * The local calendar day a `YYYY-MM-DD` value names.
 *
 * The Host runs on the user's own machine, so "that day" is the machine's day;
 * building the bounds with the local Date keeps DST-shaped days honest. Anything
 * that is not a complete date is not a filter at all.
 */
function searchDayWindow(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const parts = text.split("-").map(Number);
  const start = new Date(parts[0], parts[1] - 1, parts[2]).getTime();
  const end = new Date(parts[0], parts[1] - 1, parts[2] + 1).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  /* 2026-02-31 would otherwise roll into March and silently search the wrong day. */
  const probe = new Date(start);
  if (probe.getFullYear() !== parts[0] || probe.getMonth() !== parts[1] - 1 || probe.getDate() !== parts[2]) return null;
  return { start, end };
}

/** Role filter, shared by the hit loop and the day listing. */
function roleMatches(filter, role) {
  if (filter === "") return true;
  const actual = String(role || "").toLowerCase();
  const userish = filter === "user" || filter === "me" || filter === "我";
  const agentish = filter === "assistant" || filter === "agent" || filter === "助手";
  if (userish && actual !== "user") return false;
  if (agentish && actual === "user") return false;
  return true;
}

export async function searchSessions(ctx, query, options = {}) {
  const started = Date.now();
  const parsed = parseSearchQuery(query);
  /* A control and a typed filter can both say something; the control wins because
     it is the one on screen. */
  if (typeof options.workspace === "string" && options.workspace.trim() !== "") parsed.filters.workspace = options.workspace.trim().toLowerCase();
  if (typeof options.session === "string" && options.session.trim() !== "") parsed.filters.session = options.session.trim().toLowerCase();
  if (typeof options.role === "string" && options.role.trim() !== "") parsed.filters.role = options.role.trim().toLowerCase();
  const terms = parsed.terms;
  const hasFilter = parsed.filters.workspace !== "" || parsed.filters.session !== ""
    || parsed.filters.role !== "";
  /* A day on its own is a question: "which sessions did I talk in that day?". */
  const dayWindow = searchDayWindow(options.date);
  const dateOnly = dayWindow !== null && parsed.terms.length === 0 && parsed.groups.length === 0;
  if (terms.length === 0 && parsed.groups.length === 0 && !hasFilter && dayWindow === null) {
    return { ok: true, query: "", terms: [], hits: [], scanned: 0, total: 0, pending: 0, took: 0 };
  }

  const directory = await searchIndexDirectory();
  const workspaces = typeof ctx.workspaceRegistry?.list === "function" ? ctx.workspaceRegistry.list() : [];
  const workspaceByPath = new Map();
  for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
    const name = typeof workspace.name === "string" ? workspace.name : workspace.title || "";
    for (const directory of workspaceDirectories(ctx, workspace)) {
      const path = normalizedPath(directory);
      if (path !== "") workspaceByPath.set(path, name);
    }
  }

  let snapshots = [];
  try {
    snapshots = await ctx.sessionPersistence.list();
  } catch {
    snapshots = [];
  }
  const sessions = [];
  for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
    const header = snapshot?.header;
    if (header === null || header === undefined || typeof header.id !== "string") continue;
    sessions.push({ id: header.id, header, sizeBytes: Number(snapshot.sizeBytes) || 0, updatedAt: Number(header.updatedAt ?? header.createdAt ?? 0) });
  }
  sessions.sort((a, b) => b.updatedAt - a.updatedAt);

  /* No words, but a filter: the question is "which session was that?", so the
     answer is sessions, not messages. Listing them needs no transcript work. */
  if (parsed.terms.length === 0 && parsed.groups.length === 0 && dayWindow === null) {
    const matchedSessions = [];
    for (const session of sessions) {
      const cwd = normalizedPath(session.header.cwd);
      if (parsed.filters.workspace !== "") {
        const name = String(workspaceByPath.get(cwd) ?? "").toLowerCase();
        if (name.indexOf(parsed.filters.workspace) === -1) continue;
      }
      if (parsed.filters.session !== "") {
        const headerTitle = typeof session.header.title === "string" ? session.header.title.toLowerCase() : "";
        if (headerTitle.indexOf(parsed.filters.session) === -1) continue;
      }
      matchedSessions.push({
        sessionId: session.id,
        title: typeof session.header.title === "string" ? session.header.title : "",
        workspace: workspaceByPath.get(cwd) ?? "",
        cwd: typeof session.header.cwd === "string" ? session.header.cwd : "",
        at: session.updatedAt,
        sizeBytes: session.sizeBytes,
      });
      if (matchedSessions.length >= SEARCH_TOTAL_CAP) break;
    }
    return {
      ok: true,
      query: "",
      terms: [],
      hits: [],
      sessions: matchedSessions,
      scanned: sessions.length,
      total: sessions.length,
      pending: 0,
      took: Date.now() - started,
    };
  }

  const refresh = options.refresh === true;
  const hits = [];
  const daySessions = [];
  let scanned = 0;
  let pending = 0;
  let decoded = 0;

  for (const session of sessions) {
    if (hits.length >= SEARCH_TOTAL_CAP) break;
    scanned += 1;
    let stat = null;
    try {
      stat = await ctx.sessionPersistence.stat(session.id);
    } catch {
      stat = null;
    }
    const key = searchCacheKey(stat);
    let cached = refresh ? null : await readSearchCache(directory, session.id);
    if (cached !== null && cached.key !== key) cached = null;
    if (cached === null) {
      if (decoded >= SEARCH_NEW_PER_QUERY || Date.now() - started > SEARCH_BUDGET_MS) {
        pending += 1;
        continue;
      }
      decoded += 1;
      let messages = [];
      let title = "";
      try {
        const events = await readSessionEvents(ctx, session.id);
        messages = extractSearchMessages(events);
        title = titleFromEvents(events);
      } catch {
        messages = [];
      }
      await writeSearchCache(directory, session.id, { v: SEARCH_INDEX_VERSION, key, messages, title });
      cached = { key, messages, title };
    }

    /* Filters narrow the sessions, so a filtered-out one costs nothing beyond
       the snapshot it was listed in. */
    if (parsed.filters.workspace !== "") {
      const cwd = normalizedPath(session.header.cwd);
      const name = String(workspaceByPath.get(cwd) ?? "").toLowerCase();
      if (name.indexOf(parsed.filters.workspace) === -1) continue;
    }
    if (parsed.filters.session !== "") {
      const headerTitle = typeof session.header.title === "string" ? session.header.title : "";
      const cachedTitle = typeof cached.title === "string" ? cached.title : "";
      const title = (headerTitle + " " + cachedTitle).toLowerCase();
      if (title.indexOf(parsed.filters.session) === -1) continue;
    }
    /* Day-only question: answer with sessions and how much was said in them,
       not with message hits. The panel lists one row per session. */
    if (dateOnly) {
      let count = 0;
      let lastAt = 0;
      let dayTurns = 0;
      for (const message of cached.messages) {
        if (message === null || typeof message !== "object") continue;
        const at = Number(message.at) || 0;
        if (at < dayWindow.start || at >= dayWindow.end) continue;
        if (!roleMatches(parsed.filters.role, message.role)) continue;
        count += 1;
        if (at > lastAt) lastAt = at;
        if (Number(message.turn) > dayTurns) dayTurns = Number(message.turn);
      }
      if (count === 0) continue;
      const dayCwd = normalizedPath(session.header.cwd);
      const dayHeaderTitle = typeof session.header.title === "string" ? session.header.title.trim() : "";
      const dayCachedTitle = typeof cached.title === "string" ? cached.title.trim() : "";
      daySessions.push({
        sessionId: session.id,
        title: dayHeaderTitle !== "" ? dayHeaderTitle : (dayCachedTitle !== "" ? dayCachedTitle : titleFromMessages(cached.messages, session.id)),
        workspace: workspaceByPath.get(dayCwd) ?? "",
        cwd: typeof session.header.cwd === "string" ? session.header.cwd : "",
        at: lastAt,
        count,
        turns: dayTurns,
        sessionAt: session.updatedAt,
      });
      continue;
    }

    scanned += 0;
    let found = 0;
    /* How far down the transcript the last turn sits: the client uses it to jump
       to an approximate scroll position before it looks for the text. */
    let maxTurn = 0;
    for (const message of cached.messages) {
      if (message !== null && typeof message === "object" && Number.isFinite(Number(message.turn))) {
        if (Number(message.turn) > maxTurn) maxTurn = Number(message.turn);
      }
    }
    for (const message of cached.messages) {
      if (message === null || typeof message !== "object" || typeof message.text !== "string") continue;
      const messageAt = Number(message.at) || 0;
      if (dayWindow !== null && (messageAt < dayWindow.start || messageAt >= dayWindow.end)) continue;
      const haystack = message.text.toLowerCase();
      if (!matchesQuery(parsed, haystack)) continue;
      if (!roleMatches(parsed.filters.role, message.role)) continue;
      const needle = terms.length > 0 ? terms[0] : "";
      const { snippet, lead, tail } = searchSnippet(message.text, needle);
      const seeks = searchSeeks(message.text, needle);
      const context = searchContext(message.text, needle);
      const headerTitle = typeof session.header.title === "string" ? session.header.title.trim() : "";
      const cachedTitle = typeof cached.title === "string" ? cached.title.trim() : "";
      const cwd = normalizedPath(session.header.cwd);
      hits.push({
        sessionId: session.id,
        title: headerTitle !== "" ? headerTitle : (cachedTitle !== "" ? cachedTitle : titleFromMessages(cached.messages, session.id)),
        workspace: workspaceByPath.get(cwd) ?? "",
        cwd: typeof session.header.cwd === "string" ? session.header.cwd : "",
        turn: message.turn,
        step: message.step === undefined ? null : message.step,
        seq: message.seq,
        at: message.at,
        role: message.role,
        snippet,
        /* A piece of the message to find again in the rendered transcript: the
           chat exposes no per-turn DOM anchor, so the client locates the text. */
        seek: seeks.length > 0 ? seeks[0] : "",
        seeks,
        /* The matched neighbourhood, so reading a hit never needs the chat. */
        context,
        /* How many turns the session has, so the client can scroll to a rough
           position before looking for the text. */
        turns: maxTurn,
        /* When the session itself last moved: the client orders sessions by it, so a
           session with one old hit still sits where the session sits. */
        sessionAt: session.updatedAt,
        lead: lead === true,
        tail: tail === true,
      });
      found += 1;
      if (found >= SEARCH_PER_SESSION || hits.length >= SEARCH_TOTAL_CAP) break;
    }
  }

  hits.sort((a, b) => b.at - a.at);
  if (dateOnly) {
    /* Newest interaction first: the session that ended the day leads. */
    daySessions.sort((a, b) => b.at - a.at);
    return {
      ok: true,
      query: String(query ?? "").trim(),
      terms,
      hits: [],
      sessions: daySessions.slice(0, SEARCH_TOTAL_CAP),
      date: options.date,
      scanned: sessions.length,
      total: sessions.length,
      pending,
      decoded,
      took: Date.now() - started,
    };
  }
  return {
    ok: true,
    query: String(query ?? "").trim(),
    terms,
    hits,
    scanned: sessions.length,
    total: sessions.length,
    pending,
    decoded,
    took: Date.now() - started,
  };
}

/** First prompt line, the same fallback the sidebar uses for an untitled session. */
function titleFromMessages(messages, sessionId) {
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.role !== "user" || typeof message.text !== "string") continue;
    const first = message.text.split("\n")[0].trim();
    if (first !== "") return first.slice(0, 80);
  }
  return sessionId;
}

/**
 * Aggregate one session log through the persistence seam.
 *
 * The main session and every descendant read through this, so the short cache
 * and the header fill-ins behave the same for both.
 */
async function sessionStatsFor(ctx, sessionId) {
  let stat;
  try {
    stat = await ctx.sessionPersistence.stat(sessionId);
  } catch {
    return { ok: false, error: "session not found" };
  }
  if (stat === undefined || stat === null) return { ok: false, error: "session not found" };
  const cacheKey = `${stat.sizeBytes ?? 0}:${stat.revision ?? ""}`;
  const cached = statsCache.get(sessionId);
  if (cached !== undefined && cached.cacheKey === cacheKey && Date.now() - cached.at < STATS_CACHE_MS) return { ok: true, stats: cached.stats };
  try {
    const events = await readSessionEvents(ctx, sessionId);
    const stats = aggregateSession(events);
    if (stats.session.id === "") stats.session.id = sessionId;
    const header = stat.header;
    if (header !== undefined && header !== null) {
      if (stats.session.createdAt === 0 && typeof header.createdAt === "number") stats.session.createdAt = header.createdAt;
      if (stats.session.cwd === "" && typeof header.cwd === "string") stats.session.cwd = header.cwd;
    }
    statsCache.set(sessionId, { cacheKey, stats, at: Date.now() });
    return { ok: true, stats };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The session tree behind one usage report.
 *
 * A subagent or a team teammate runs as its own session (origin "subagent",
 * parentSession pointing at the session that spawned it), so its tokens sit in
 * its own log and the parent log only records the spawn. Collect the main
 * session and every subagent descendant, each with its own steps and totals, so
 * the panel can show what the family adds up to before those numbers are folded
 * into the cards and the chart. Side conversations are not subagent work and
 * stay out.
 */
async function sessionFamily(ctx, sessionId, mainStats) {
  const sessions = [{
    id: sessionId,
    title: mainStats.session.title || "",
    origin: "main",
    parentSession: "",
    steps: mainStats.steps,
    totals: { ...mainStats.totals },
  }];
  if (typeof ctx.sessionPersistence.list === "function") {
    let snapshots = [];
    try {
      snapshots = await ctx.sessionPersistence.list();
    } catch {
      snapshots = [];
    }
    const childrenOf = new Map();
    for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
      const header = snapshot?.header;
      if (header === null || header === undefined) continue;
      if (typeof header.id !== "string" || typeof header.parentSession !== "string") continue;
      if (header.parentSession === "" || header.origin !== "subagent") continue;
      const siblings = childrenOf.get(header.parentSession);
      if (siblings === undefined) childrenOf.set(header.parentSession, [header.id]);
      else siblings.push(header.id);
    }
    const seen = new Set([sessionId]);
    const queue = [sessionId];
    while (queue.length > 0) {
      const parent = queue.shift();
      const children = childrenOf.get(parent);
      if (children === undefined) continue;
      for (const childId of children) {
        if (seen.has(childId)) continue;
        seen.add(childId);
        queue.push(childId);
        const child = await sessionStatsFor(ctx, childId);
        /* A child whose log has gone or fails to decode must not hide the rest. */
        if (!child.ok) continue;
        sessions.push({
          id: childId,
          title: child.stats.session.title || "",
          origin: "subagent",
          parentSession: parent,
          steps: child.stats.steps,
          totals: { ...child.stats.totals },
        });
      }
    }
  }
  const totals = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0 };
  let steps = 0;
  for (const session of sessions) {
    steps += session.steps;
    for (const key of Object.keys(totals)) totals[key] += Number(session.totals[key]) || 0;
  }
  const children = sessions.slice(1).sort((a, b) => (b.totals.totalTokens || 0) - (a.totals.totalTokens || 0));
  return { steps, totals, sessions: [sessions[0], ...children] };
}

/** Statistics for one session, cached briefly so re-opening the panel is cheap. */
export async function sessionStatistics(ctx, sessionId) {
  const main = await sessionStatsFor(ctx, sessionId);
  if (!main.ok) return { ok: false, error: main.error };
  const stats = main.stats;
  stats.family = await sessionFamily(ctx, sessionId, stats);
  return { ok: true, stats };
}

/** Which workspaces list a session in the stored table (the registry view is filtered). */
async function rawWorkspaceMembership() {
  try {
    const home = await dshHome();
    const raw = JSON.parse(await readFile(join(home, "storages", "workspace.json"), "utf8"));
    const table = raw !== null && raw.tables !== undefined && raw.tables !== null ? raw.tables.workspaces : undefined;
    if (table === undefined || table === null || typeof table !== "object") return null;
    const map = new Map();
    for (const [id, record] of Object.entries(table)) {
      const ids = record !== null && Array.isArray(record.sessionIds) ? record.sessionIds : [];
      map.set(id, { path: typeof record.path === "string" ? record.path : "", sessionIds: ids });
    }
    return map;
  } catch {
    return null;
  }
}

/**
 * Move one session into another workspace.
 *
 * A Session belongs to a Workspace through its stored header's `cwd`, and the
 * Workspace registry refuses to attach a session whose header names another
 * directory - so the header itself has to change. It is the immutably stored
 * first record, so the move rewrites the log:
 *
 *   1. stop the session and read every event through the persistence seam
 *   2. rename the old log directory into `.trash/ws-recency` (a backup, and it
 *      frees the id for the create below)
 *   3. create the same id with the new `cwd` and append the same events
 *   4. verify the new header, then detach from the old workspace and attach to
 *      the target (which validates the new cwd)
 *   5. drop the projection cache so it rebuilds against the new path
 *
 * Any failure before step 4 rolls the backup back into place. The backup is kept
 * afterwards on purpose: it is the only undo, and it is one rename away.
 */
export async function moveSessionToWorkspace(ctx, sessionId, workspaceId) {
  const stat = await ctx.sessionPersistence.stat(sessionId);
  if (stat === undefined || stat === null) return { ok: false, error: "session not found" };
  const header = stat.header;

  /*
   * An open session cannot be moved: persistence keeps its id claimed by the live
   * write handle, which re-creates the log path we just parked, so `create` answers
   * "already exists" and the user gets a 500 naming no remedy. Refuse before anything
   * is renamed, and say what to do about it.
   */
  let liveSession;
  try {
    liveSession = typeof ctx.sessions?.get === "function" ? ctx.sessions.get(sessionId) : undefined;
  } catch {
    liveSession = undefined;
  }
  if (liveSession !== undefined && liveSession !== null) {
    return {
      ok: false,
      code: "session-live",
      error: "会话正开着：重启应用，重启后不要打开它，再从列表里移动",
    };
  }
  if (header === undefined || header === null) return { ok: false, error: "session header unavailable" };

  const workspaces = ctx.workspaceRegistry.list();
  const target = workspaces.find((workspace) => workspace.id === workspaceId)
    ?? workspaceByDirectory(ctx, workspaces, workspaceId);
  if (target === undefined) return { ok: false, error: "workspace not found" };
  const targetPath = workspaceMainDirectory(ctx, target);
  if (targetPath === "") return { ok: false, error: "target workspace has no directory" };
  if (header.cwd === targetPath) {
    /* Already pointed at the target: a previous attempt moved the log but died
       before the bookkeeping (the app's in-memory header refused it). Repair the
       membership instead of failing, so such a session is not left unlisted.
       DSH 0.4 refuses to attach while another workspace still accounts for the
       session, so detach the old memberships first and restore them if the
       attach is refused. */
    const stale = [];
    const rawBefore = await rawWorkspaceMembership();
    for (const workspace of workspaces) {
      if (!listedBy(workspace, rawBefore, sessionId)) continue;
      if (workspace.id === target.id) continue;
      try {
        await workspace.detachSession(sessionId);
        stale.push(workspace.id);
      } catch {
        /* a stale membership that filters itself out anyway */
      }
    }
    try {
      await target.attachSession(sessionId);
    } catch (error) {
      for (const workspace of workspaces) {
        if (!stale.includes(workspace.id)) continue;
        try { await workspace.attachSession(sessionId); } catch { /* best effort */ }
      }
      return { ok: false, error: `session is already in that directory but the workspace refused it: ${error instanceof Error ? error.message : String(error)}` };
    }
    return { ok: true, repaired: true, workspace: target.id, path: targetPath, detached: stale };
  }

  let targetDirectory;
  try {
    targetDirectory = await statPath(targetPath);
  } catch {
    return { ok: false, error: `target directory does not exist: ${targetPath}` };
  }
  if (!targetDirectory.isDirectory()) return { ok: false, error: "target path is not a directory" };

  try {
    await ctx.parallel("workspace/session-stop", { sessionId, sessionIds: [sessionId] });
  } catch {
    /* stopping is best effort, exactly like "stop and archive" */
  }
  await new Promise((resolve) => setTimeout(resolve, STOP_SETTLE_MS));

  let events;
  try {
    events = await readSessionEvents(ctx, sessionId);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  const located = typeof ctx.sessionPersistence.locate === "function" ? ctx.sessionPersistence.locate(header) : undefined;
  const sourceDirectory = located !== undefined && located !== null && typeof located.path === "string" ? dirname(located.path) : undefined;
  if (sourceDirectory === undefined) return { ok: false, error: "session log not found" };

  const home = await dshHome();
  const backupRoot = join(home, ".trash", "ws-recency");
  const backup = join(backupRoot, `${sessionId}-move-${Date.now()}`);
  let movedAside = false;
  try {
    await mkdir(backupRoot, { recursive: true });
    await rename(sourceDirectory, backup);
    movedAside = true;
    await writeTrashSidecar(backup, { sessionId, cwd: header.cwd, reason: "move", at: Date.now() });
  } catch (error) {
    return { ok: false, error: `could not park the old log: ${error instanceof Error ? error.message : String(error)}` };
  }

  /** Undo the rewrite: drop whatever was written and put the original back. */
  const rollback = async () => {
    try {
      const partial = typeof ctx.sessionPersistence.locate === "function" ? ctx.sessionPersistence.locate({ ...header, cwd: targetPath }) : undefined;
      if (partial !== undefined && partial !== null && typeof partial.path === "string") await rm(dirname(partial.path), { recursive: true, force: true });
    } catch {
      /* nothing partial to clean */
    }
    try {
      await rename(backup, sourceDirectory);
    } catch {
      /* the backup stays in the trash folder */
    }
  };

  try {
    const created = await ctx.sessionPersistence.create({ ...header, cwd: targetPath }, { inheritedEventCount: 0 });
    try {
      if (events.length > 0) await created.append(events);
      if (typeof created.flush === "function") await created.flush();
    } finally {
      try {
        await created.close();
      } catch {
        /* closing is best effort */
      }
    }
    const check = await ctx.sessionPersistence.stat(sessionId);
    if (check === undefined || check === null || check.header === undefined || check.header.cwd !== targetPath) {
      throw new Error("the rewritten header did not take");
    }
  } catch (error) {
    await rollback();
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  /* The moved cwd lives in three places: the log (just rewritten), the Workspace
     registry's header index, and the live Session object when this process still
     has the session open. The registry validates against its own view, so both the
     cached header and the live one have to follow - otherwise an open session is
     refused with its old directory. */
  let wasLive = false;
  try {
  const movedHeader = { ...header, cwd: targetPath };
  /* Cordis throws on an undeclared service, so the probe is guarded. */
  try {
    wasLive = typeof ctx.sessions?.get === "function" && ctx.sessions.get(sessionId) !== undefined;
  } catch {
    wasLive = false;
  }
  try {
    if (typeof ctx.workspaceRegistry.indexHeader === "function") await ctx.workspaceRegistry.indexHeader(movedHeader);
  } catch {
    /* the index rebuilds from disk on its own */
  }
  try {
    const live = typeof ctx.sessions?.get === "function" ? ctx.sessions.get(sessionId) : undefined;
    if (live !== undefined && live !== null && live.header !== undefined) live.header = movedHeader;
  } catch {
    /* an immutable live header: the attach below reports it */
  }

  let seenCwd = targetPath;
  try {
    if (typeof ctx.workspaceRegistry.readSessionHeader === "function") {
      const seen = await ctx.workspaceRegistry.readSessionHeader(sessionId);
      if (seen !== undefined && seen !== null && typeof seen.cwd === "string") seenCwd = seen.cwd;
    }
  } catch {
    seenCwd = targetPath;
  }
  if (seenCwd !== targetPath) {
    await rollback();
    return { ok: false, error: `the app still holds this session's old directory (${seenCwd}); restart the app and move it again` };
  }
  } catch (error) {
    await rollback();
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  /* DSH 0.4 refuses to attach a session that another workspace still accounts
     for (WorkspaceSessionOwnedError), so detach the old memberships before the
     attach. The old owners are kept so a refused attach can put them back once
     the log has been rolled back to its old header. */
  const raw = await rawWorkspaceMembership();
  const previousOwners = [];
  for (const workspace of workspaces) {
    if (workspace.id === target.id) continue;
    if (!listedBy(workspace, raw, sessionId)) continue;
    previousOwners.push(workspace);
  }
  const detached = [];
  for (const workspace of previousOwners) {
    try {
      await workspace.detachSession(sessionId);
      detached.push(workspace.id);
    } catch {
      /* a membership that cannot be removed may still make the attach fail below */
    }
  }
  try {
    await target.attachSession(sessionId);
  } catch (error) {
    await rollback();
    try { if (typeof ctx.workspaceRegistry.indexHeader === "function") await ctx.workspaceRegistry.indexHeader(header); } catch { /* the index rebuilds from disk */ }
    for (const workspace of previousOwners) {
      if (!detached.includes(workspace.id)) continue;
      try { await workspace.attachSession(sessionId); } catch { /* best effort */ }
    }
    return { ok: false, error: `the workspace refused the attach: ${error instanceof Error ? error.message : String(error)}` };
  }

  try {
    const domain = ctx.get("storageDomain");
    const projcache = typeof domain?.get === "function" ? domain.get("session_projcache") : undefined;
    if (projcache !== undefined) await projcache.table("sessions").delete(sessionId);
  } catch {
    /* the cache is derived data */
  }

  await announceSession(ctx, sessionId);
  return { ok: true, workspace: target.id, path: targetPath, detached, backup, live: wasLive };
}

/**
 * Re-attach sessions whose stored cwd already names a workspace but which are
 * listed by none - the shape an aborted move leaves behind. Idempotent: it only
 * ever adds memberships the registry's own validation accepts.
 */
export async function adoptOrphanSessions(ctx) {
  const snapshots = await ctx.sessionPersistence.list();
  const workspaces = ctx.workspaceRegistry.list();
  const adopted = [];
  const raw = await rawWorkspaceMembership();
  let cleaned = 0;
  /* DSH 0.4 decouples membership from the session's cwd (a workspace owns a set
     of directories), so a workspace listing a session whose cwd is somewhere
     else is legitimate there; only 0.3's cwd-derived membership may be cleaned. */
  const membershipFollowsCwd = !workspacesHaveEnvironments(ctx);
  for (const snapshot of snapshots) {
    const header = snapshot !== null && snapshot !== undefined ? snapshot.header : undefined;
    if (header === undefined || header === null || typeof header.cwd !== "string" || typeof header.id !== "string") continue;
    const target = workspaceByDirectory(ctx, workspaces, header.cwd);
    /* Stale memberships first: a workspace whose path is not this session's cwd
       must not keep listing it - that is what puts one session in two groups. */
    if (membershipFollowsCwd) {
      for (const workspace of workspaces) {
        if (target !== undefined && workspace.id === target.id) continue;
        if (!listedBy(workspace, raw, header.id)) continue;
        try {
          await workspace.detachSession(header.id);
          cleaned += 1;
        } catch {
          /* leave it */
        }
      }
    }
    if (target === undefined) continue;
    const physically = listedBy(target, raw, header.id);
    if (physically) continue;
    try {
      await target.attachSession(header.id);
      adopted.push(header.id);
      await announceSession(ctx, header.id);
    } catch {
      /* the registry refused it; leave it alone */
    }
  }
  return { ok: true, adopted, cleaned };
}

/**
 * Tell the browser about a Session it does not know yet.
 *
 * A restored session exists on disk but not in the running Host's client-side
 * list, so a sidebar that was loaded before the restore has no row to show. The
 * session list is kept in sync by `api-session/added`; announce the summary the
 * session controller itself would produce, or a minimal one built from the
 * stored header when that service is not injected here.
 */
export async function announceSession(ctx, sessionId) {
  try {
    const controller = ctx.get("sessionController");
    if (controller !== undefined && controller !== null && typeof controller.list === "function") {
      const items = await controller.list();
      const summary = Array.isArray(items) ? items.find((item) => item !== null && item !== undefined && item.sessionId === sessionId) : undefined;
      if (summary !== undefined) {
        ctx.emit("api-session/added", summary);
        return true;
      }
    }
  } catch {
    /* fall through to the header-built summary */
  }
  try {
    const stat = await ctx.sessionPersistence.stat(sessionId);
    const header = stat !== undefined && stat !== null ? stat.header : undefined;
    if (header !== undefined && header !== null) {
      /* The sidebar groups by workspace through list-surface projections; a
         summary without them lands in the list but never in a workspace group.
         Read them from the projection cache (cheap) and fall back to the first
         prompt of the log (one page) when the cache has no record. */
      let values = null;
      const checkpoint = cachedCheckpoint(ctx, sessionId);
      if (checkpoint !== undefined) {
        const projections = {};
        const title = checkpointValue(checkpoint, "title");
        if (typeof title === "string" && title.trim() !== "") projections.title = title.trim();
        const listMeta = checkpointValue(checkpoint, "sessionListMetadata");
        if (listMeta !== null && typeof listMeta === "object") {
          if (typeof listMeta.lastPromptAt === "number") projections.lastPromptAt = listMeta.lastPromptAt;
          if (listMeta.blank === true) projections.blank = true;
        }
        if (Object.keys(projections).length > 0) values = projections;
      }
      if (values !== null) {
        ctx.emit("api-session/added", {
          sessionId: header.id,
          updatedAt: typeof header.updatedAt === "number" ? header.updatedAt : Date.now(),
          agentAvailable: false,
          formatStatus: "current",
          running: false,
          blank: values.blank === true,
          title: values.title ?? header.title,
          cwd: header.cwd,
          createdAt: header.createdAt,
          projections: { kind: "cached", values },
        });
        return true;
      }
      const first = await firstPromptOf(ctx, sessionId);
      if (first.title !== "" || first.lastPromptAt > 0) {
        ctx.emit("api-session/added", {
          sessionId: header.id,
          updatedAt: typeof header.updatedAt === "number" ? header.updatedAt : Date.now(),
          agentAvailable: false,
          formatStatus: "current",
          running: false,
          blank: first.title === "" && first.lastPromptAt === 0,
          title: first.title !== "" ? first.title : header.title,
          cwd: header.cwd,
          createdAt: header.createdAt,
          projections: {
            kind: "cached",
            values: {
              ...(first.title !== "" ? { title: first.title } : {}),
              ...(first.lastPromptAt > 0 ? { lastPromptAt: first.lastPromptAt } : {}),
            },
          },
        });
        return true;
      }
      ctx.emit("api-session/added", {
        sessionId: header.id,
        updatedAt: typeof header.updatedAt === "number" ? header.updatedAt : Date.now(),
        agentAvailable: false,
        formatStatus: "current",
        running: false,
        blank: false,
        title: header.title,
        cwd: header.cwd,
        createdAt: header.createdAt,
      });
      return true;
    }
  } catch {
    /* nothing to announce */
  }
  return false;
}

/** Title and first prompt time from the log's first page; empty when unreadable. */
async function firstPromptOf(ctx, sessionId) {
  let handle;
  try {
    handle = await ctx.sessionPersistence.open(sessionId, "read");
  } catch {
    return { title: "", lastPromptAt: 0 };
  }
  try {
    const page = await handle.read(0, 500);
    const events = page !== null && page !== undefined && Array.isArray(page.events) ? page.events : [];
    let title = "";
    let lastPromptAt = 0;
    for (const event of events) {
      if (event === null || typeof event !== "object") continue;
      if (event.type === "session/title") {
        const value = event.data?.title ?? event.data;
        if (typeof value === "string" && value.trim() !== "") title = value.trim();
      } else if (event.type === "user/message" && lastPromptAt === 0 && typeof event.time === "number") {
        lastPromptAt = event.time;
        if (title === "") {
          const text = conversationText(event.data?.message?.content ?? event.data?.content);
          const line = text.trim().split("\n")[0];
          if (line !== "") title = line.slice(0, 120);
        }
      }
    }
    return { title, lastPromptAt };
  } catch {
    return { title: "", lastPromptAt: 0 };
  } finally {
    try {
      if (typeof handle.close === "function") await handle.close();
    } catch {
      /* closing is best effort */
    }
  }
}

/** The session root's project-directory key: separators collapse to `-`. */
export function projectKey(cwd) {
  if (typeof cwd !== "string" || cwd === "") return undefined;
  let readable = "";
  let separatorRun = false;
  for (let i = 0; i < cwd.length; i += 1) {
    const code = cwd.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === "/" || ch === "\\" || ch === ":") {
      if (!separatorRun) readable += "-";
      separatorRun = true;
    } else if (ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += "~" + code.toString(16).toUpperCase().padStart(4, "0");
      separatorRun = false;
    }
  }
  return `--${(readable.replace(/^-+/, "") || "root").slice(0, 251)}--`;
}

/**
 * Scheduled tasks that name a session.
 *
 * Read-only on purpose: `schedule` is the Host's own storage domain (v2, reading
 * v1) and its timers live in the Host process, so deleting a task from the file
 * would not cancel an armed timer and would bypass that domain's schema. This only
 * counts them, and the UI lets the user deal with them where they belong.
 *
 * Both shapes are accepted: v1 keeps `sessionId` at the top level, v2 nests it
 * under `target` and may list several sessions.
 */
async function scheduledTasksFor(sessionId, cache) {
  const wanted = typeof sessionId === "string" ? sessionId : "";
  if (wanted === "") return [];
  let parsed = cache;
  if (parsed === null || parsed === undefined) {
    try {
      parsed = JSON.parse(await readFile(join(await dshHome(), "storages", "schedule.json"), "utf8"));
    } catch {
      return [];
    }
  }
  const tasks = parsed !== null && parsed !== undefined ? parsed.tables?.tasks : undefined;
  if (tasks === null || tasks === undefined || typeof tasks !== "object") return [];
  const found = [];
  for (const [taskId, row] of Object.entries(tasks)) {
    if (row === null || row === undefined || typeof row !== "object") continue;
    const record = row.record !== null && typeof row.record === "object" ? row.record : row;
    const ids = new Set();
    if (typeof row.sessionId === "string") ids.add(row.sessionId);
    if (typeof record.sessionId === "string") ids.add(record.sessionId);
    if (typeof record.target?.sessionId === "string") ids.add(record.target.sessionId);
    for (const id of Array.isArray(record.involvedSessionIds) ? record.involvedSessionIds : []) {
      if (typeof id === "string") ids.add(id);
    }
    if (!ids.has(wanted)) continue;
    const title = typeof record.title === "string" && record.title.trim() !== ""
      ? record.title.trim().slice(0, 60)
      : typeof record.prompt === "string" ? record.prompt.trim().split("\n")[0].slice(0, 60) : taskId;
    found.push({ id: taskId, title, status: typeof row.status === "string" ? row.status : "" });
  }
  return found;
}

/**
 * Subagent sessions under one session, depth first.
 *
 * A subagent session is an ordinary log whose header names `parentSession`, so
 * the tree is read from the Host's own listing rather than invented here. A
 * parent that is deleted while its children stay behind leaves logs that nothing
 * lists and nothing collects; taking them together keeps the two in step.
 */
async function descendantSessions(ctx, rootId) {
  let snapshots;
  try {
    snapshots = await ctx.sessionPersistence.list();
  } catch {
    return [];
  }
  const byParent = new Map();
  for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
    const header = snapshot !== null && snapshot !== undefined ? snapshot.header : undefined;
    if (header === null || header === undefined || typeof header.id !== "string") continue;
    const parent = typeof header.parentSession === "string" ? header.parentSession : "";
    if (parent === "") continue;
    const list = byParent.get(parent) ?? [];
    list.push(header);
    byParent.set(parent, list);
  }
  const out = [];
  const queue = [rootId];
  const seen = new Set([rootId]);
  while (queue.length > 0) {
    const current = queue.shift();
    for (const header of byParent.get(current) ?? []) {
      if (seen.has(header.id)) continue;
      seen.add(header.id);
      out.push(header);
      queue.push(header.id);
    }
  }
  return out;
}

async function trashRoot() {
  return join(await dshHome(), ".trash", "ws-recency");
}

/** Record what a trashed directory was, so the UI can put it back. */
export async function writeTrashSidecar(directory, sidecar) {
  try {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, TRASH_SIDECAR), JSON.stringify(sidecar, null, 2), "utf8");
  } catch {
    /* the entry stays restorable-by-hand only */
  }
}

async function readTrashSidecar(directory) {
  try {
    const raw = JSON.parse(await readFile(join(directory, TRASH_SIDECAR), "utf8"));
    return raw !== null && typeof raw === "object" ? raw : null;
  } catch {
    return null;
  }
}

/** The one log file a session directory holds. */
const SESSION_LOG = "session.v4.jsonl.zstd";

/** zstd frame magic: every append is its own frame, so a log must be split on it. */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/**
 * Read a session log that is no longer reachable through the persistence service.
 *
 * A trashed log sits outside `sessions/`, so the Host's own reader cannot open
 * it; the frames are decompressed directly with the bundled zstd support (Node
 * 22.15 and newer). Without it the caller keeps the id-only card.
 */
async function readLogEvents(file) {
  if (typeof zlib.zstdDecompressSync !== "function") return null;
  const buffer = await readFile(file);
  const offsets = [];
  let index = buffer.indexOf(ZSTD_MAGIC, 0);
  while (index !== -1) {
    offsets.push(index);
    index = buffer.indexOf(ZSTD_MAGIC, index + ZSTD_MAGIC.length);
  }
  if (offsets.length === 0) return null;
  const parts = [];
  for (let frame = 0; frame < offsets.length; frame += 1) {
    const end = frame + 1 < offsets.length ? offsets[frame + 1] : buffer.length;
    try {
      parts.push(zlib.zstdDecompressSync(buffer.subarray(offsets[frame], end)));
    } catch {
      /* a torn tail frame is normal after a crash */
    }
  }
  const text = Buffer.concat(parts).toString("utf8");
  const events = [];
  for (const line of text.split("\n")) {
    if (line === "") continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      /* skip a partial line */
    }
  }
  return events;
}

/**
 * The card facts for a trashed session: title, turns, steps and recorded tokens.
 * @param directory - one entry of the trash root.
 * @returns metadata, or null when the log cannot be read here.
 */
export async function trashEntryMetadata(directory) {
  let events;
  try {
    events = await readLogEvents(join(directory, SESSION_LOG));
  } catch {
    return null;
  }
  if (events === null || events.length === 0) return null;
  const summary = aggregateSession(events);
  let turns = 0;
  let messages = 0;
  for (const event of events) {
    if (event === null || typeof event !== "object") continue;
    if (event.type === "turn/start") turns += 1;
    if (event.type === "user/message") messages += 1;
  }
  if (turns === 0) turns = messages;
  return {
    title: typeof summary.session.title === "string" ? summary.session.title : "",
    turns,
    messages,
    steps: summary.steps,
    tokens: summary.totals.totalTokens,
    inputTokens: summary.totals.inputTokens,
    outputTokens: summary.totals.outputTokens,
    lastAt: summary.session.lastAt,
  };
}

/** Every entry in the plugin's trash, newest first. */
export async function listTrash(ctx = null) {
  const root = await trashRoot();
  let workspaces = [];
  try {
    if (ctx !== null && ctx !== undefined && ctx.workspaceRegistry !== undefined) {
      workspaces = ctx.workspaceRegistry.list();
    }
  } catch {
    workspaces = [];
  }
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return { ok: true, entries: [] };
  }
  const results = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const directory = join(root, entry.name);
    const sidecar = await readTrashSidecar(directory);
    let size = 0;
    try {
      for (const file of await readdir(directory, { withFileTypes: true })) {
        if (file.name === TRASH_SIDECAR || !file.isFile()) continue;
        try {
          size += (await statPath(join(directory, file.name))).size;
        } catch {
          /* skip unreadable files */
        }
      }
    } catch {
      /* skip unreadable directories */
    }
    let meta = sidecar !== null && sidecar.meta !== null && typeof sidecar.meta === "object" ? sidecar.meta : null;
    if (meta === null) {
      /* One decode per entry, then cached in its sidecar so the list stays cheap. */
      const computed = await trashEntryMetadata(directory);
      if (computed !== null) {
        meta = computed;
        await writeTrashSidecar(directory, {
          sessionId: sidecar !== null && typeof sidecar.sessionId === "string" ? sidecar.sessionId : null,
          cwd: sidecar !== null && typeof sidecar.cwd === "string" ? sidecar.cwd : null,
          reason: sidecar !== null && typeof sidecar.reason === "string" ? sidecar.reason : "unknown",
          at: sidecar !== null && typeof sidecar.at === "number" ? sidecar.at : 0,
          meta: computed,
        });
      }
    }
    const cwdValue = sidecar !== null && typeof sidecar.cwd === "string" ? sidecar.cwd : null;
    const workspace = workspaceByDirectory(ctx, workspaces, cwdValue);
    const workspaceName = workspace === undefined
      ? ""
      : (typeof workspace.name === "string" && workspace.name !== ""
        ? workspace.name
        : (typeof workspace.title === "string" ? workspace.title : ""));
    results.push({
      name: entry.name,
      sizeBytes: size,
      title: meta !== null && typeof meta.title === "string" ? meta.title : "",
      turns: meta !== null && typeof meta.turns === "number" ? meta.turns : 0,
      steps: meta !== null && typeof meta.steps === "number" ? meta.steps : 0,
      tokens: meta !== null && typeof meta.tokens === "number" ? meta.tokens : 0,
      lastAt: meta !== null && typeof meta.lastAt === "number" ? meta.lastAt : 0,
      sessionId: sidecar !== null && typeof sidecar.sessionId === "string" ? sidecar.sessionId : null,
      cwd: cwdValue,
      /* The panel groups by directory; a name makes that header readable. */
      workspaceId: workspace === undefined ? null : (workspace.id ?? null),
      workspace: workspaceName,
      workspacePath: workspace === undefined ? null : (workspaceMainDirectory(ctx, workspace) || null),
      reason: sidecar !== null && typeof sidecar.reason === "string" ? sidecar.reason : "unknown",
      at: sidecar !== null && typeof sidecar.at === "number" ? sidecar.at : 0,
      /* A delete batch: the parent carries the count, the children its id. */
      group: sidecar !== null && typeof sidecar.group === "string" ? sidecar.group : null,
      groupSize: sidecar !== null && typeof sidecar.groupSize === "number" ? sidecar.groupSize : 1,
      parentSession: sidecar !== null && typeof sidecar.parentSession === "string" ? sidecar.parentSession : null,
      restorable: sidecar !== null && sidecar.reason === "delete" && typeof sidecar.cwd === "string" && typeof sidecar.sessionId === "string",
    });
  }
  results.sort((a, b) => b.at - a.at || (a.name < b.name ? 1 : -1));
  return { ok: true, entries: results };
}

/** Put one deleted session back where its cwd says it belongs, and re-attach it. */
export async function restoreTrashEntry(ctx, name) {
  const root = await trashRoot();
  const directory = join(root, name);
  const sidecar = await readTrashSidecar(directory);
  if (sidecar === null || typeof sidecar.cwd !== "string" || typeof sidecar.sessionId !== "string") {
    return { ok: false, error: "this entry has no recorded directory; restore it by hand" };
  }
  const key = projectKey(sidecar.cwd);
  if (key === undefined) return { ok: false, error: "the recorded directory is not usable" };
  const home = await dshHome();
  const target = join(home, "sessions", key, sidecar.sessionId);
  try {
    await mkdir(target, { recursive: true });
    for (const file of await readdir(directory, { withFileTypes: true })) {
      if (file.name === TRASH_SIDECAR) continue;
      await rename(join(directory, file.name), join(target, file.name));
    }
  } catch (error) {
    return { ok: false, error: `could not move the files back: ${error instanceof Error ? error.message : String(error)}` };
  }
  /* The archive flag the delete kept is dropped only now: with the log back in
     place but the flag still set, the archive panel would show a record-only
     row for a session that has its log again. */
  try {
    await ctx.workspaceRegistry.unarchiveSession(sidecar.sessionId);
  } catch {
    /* not archived (older entries) or the Host refused; the attach below still runs */
  }
  const workspaces = ctx.workspaceRegistry.list();
  const owner = workspaceByDirectory(ctx, workspaces, sidecar.cwd);
  let attached = false;
  if (owner !== undefined) {
    try {
      await owner.attachSession(sidecar.sessionId);
      attached = true;
    } catch {
      /* an old header may be refused; the files are back either way */
    }
  }
  /* A restore must not resurrect the stale membership the delete left behind. */
  const raw = await rawWorkspaceMembership();
  for (const workspace of workspaces) {
    if (owner !== undefined && workspace.id === owner.id) continue;
    const record = raw === null ? undefined : raw.get(workspace.id);
    const listed = record !== undefined
      ? record.sessionIds.includes(sidecar.sessionId)
      : Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sidecar.sessionId);
    if (!listed) continue;
    try {
      await workspace.detachSession(sidecar.sessionId);
    } catch {
      /* leave it; the scan can clean it later */
    }
  }
  try {
    await rm(directory, { recursive: true, force: true });
  } catch {
    /* an empty leftover directory is harmless */
  }
  /* A batch comes back together: the children follow their parent, best effort. */
  const siblings = await groupEntries(sidecar, name);
  let descendantsRestored = 0;
  for (const sibling of siblings) {
    const record = sibling.sidecar;
    if (record === null || record === undefined) continue;
    if (typeof record.cwd !== "string" || typeof record.sessionId !== "string") continue;
    const key = projectKey(record.cwd);
    if (key === undefined) continue;
    const childDir = join(await dshHome(), "sessions", key, record.sessionId);
    try {
      await mkdir(childDir, { recursive: true });
      for (const file of await readdir(join(root, sibling.name), { withFileTypes: true })) {
        if (file.name === TRASH_SIDECAR) continue;
        await rename(join(root, sibling.name, file.name), join(childDir, file.name));
      }
      try { await ctx.workspaceRegistry.unarchiveSession(record.sessionId); } catch { /* not archived */ }
      const childOwner = workspaceByDirectory(ctx, ctx.workspaceRegistry.list(), record.cwd);
      if (childOwner !== undefined) {
        try { await childOwner.attachSession(record.sessionId); } catch { /* the list still finds it */ }
      }
      try { await rm(join(root, sibling.name), { recursive: true, force: true }); } catch { /* empty dir is harmless */ }
      await announceSession(ctx, record.sessionId);
      descendantsRestored += 1;
    } catch {
      /* one child left in the trash beats aborting the parent */
    }
  }
  await announceSession(ctx, sidecar.sessionId);
  return { ok: true, sessionId: sidecar.sessionId, cwd: sidecar.cwd, attached, descendantsRestored };
}

/**
 * Erase one trash entry for good.
 *
 * A trashed session keeps the Host's archive flag (that flag is how the rest of
 * the app knows it is put away), so purging has to drop it first - otherwise the
 * archive set would keep an id whose log no longer exists.
 */
export async function purgeTrashEntry(name, ctx = null) {
  const root = await trashRoot();
  if (name === "" || name.indexOf("..") !== -1 || name.indexOf("/") !== -1 || name.indexOf("\\") !== -1) {
    return { ok: false, error: "invalid entry name" };
  }
  const directory = join(root, name);
  const sidecarForGroup = await readTrashSidecar(directory);
  if (ctx !== null && ctx !== undefined && sidecarForGroup !== null) {
    const sessionId = typeof sidecarForGroup.sessionId === "string" ? sidecarForGroup.sessionId : "";
    if (sessionId !== "") {
      try {
        await ctx.workspaceRegistry.unarchiveSession(sessionId);
      } catch {
        /* not archived, or the Host refused; erasing the files still proceeds */
      }
    }
  }
  await rm(directory, { recursive: true, force: true });
  /* Scratch does not outlive its batch: erasing the parent erases the children. */
  let groupPurged = 0;
  if (sidecarForGroup !== null && ctx !== null && ctx !== undefined) {
    for (const sibling of await groupEntries(sidecarForGroup, name)) {
      try {
        await rm(join(root, sibling.name), { recursive: true, force: true });
        groupPurged += 1;
      } catch { /* leave it for the next pass */ }
    }
  }
  return { ok: true, groupPurged };
}

/* ------------------------------------------------------------------------- *
 * Archived sessions
 *
 * The Host's archive is nothing but a flag in the registry's
 * `archivedSessionIds`: the Session keeps its slot in the Workspace that owns it
 * and its log stays under `sessions/`, yet every grouping surface hides it. That
 * makes "archived" a second kind of put-away that nothing manages - only DSH's
 * own view filter can show it again. The trash panel lists it next to the trash
 * so both kinds of "put away" live in one place: unarchive (back into its old
 * slot), delete into the plugin's trash (recoverable), or delete for good.
 * ------------------------------------------------------------------------- */

/** The registry's durable archive set; a Host without one has none. */
function archivedSessionIds(ctx) {
  try {
    const ids = ctx.workspaceRegistry?.archivedSessionIds;
    return Array.isArray(ids) ? ids.slice() : [];
  } catch {
    return [];
  }
}

/** One session's projection-cache record: a listing hint, never authority. */
function cachedCheckpoint(ctx, sessionId) {
  try {
    const domain = ctx.get("storageDomain");
    const table = domain !== undefined && domain !== null && typeof domain.get === "function"
      ? domain.get("session_projcache")?.table("sessions")
      : undefined;
    const record = table !== undefined && table !== null && typeof table.get === "function" ? table.get(sessionId) : undefined;
    return record !== undefined && record !== null && typeof record === "object" ? record : undefined;
  } catch {
    return undefined;
  }
}

/** A checkpoint row's `val`, whichever fold unit it belongs to. */
function checkpointValue(record, key) {
  const row = record?.rows?.[key];
  return row !== null && typeof row === "object" && "val" in row ? row.val : undefined;
}

/**
 * Title fallback for a session the projection cache has no record for.
 *
 * A title is written right after the first prompt, so the first page of the log
 * is enough - and reading one page is far cheaper than folding the whole Log.
 * The page holds both the prefix fallback and the provider's title; the provider
 * one is the name the sidebar shows, so it wins.
 */
async function titleFromLog(ctx, sessionId) {
  let handle;
  try {
    handle = await ctx.sessionPersistence.open(sessionId, "read");
  } catch {
    return "";
  }
  try {
    const slice = await handle.read(0, 60);
    const events = slice !== null && slice !== undefined && Array.isArray(slice.events) ? slice.events : [];
    let provider = "";
    let fallback = "";
    for (const event of events) {
      if (event?.type !== "session/title") continue;
      const raw = typeof event.data === "string" ? event.data : event.data?.title;
      const value = typeof raw === "string" ? raw.trim() : "";
      if (value === "") continue;
      if (event.data?.source?.kind === "fallback") fallback = value;
      else provider = value;
    }
    if (provider !== "") return provider;
    if (fallback !== "") return fallback;
    for (const event of events) {
      if (event?.type !== "user/message") continue;
      const line = blockText(event.data?.content).split("\n")[0].trim();
      if (line !== "") return line.slice(0, 120);
    }
    return "";
  } catch {
    return "";
  } finally {
    try {
      if (typeof handle.close === "function") await handle.close();
    } catch {
      /* closing is best effort */
    }
  }
}

/** Whether a workspace lists the session in the stored table rather than the filtered view. */
function listedBy(workspace, raw, sessionId) {
  /* 0.4 exposes the durable membership directly, without the filtered list. */
  if (workspace !== null && workspace !== undefined && typeof workspace.accounts === "function") {
    try { return workspace.accounts(sessionId) === true; } catch { /* fall through to the raw table */ }
  }
  const record = raw === null ? undefined : raw.get(workspace.id);
  if (record !== undefined) return record.sessionIds.includes(sessionId);
  return Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId);
}

/**
 * Every archived session, newest activity first.
 *
 * One persistence listing covers the stored headers (cwd, createdAt); the title
 * and the last prompt time come from the projection cache, which is far cheaper
 * than folding each log - and is only a display hint, so a stale title is fine.
 */
export async function listArchivedSessions(ctx) {
  const ids = archivedSessionIds(ctx);
  if (ids.length === 0) return { ok: true, entries: [] };

  const headers = new Map();
  const sizes = new Map();
  try {
    const snapshots = await ctx.sessionPersistence.list();
    for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
      const header = snapshot !== null && snapshot !== undefined ? snapshot.header : undefined;
      if (header === null || header === undefined || typeof header.id !== "string") continue;
      headers.set(header.id, header);
      if (typeof snapshot.sizeBytes === "number") sizes.set(header.id, snapshot.sizeBytes);
    }
  } catch {
    /* fall back to a stat per id below */
  }

  const raw = await rawWorkspaceMembership();
  const workspaces = ctx.workspaceRegistry.list();
  const entries = [];
  /* One read of the schedule store for the whole listing. */
  let scheduleStore;
  try {
    scheduleStore = JSON.parse(await readFile(join(await dshHome(), "storages", "schedule.json"), "utf8"));
  } catch {
    scheduleStore = null;
  }
  for (const sessionId of ids) {
    let header = headers.get(sessionId);
    let sizeBytes = sizes.get(sessionId) ?? 0;
    if (header === undefined) {
      try {
        const stat = await ctx.sessionPersistence.stat(sessionId);
        header = stat !== undefined && stat !== null ? stat.header : undefined;
        sizeBytes = Number(stat?.sizeBytes) || 0;
      } catch {
        header = undefined;
      }
    }

    const checkpoint = cachedCheckpoint(ctx, sessionId);
    let title = checkpointValue(checkpoint, "title");
    title = typeof title === "string" ? title.trim() : "";
    if (title === "") {
      /* The first prompt is what the sidebar itself falls back to. */
      const outline = checkpointValue(checkpoint, "turnOutline");
      const prompt = Array.isArray(outline?.turns) && outline.turns.length > 0 ? outline.turns[0]?.prompt : undefined;
      if (typeof prompt === "string") title = prompt.split("\n")[0].trim().slice(0, 120);
    }
    if (title === "" && typeof header?.title === "string") title = header.title.trim();
    /* Last resort: the cache may have no record for this session at all. */
    if (title === "") title = await titleFromLog(ctx, sessionId);

    const outlineTurns = checkpointValue(checkpoint, "turnOutline");
    const turns = Array.isArray(outlineTurns?.turns) ? outlineTurns.turns.length : 0;
    /* Same facts the trash cards show, so both sections read alike. */
    const metaKey = `${sessionId}:${sizeBytes}`;
    let archiveMeta = archiveMetaCache.get(metaKey);
    if (archiveMeta === undefined) {
      try {
        const stats = await sessionStatistics(ctx, sessionId);
        archiveMeta = stats.ok === true ? { steps: stats.stats.steps, tokens: stats.stats.totals.totalTokens } : { steps: 0, tokens: 0 };
      } catch {
        archiveMeta = { steps: 0, tokens: 0 };
      }
      archiveMetaCache.set(metaKey, archiveMeta);
    }
    const listMeta = checkpointValue(checkpoint, "sessionListMetadata");
    let lastAt = typeof listMeta?.lastPromptAt === "number" ? listMeta.lastPromptAt : 0;
    if (lastAt === 0 && typeof header?.updatedAt === "number") lastAt = header.updatedAt;
    if (lastAt === 0 && typeof header?.createdAt === "number") lastAt = header.createdAt;

    const cwd = typeof header?.cwd === "string" && header.cwd !== "" ? header.cwd : null;
    let workspace = workspaces.find((candidate) => listedBy(candidate, raw, sessionId));
    if (workspace === undefined && cwd !== null) workspace = workspaceByDirectory(ctx, workspaces, cwd);

    /* Is the log still there? `stat` and the listing can disagree when the
       directory was removed under a running Host, so ask directly once and
       treat the answer as the authority for the row's actions. */
    let available = header !== undefined;
    if (!available) {
      try {
        const stat = await ctx.sessionPersistence.stat(sessionId);
        available = stat !== undefined && stat !== null;
      } catch {
        available = false;
      }
    }

    const tasks = await scheduledTasksFor(sessionId, scheduleStore);
    entries.push({
      sessionId,
      /* Only when there are some: the UI shows nothing for zero. */
      tasks: tasks.length,
      taskTitles: tasks.slice(0, 3).map((task) => task.title),
      title,
      turns,
      steps: archiveMeta.steps,
      tokens: archiveMeta.tokens,
      cwd,
      createdAt: typeof header?.createdAt === "number" ? header.createdAt : 0,
      lastAt,
      sizeBytes,
      blank: listMeta?.blank === true,
      workspaceId: workspace !== undefined ? workspace.id : null,
      workspacePath: workspace !== undefined ? (workspaceMainDirectory(ctx, workspace) || null) : null,
      workspace: workspace === undefined
        ? ""
        : (typeof workspace.name === "string" && workspace.name !== ""
          ? workspace.name
          : (typeof workspace.title === "string" ? workspace.title : "")),
      /* Whether a Workspace still lists it: an unarchive without one has nowhere to show up. */
      listed: workspace !== undefined,
      /* The archive flag outlived its log: the row can only be detached from the set. */
      missing: !available,
    });
  }
  entries.sort((a, b) => b.lastAt - a.lastAt || (a.sessionId < b.sessionId ? -1 : 1));
  return { ok: true, entries };
}

/** Trash entries that belong to the same delete batch. */
async function groupEntries(sidecar, selfName) {
  const group = sidecar !== null && sidecar !== undefined && typeof sidecar.group === "string" ? sidecar.group : "";
  if (group === "") return [];
  const root = await trashRoot();
  let names;
  try {
    names = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    if (!name.isDirectory() || name.name === selfName) continue;
    const other = await readTrashSidecar(join(root, name.name));
    if (other !== null && other.group === group) out.push({ name: name.name, sidecar: other });
  }
  return out;
}

/**
 * Put an archived session back.
 *
 * Unarchiving never touches workspace accounting, so the slot the session had is
 * normally enough. A session whose Workspace was deleted while it was archived
 * has nowhere to return to: attach it to a Workspace whose path matches its cwd,
 * and report that it could not be shown otherwise.
 */
export async function restoreArchivedSession(ctx, sessionId) {
  if (!archivedSessionIds(ctx).includes(sessionId)) return { ok: false, error: "session is not archived" };
  try {
    await ctx.workspaceRegistry.unarchiveSession(sessionId);
  } catch (error) {
    return { ok: false, error: `could not unarchive: ${error instanceof Error ? error.message : String(error)}` };
  }

  let cwd = null;
  let createdAt = 0;
  try {
    const stat = await ctx.sessionPersistence.stat(sessionId);
    const header = stat !== undefined && stat !== null ? stat.header : undefined;
    if (typeof header?.cwd === "string") cwd = header.cwd;
    if (typeof header?.createdAt === "number") createdAt = header.createdAt;
  } catch {
    /* the archive flag is already gone; membership follows below */
  }

  const workspaces = ctx.workspaceRegistry.list();
  const raw = await rawWorkspaceMembership();
  let listed = workspaces.some((workspace) => listedBy(workspace, raw, sessionId));
  if (!listed && cwd !== null) {
    const owner = workspaceByDirectory(ctx, workspaces, cwd);
    if (owner !== undefined) {
      try {
        await owner.attachSession(sessionId);
        listed = true;
      } catch {
        /* a stale header is refused; the log is untouched */
      }
    }
  }

  await announceSession(ctx, sessionId);
  return { ok: true, sessionId, cwd, createdAt, listed };
}

/**
 * Detach an archive flag whose session is gone.
 *
 * Only bookkeeping is touched: the id leaves the registry's archive set, every
 * Workspace listing it drops the slot, and the projection cache row goes. No
 * directory is removed - the point is that after an out-of-band delete the flag
 * is all that is left, and leaving it behind is worse than removing it.
 *
 * Refuses when the session still exists: this entry point must never be a
 * second, quieter way to delete a live session.
 */
export async function detachMissingArchive(ctx, sessionId) {
  if (!archivedSessionIds(ctx).includes(sessionId)) return { ok: false, error: "session is not archived" };
  try {
    const stat = await ctx.sessionPersistence.stat(sessionId);
    if (stat !== undefined && stat !== null) return { ok: false, error: "session still exists" };
  } catch {
    /* a failed stat is the case this action is for */
  }

  try {
    await ctx.workspaceRegistry.unarchiveSession(sessionId);
  } catch (error) {
    return { ok: false, error: `could not unarchive: ${error instanceof Error ? error.message : String(error)}` };
  }
  const raw = await rawWorkspaceMembership();
  for (const workspace of ctx.workspaceRegistry.list()) {
    if (!listedBy(workspace, raw, sessionId)) continue;
    try {
      await workspace.detachSession(sessionId);
    } catch {
      /* keep going: the remaining holders are reported by the next listing */
    }
  }
  try {
    const domain = ctx.get("storageDomain");
    const projcache = typeof domain?.get === "function" ? domain.get("session_projcache") : undefined;
    if (projcache !== undefined) await projcache.table("sessions").delete(sessionId);
  } catch {
    /* derived data */
  }
  /* No `announceSession` here: with the log gone there is no summary to hand
     the sidebar, and a failed stat would only leave a stale row in view. */
  return { ok: true, sessionId, removedFromArchive: !archivedSessionIds(ctx).includes(sessionId) };
}

/**
 * Delete an archived session for good.
 *
 * The normal delete detaches, keeps the archive flag and moves the log into the
 * plugin's trash - erasing it is then the trash's own purge (which drops the
 * flag before the files), so the two paths cannot drift apart.
 */
export async function forgetArchivedSession(ctx, sessionId) {
  const result = await trashSession(ctx, sessionId);
  if (result.ok !== true) return result;
  let purged = false;
  if (typeof result.trash === "string" && result.trash !== "") {
    const name = result.trash.split(/[/\\]/).filter((part) => part !== "").pop();
    if (typeof name === "string" && name !== "") {
      try {
        purged = (await purgeTrashEntry(name, ctx)).ok === true;
      } catch {
        purged = false;
      }
    }
  }
  return { ok: true, sessionId, purged };
}

/**
 * POST { action, name?, sessionId? } -> the plugin's trash and the archive set.
 *
 * `list`/`restore`/`purge` address trash entries by directory name; `archived`
 * lists the archive set, and `unarchive`/`forget`/`delete` address sessions by id.
 */
/**
 * Handoff support: the newest assistant reply, and a place to park the document.
 *
 * The Client cannot read a Session log, so it polls this route while the current
 * Session writes its handoff. Saving is a plain markdown file under the DSH home,
 * which keeps a record the next Session can be pointed at.
 */
export async function handleHandoffRequest(ctx, req, res) {
  if ((req.method ?? "POST").toUpperCase() !== "POST") {
    sendJson(res, 405, { ok: false, error: "method not allowed" });
    return;
  }
  if (!trustedOrigin(req)) {
    sendJson(res, 403, { ok: false, error: "origin not trusted" });
    return;
  }
  let body;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const action = typeof body.action === "string" ? body.action : "tail";

  if (action === "save") {
    const text = typeof body.text === "string" ? body.text : "";
    if (text.trim() === "") {
      sendJson(res, 400, { ok: false, error: "nothing to save" });
      return;
    }
    const sessionId = typeof body.sessionId === "string" ? body.sessionId : "session";
    const home = await dshHome();
    const directory = join(home, ".wsr", "handoff");
    try {
      await mkdir(directory, { recursive: true });
      const file = join(directory, `${sessionId}-${Date.now()}.md`);
      await writeFile(file, text, "utf8");
      sendJson(res, 200, { ok: true, path: file });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }

  const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
  if (sessionId === "") {
    sendJson(res, 400, { ok: false, error: "sessionId is required" });
    return;
  }
  let events;
  try {
    events = await readSessionEvents(ctx, sessionId);
  } catch (error) {
    sendJson(res, 200, { ok: false, error: error instanceof Error ? error.message : String(error) });
    return;
  }
  let text = "";
  let at = 0;
  let replies = 0;
  /** `seq` of the newest assistant text; the Client compares it with its start. */
  let textSeq = 0;
  /** `seq` of the newest event of any kind (a turn can add tool steps). */
  let lastSeq = 0;
  /** Turn of the newest assistant text, so the card renders on that turn only. */
  let turn;
  let turnOpen = false;
  for (const event of events) {
    if (event === null || typeof event !== "object") continue;
    if (typeof event.seq === "number" && event.seq > lastSeq) lastSeq = event.seq;
    if (event.type === "turn/start") {
      turnOpen = true;
      continue;
    }
    if (event.type === "turn/end") {
      turnOpen = false;
      continue;
    }
    if (event.type !== "assistant/message") continue;
    replies += 1;
    const content = event.data?.message?.content ?? event.data?.content;
    const parts = [];
    for (const block of Array.isArray(content) ? content : []) {
      if (block !== null && typeof block === "object" && block.type === "text" && typeof block.text === "string") parts.push(block.text);
    }
    const joined = parts.join("\n").trim();
    if (joined !== "") {
      text = joined;
      at = typeof event.time === "number" ? event.time : 0;
      if (typeof event.seq === "number") textSeq = event.seq;
      if (typeof event.data?.turn === "number") turn = event.data.turn;
    }
  }
  sendJson(res, 200, { ok: true, text, at, replies, textSeq, lastSeq, turn, turnOpen });
}

export async function handleTrashListRequest(ctx, req, res) {
  if ((req.method ?? "POST").toUpperCase() !== "POST") {
    sendJson(res, 405, { ok: false, error: "method not allowed" });
    return;
  }
  if (!trustedOrigin(req)) {
    sendJson(res, 403, { ok: false, error: "origin not trusted" });
    return;
  }
  try {
    const body = await readJsonBody(req);
    const action = body !== null && typeof body.action === "string" ? body.action : "list";
    if (action === "list") {
      sendJson(res, 200, await listTrash(ctx));
      return;
    }
    if (action === "archived") {
      sendJson(res, 200, await listArchivedSessions(ctx));
      return;
    }
    if (action === "unarchive" || action === "forget" || action === "delete" || action === "detach") {
      const sessionId = sessionIdFrom(req, body);
      if (sessionId === "") {
        sendJson(res, 400, { ok: false, error: "sessionId required" });
        return;
      }
      /* `delete` is the archived row's way into the recoverable trash; the other
         two either put the session back or erase it afterwards. `detach` only
         sheds an archive flag whose log is already gone. */
      const result = action === "unarchive"
        ? await restoreArchivedSession(ctx, sessionId)
        : action === "detach"
          ? await detachMissingArchive(ctx, sessionId)
          : action === "forget"
            ? await forgetArchivedSession(ctx, sessionId)
            : await trashSession(ctx, sessionId);
      sendJson(res, result.ok ? 200 : 500, result);
      return;
    }
    const name = body !== null && typeof body.name === "string" ? body.name.trim() : "";
    if (name === "") {
      sendJson(res, 400, { ok: false, error: "entry name required" });
      return;
    }
    if (action === "restore") {
      const result = await restoreTrashEntry(ctx, name);
      sendJson(res, result.ok ? 200 : 500, result);
      return;
    }
    if (action === "purge") {
      sendJson(res, 200, await purgeTrashEntry(name, ctx));
      return;
    }
    sendJson(res, 400, { ok: false, error: "unknown action" });
  } catch (error) {
    sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

/** POST {} -> attach every session that belongs nowhere. */
export async function handleAdoptRequest(ctx, req, res) {
  if ((req.method ?? "POST").toUpperCase() !== "POST") {
    sendJson(res, 405, { ok: false, error: "method not allowed" });
    return;
  }
  if (!trustedOrigin(req)) {
    sendJson(res, 403, { ok: false, error: "origin not trusted" });
    return;
  }
  try {
    sendJson(res, 200, await adoptOrphanSessions(ctx));
  } catch (error) {
    sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

/* --------------------------- global AGENTS.md ---------------------------- *
 * Optional feature (default off on the Client): a Web editor for the file the
 * Host actually loads as user-global instructions, `<DSH_HOME>/AGENTS.md`.
 * The old custom-instructions plugin pointed at the profile's AGENTS.md, which
 * dsh-agent-instructions does not read; this feature follows the loader.
 *
 * The file can also be edited outside DSH, so a save carries the version the
 * editor started from; a mismatch is reported instead of silently overwriting.
 * Every overwrite keeps the previous content under `.wsr/instructions-history`.
 * ------------------------------------------------------------------------- */

function instructionFileVersion(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function decodeInstructionFile(buffer) {
  let text = buffer.toString("utf8");
  const hasBom = text.charCodeAt(0) === 0xfeff;
  if (hasBom) text = text.slice(1);
  return { text, hasBom };
}

function instructionFileEol(text) {
  return String(text).indexOf("\r\n") !== -1 ? "\r\n" : "\n";
}

function encodeInstructionFile(text, source) {
  let value = String(text).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (source.eol === "\r\n") value = value.replace(/\n/g, "\r\n");
  if (source.hasBom) value = "\uFEFF" + value;
  return Buffer.from(value, "utf8");
}

/** The editor always sees LF; the original EOL is restored when saving. */
function editableInstructionText(text) {
  return String(text).replace(/\r\n/g, "\n");
}

async function instructionFilePath() {
  return join(await dshHome(), GLOBAL_INSTRUCTIONS_FILE);
}

/**
 * Resolve a symlinked AGENTS.md to the file it points at, so saving replaces the
 * target instead of the link. A missing file stays at its own path.
 */
async function instructionIoPath(display) {
  try {
    const info = await lstat(display);
    if (info.isSymbolicLink()) return await realpath(display);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  return display;
}

async function readInstructionRaw(display) {
  const target = await instructionIoPath(display);
  let info;
  try {
    info = await statPath(target);
  } catch (error) {
    if (error?.code === "ENOENT") return { target, exists: false, buffer: Buffer.alloc(0) };
    throw error;
  }
  if (!info.isFile()) throw new Error(`global instructions path is not a regular file: ${display}`);
  if (info.size > INSTRUCTIONS_READ_LIMIT) throw new Error(`global instructions file is too large to edit: ${info.size} bytes`);
  return { target, exists: true, buffer: await readFile(target) };
}

function instructionSnapshot(display, raw, exists) {
  const decoded = decodeInstructionFile(raw);
  const eol = instructionFileEol(decoded.text);
  return {
    path: display,
    exists,
    content: editableInstructionText(decoded.text),
    version: exists ? instructionFileVersion(raw) : "",
    sizeBytes: raw.length,
    maxBytes: INSTRUCTIONS_MAX_BYTES,
    warnBytes: INSTRUCTIONS_WARN_BYTES,
    warning: raw.length > INSTRUCTIONS_WARN_BYTES,
    eol: eol === "\r\n" ? "crlf" : "lf",
    bom: decoded.hasBom,
  };
}

async function instructionsHistoryDirectory() {
  return join(await dshHome(), INSTRUCTIONS_HISTORY_DIR);
}

async function instructionHistoryList() {
  const directory = await instructionsHistoryDirectory();
  let names;
  try {
    names = await readdir(directory);
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  const entries = [];
  for (const name of names) {
    if (!/^\d+-[0-9a-f]{8}\.md$/.test(name)) continue;
    let info;
    try {
      info = await statPath(join(directory, name));
    } catch {
      continue;
    }
    if (!info.isFile()) continue;
    entries.push({ name, at: Number(name.slice(0, name.indexOf("-"))), sizeBytes: info.size });
  }
  entries.sort((a, b) => b.at - a.at || (a.name < b.name ? 1 : -1));
  return entries;
}

async function backupInstructionFile(buffer) {
  if (buffer.length === 0) return;
  const directory = await instructionsHistoryDirectory();
  await mkdir(directory, { recursive: true });
  const name = `${Date.now()}-${randomUUID().slice(0, 8)}.md`;
  await writeFile(join(directory, name), buffer, { flag: "wx" });
  const entries = await instructionHistoryList();
  for (const entry of entries.slice(INSTRUCTIONS_HISTORY_LIMIT)) {
    try {
      await rm(join(directory, entry.name), { force: true });
    } catch {
      /* an old backup that cannot be removed is harmless */
    }
  }
}

let instructionWriteTail = Promise.resolve();

/** Serialize in-process saves so two callers cannot both pass the version check. */
function withInstructionLock(task) {
  const run = instructionWriteTail.then(task, task);
  instructionWriteTail = run.then(() => undefined, () => undefined);
  return run;
}

/** Read `<DSH_HOME>/AGENTS.md`, including the metadata needed for a safe save. */
export async function readGlobalInstructions() {
  const display = await instructionFilePath();
  const raw = await readInstructionRaw(display);
  return {
    ok: true,
    ...instructionSnapshot(display, raw.buffer, raw.exists),
    history: (await instructionHistoryList()).slice(0, INSTRUCTIONS_HISTORY_LIMIT),
  };
}

/** Read one saved previous version into text; the caller decides whether to keep it. */
export async function readInstructionHistory(name) {
  if (typeof name !== "string" || !/^\d+-[0-9a-f]{8}\.md$/.test(name)) {
    return { ok: false, code: "invalid", error: "invalid history entry" };
  }
  try {
    const buffer = await readFile(join(await instructionsHistoryDirectory(), name));
    return { ok: true, name, content: editableInstructionText(decodeInstructionFile(buffer).text), sizeBytes: buffer.length, at: Number(name.slice(0, name.indexOf("-"))) };
  } catch {
    return { ok: false, code: "not-found", error: "history entry not found" };
  }
}

/**
 * Replace the global instructions after checking the version the editor read.
 *
 * `baseVersion` is the version returned by the last read (or the latest
 * conflict report); when the file changed in the meantime the save is refused
 * and the current snapshot is returned for the Client to resolve. Bytes are
 * written to a sibling temp file and renamed over the target; the previous
 * content is copied into the history first.
 */
export async function saveGlobalInstructions(content, baseVersion) {
  if (typeof content !== "string") return { ok: false, code: "invalid", error: "content must be a string" };
  if (typeof baseVersion !== "string") return { ok: false, code: "invalid", error: "baseVersion is required" };
  return withInstructionLock(async () => {
    const display = await instructionFilePath();
    const raw = await readInstructionRaw(display);
    const currentVersion = raw.exists ? instructionFileVersion(raw.buffer) : "";
    if (currentVersion !== baseVersion) {
      return {
        ok: false,
        code: "conflict",
        error: "AGENTS.md changed on disk",
        current: instructionSnapshot(display, raw.buffer, raw.exists),
        history: (await instructionHistoryList()).slice(0, INSTRUCTIONS_HISTORY_LIMIT),
      };
    }

    const currentDecoded = decodeInstructionFile(raw.buffer);
    const source = { hasBom: raw.exists ? currentDecoded.hasBom : false, eol: instructionFileEol(currentDecoded.text) };
    const output = encodeInstructionFile(content, source);
    if (output.length > INSTRUCTIONS_MAX_BYTES) {
      return { ok: false, code: "too-large", error: `AGENTS.md would be ${output.length} bytes; the limit is ${INSTRUCTIONS_MAX_BYTES}` };
    }

    if (raw.exists && output.equals(raw.buffer)) {
      return {
        ok: true,
        version: currentVersion,
        sizeBytes: raw.length,
        history: (await instructionHistoryList()).slice(0, INSTRUCTIONS_HISTORY_LIMIT),
      };
    }

    if (raw.exists) await backupInstructionFile(raw.buffer);
    await mkdir(dirname(raw.target), { recursive: true });
    const temporary = join(dirname(raw.target), `.AGENTS.md.${process.pid}-${randomUUID().slice(0, 8)}.tmp`);
    try {
      await writeFile(temporary, output, { flag: "wx" });
      if (!(await moveWithRetry(temporary, raw.target))) throw new Error("could not replace AGENTS.md");
    } catch (error) {
      try {
        await rm(temporary, { force: true });
      } catch {
        /* best effort */
      }
      throw error;
    }

    return {
      ok: true,
      version: instructionFileVersion(output),
      sizeBytes: output.length,
      savedAt: Date.now(),
      history: (await instructionHistoryList()).slice(0, INSTRUCTIONS_HISTORY_LIMIT),
    };
  });
}

/**
 * POST { action: "read" | "save" | "history", ... }
 *
 * The read/write feature is gated on the Client; this route only guards the
 * origin and serializes access to the one known global file.
 */
export async function handleInstructionsRequest(req, res) {
  if ((req.method ?? "POST").toUpperCase() !== "POST") {
    sendJson(res, 405, { ok: false, error: "method not allowed" });
    return;
  }
  if (!trustedOrigin(req)) {
    sendJson(res, 403, { ok: false, error: "origin not trusted" });
    return;
  }
  try {
    const body = await readJsonBody(req, INSTRUCTIONS_BODY_BYTES);
    const action = body !== null && body !== undefined && typeof body.action === "string" ? body.action : "read";
    if (action === "read") {
      sendJson(res, 200, await readGlobalInstructions());
      return;
    }
    if (action === "history") {
      const result = await readInstructionHistory(body !== null ? body.name : undefined);
      sendJson(res, result.ok ? 200 : (result.code === "invalid" ? 400 : 404), result);
      return;
    }
    if (action === "save") {
      const result = await saveGlobalInstructions(body !== null ? body.content : undefined, body !== null ? body.baseVersion : undefined);
      const status = result.ok ? 200 : result.code === "conflict" ? 409 : result.code === "too-large" ? 413 : 400;
      sendJson(res, status, result);
      return;
    }
    sendJson(res, 400, { ok: false, error: "unknown action" });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    sendJson(res, message === "request body too large" ? 413 : 500, { ok: false, error: message });
  }
}

/** POST { sessionId, workspaceId } -> move that session to another workspace. */
export async function handleMoveRequest(ctx, req, res) {
  if ((req.method ?? "POST").toUpperCase() !== "POST") {
    sendJson(res, 405, { ok: false, error: "method not allowed" });
    return;
  }
  if (!trustedOrigin(req)) {
    sendJson(res, 403, { ok: false, error: "origin not trusted" });
    return;
  }
  try {
    const body = await readJsonBody(req);
    const sessionId = sessionIdFrom(req, body);
    const workspaceId = body !== null && typeof body.workspaceId === "string" ? body.workspaceId.trim() : "";
    if (sessionId === "" || workspaceId === "") {
      sendJson(res, 400, { ok: false, error: "sessionId and workspaceId are required" });
      return;
    }
    const result = await moveSessionToWorkspace(ctx, sessionId, workspaceId);
    sendJson(res, result.ok ? 200 : (result.code === "session-live" ? 409 : 500), result);
  } catch (error) {
    sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

/** POST { query, refresh? } -> matching snippets across every session's transcript. */
export async function handleSearchRequest(ctx, req, res) {
  if ((req.method ?? "POST").toUpperCase() !== "POST") {
    sendJson(res, 405, { ok: false, error: "method not allowed" });
    return;
  }
  if (!trustedOrigin(req)) {
    sendJson(res, 403, { ok: false, error: "origin not trusted" });
    return;
  }
  try {
    const body = await readJsonBody(req);
    const query = body !== null && typeof body.query === "string" ? body.query : "";
    /* The panel's controls arrive as fields; typed `ws:` / `in:` / `role:` still
       work and the two are merged. */
    const result = await searchSessions(ctx, query, {
      refresh: body !== null && body.refresh === true,
      workspace: body !== null && typeof body.workspace === "string" ? body.workspace : "",
      session: body !== null && typeof body.session === "string" ? body.session : "",
      role: body !== null && typeof body.role === "string" ? body.role : "",
      date: body !== null && typeof body.date === "string" ? body.date : "",
    });
    sendJson(res, 200, result);
  } catch (error) {
    sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

/** POST { sessionId } -> token statistics for that session. */
export async function handleStatsRequest(ctx, req, res) {
  if ((req.method ?? "POST").toUpperCase() !== "POST") {
    sendJson(res, 405, { ok: false, error: "method not allowed" });
    return;
  }
  if (!trustedOrigin(req)) {
    sendJson(res, 403, { ok: false, error: "origin not trusted" });
    return;
  }
  try {
    const body = await readJsonBody(req);
    const sessionId = sessionIdFrom(req, body);
    if (sessionId === "") {
      sendJson(res, 400, { ok: false, error: "sessionId required" });
      return;
    }
    const result = await sessionStatistics(ctx, sessionId);
    sendJson(res, result.ok ? 200 : 404, result);
  } catch (error) {
    sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * Cordis entry point.
 *
 * `apply` itself must not wait for services: the Client half is served from this
 * same package, and a plugin whose row never applies still shows its sidebar
 * menu while none of its routes exist. So every capability is injected in its
 * own nested scope, and the health route reports what actually mounted - the
 * panel calls it to say "host plugin not loaded" instead of an empty 405.
 */
export function apply(ctx) {
  try {
    if (typeof ctx.inject !== "function") return;
    ctx.inject(["webServer"], (webCtx) => {
      const server = webCtx.webServer;
      if (server === undefined || server === null) return;
      webCtx.effect(() => server.register({
        kind: "exact",
        path: HEALTH_PATH,
        handler: (req, res) => sendJson(res, 200, {
          ok: true,
          version: HOST_VERSION,
          routes: { stats: statsMounted, trash: trashMounted, move: moveMounted, search: searchMounted, instructions: instructionsMounted },
        }),
      }), "ws-recency: health route");

      instructionsMounted = true;
      webCtx.effect(() => server.register({
        kind: "exact",
        path: INSTRUCTIONS_PATH,
        handler: (req, res) => handleInstructionsRequest(req, res),
      }), "ws-recency: instructions route");

      webCtx.inject(["sessionPersistence"], (statsCtx) => {
        statsMounted = true;
        webCtx.effect(() => server.register({
          kind: "exact",
          path: STATS_SESSION_PATH,
          handler: (req, res) => handleStatsRequest(statsCtx, req, res),
        }), "ws-recency: stats route");
      });

      webCtx.inject(["sessionPersistence", "workspaceRegistry", "sessions"], (moveCtx) => {
        moveMounted = true;
        webCtx.effect(() => server.register({
          kind: "exact",
          path: MOVE_SESSION_PATH,
          handler: (req, res) => handleMoveRequest(moveCtx, req, res),
        }), "ws-recency: move route");
        webCtx.effect(() => server.register({
          kind: "exact",
          path: TRASH_LIST_PATH,
          handler: (req, res) => handleTrashListRequest(moveCtx, req, res),
        }), "ws-recency: trash route");
        webCtx.effect(() => server.register({
          kind: "exact",
          path: ADOPT_SESSION_PATH,
          handler: (req, res) => handleAdoptRequest(moveCtx, req, res),
        }), "ws-recency: adopt route");
      });

      webCtx.inject(["sessionPersistence", "workspaceRegistry"], (searchCtx) => {
        searchMounted = true;
        webCtx.effect(() => server.register({
          kind: "exact",
          path: SEARCH_CONTENT_PATH,
          handler: (req, res) => handleSearchRequest(searchCtx, req, res),
        }), "ws-recency: search route");
      });

      webCtx.inject(["sessionPersistence"], (handoffCtx) => {
        webCtx.effect(() => server.register({
          kind: "exact",
          path: HANDOFF_PATH,
          handler: (req, res) => handleHandoffRequest(handoffCtx, req, res),
        }), "ws-recency: handoff route");
      });

      webCtx.inject(["sessionPersistence", "workspaceRegistry", "sessions"], (trashCtx) => {
        trashMounted = true;
        webCtx.effect(() => server.register({
          kind: "exact",
          path: TRASH_SESSION_PATH,
          handler: (req, res) => handleTrashRequest(trashCtx, req, res),
        }), "ws-recency: trash route");
      });
    });
  } catch {
    /* a headless profile simply gets no routes */
  }
}

let statsMounted = false;
let trashMounted = false;
let moveMounted = false;
let searchMounted = false;
let instructionsMounted = false;
