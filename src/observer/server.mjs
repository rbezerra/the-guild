import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isValidQuestId,
  isValidRepoSlug,
  listQuestsEnriched,
  loadObserverSecrets,
  loadQuestDetail,
  readQuestArtifactPreview,
  resolveQuestDirectory,
} from "./reader.mjs";
import { createQuestWatcher } from "./watcher.mjs";

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "public");
const SSE_HEARTBEAT_MS = 15000;

const STATIC_ASSETS = Object.freeze({
  "styles.css": "text/css; charset=utf-8",
  "viewmodel.js": "application/javascript; charset=utf-8",
  "markdown.js": "application/javascript; charset=utf-8",
  "sprites.js": "application/javascript; charset=utf-8",
  "app.js": "application/javascript; charset=utf-8",
});

const SECURITY_HEADERS = Object.freeze({
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'",
});

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const WILDCARD_HOSTS = new Set(["0.0.0.0", "::"]);

export function isLoopbackHost(host) {
  if (typeof host !== "string") {
    return false;
  }
  const normalized = host.trim().replace(/^\[|\]$/g, "").toLowerCase();
  return LOOPBACK_HOSTS.has(normalized);
}

function parseHostHeader(rawHost) {
  if (typeof rawHost !== "string") {
    return null;
  }
  const trimmed = rawHost.trim();
  if (!trimmed || /[\s/@\\]/.test(trimmed)) {
    return null;
  }

  // IPv6 bracketed form: [::1] or [::1]:4173
  if (trimmed.startsWith("[")) {
    const match = trimmed.match(/^\[([^\]]+)\](?::(\d+))?$/);
    if (!match) {
      return null;
    }
    return {
      hostname: match[1].toLowerCase(),
      port: match[2] ?? null,
    };
  }

  const colonIdx = trimmed.indexOf(":");
  if (colonIdx === -1) {
    return { hostname: trimmed.toLowerCase(), port: null };
  }
  if (trimmed.indexOf(":", colonIdx + 1) !== -1) {
    // Unbracketed multi-colon IPv6 in Host header is invalid per RFC 9110
    return null;
  }
  const hostname = trimmed.slice(0, colonIdx).toLowerCase();
  const port = trimmed.slice(colonIdx + 1);
  if (!hostname || !/^\d+$/.test(port)) {
    return null;
  }
  return { hostname, port };
}

/**
 * Validates HTTP `Host` header to block DNS-rebinding attacks against the local observer.
 */
export function isHostHeaderAllowed(hostHeader, boundHost, boundPort) {
  const parsed = parseHostHeader(hostHeader);
  if (!parsed) {
    return false;
  }

  const normBound = String(boundHost ?? "127.0.0.1")
    .trim()
    .replace(/^\[|\]$/g, "")
    .toLowerCase();

  let allowedHosts;
  if (LOOPBACK_HOSTS.has(normBound)) {
    allowedHosts = LOOPBACK_HOSTS;
  } else if (WILDCARD_HOSTS.has(normBound)) {
    allowedHosts = new Set([...LOOPBACK_HOSTS, normBound]);
  } else {
    allowedHosts = new Set([normBound]);
  }

  if (!allowedHosts.has(parsed.hostname)) {
    return false;
  }

  if (parsed.port !== null && Number.isInteger(boundPort) && boundPort > 0) {
    if (parsed.port !== String(boundPort)) {
      return false;
    }
  }

  return true;
}

function sendJson(res, status, payload, { headOnly = false, extraHeaders = {} } = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body, "utf8"),
    ...extraHeaders,
  });
  if (headOnly) {
    res.end();
  } else {
    res.end(body);
  }
}

function sendStaticFile(res, filePath, contentType, { headOnly = false } = {}) {
  let buf;
  try {
    buf = fs.readFileSync(filePath);
  } catch {
    sendJson(res, 404, { error: "Asset not found", code: "NOT_FOUND" }, { headOnly });
    return;
  }
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    "Content-Type": contentType,
    "Cache-Control": "no-cache",
    "Content-Length": buf.length,
  });
  if (headOnly) {
    res.end();
  } else {
    res.end(buf);
  }
}

function writeSseFrame(res, { event, id = null, data }) {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  let frame = "";
  // Strict SSE `id:` framing contract: emit `id:` ONLY on `event: chronicle` frames
  if (event === "chronicle" && Number.isInteger(id)) {
    frame += `id: ${id}\n`;
  }
  frame += `event: ${event}\n`;
  frame += `data: ${JSON.stringify(data)}\n\n`;
  res.write(frame);
}

function parseNonNegativeInt(raw) {
  if (raw === null || raw === undefined || raw === "") {
    return { ok: true, value: 0, provided: false };
  }
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) {
    return { ok: false, value: 0, provided: true };
  }
  const num = Number(str);
  if (!Number.isSafeInteger(num) || num < 0) {
    return { ok: false, value: 0, provided: true };
  }
  return { ok: true, value: num, provided: true };
}

function formatHostForUrl(host) {
  const clean = String(host).replace(/^\[|\]$/g, "");
  return clean.includes(":") ? `[${clean}]` : clean;
}

/**
 * Creates the zero-dependency read-only loopback HTTP + SSE observer server.
 */
export function createObserverServer({
  guildRoot,
  host = "127.0.0.1",
  port = 4173,
  pollIntervalMs = 1000,
  secretValues = null,
  lockOptions = {},
} = {}) {
  if (!guildRoot) {
    throw new Error("createObserverServer requires guildRoot");
  }

  const resolvedGuildRoot = path.resolve(guildRoot);
  const guildRootName = path.basename(resolvedGuildRoot);
  const watcher = createQuestWatcher({
    guildRoot: resolvedGuildRoot,
    pollIntervalMs,
    secretValues,
    lockOptions,
  });

  const sseClients = new Set();
  let boundAddress = null;
  let stopped = false;

  function getSecrets() {
    return secretValues ?? loadObserverSecrets(resolvedGuildRoot);
  }

  async function handleSseStream(req, res, url, headOnly) {
    const questId = url.searchParams.get("questId") || null;
    const repo = url.searchParams.get("repo") || null;

    if (questId && !isValidQuestId(questId)) {
      sendJson(res, 400, { error: "Invalid questId parameter.", code: "INVALID_QUEST_ID" }, { headOnly });
      return;
    }
    if (repo && !isValidRepoSlug(repo)) {
      sendJson(res, 400, { error: "Invalid repo parameter.", code: "INVALID_REPO_SLUG" }, { headOnly });
      return;
    }

    const rawSinceQuery = url.searchParams.get("sinceSeq");
    const rawLastEventId = req.headers["last-event-id"];
    const sinceParsed =
      rawSinceQuery !== null && rawSinceQuery !== ""
        ? parseNonNegativeInt(rawSinceQuery)
        : parseNonNegativeInt(rawLastEventId);

    if (!sinceParsed.ok && rawSinceQuery !== null && rawSinceQuery !== "") {
      sendJson(res, 400, { error: "Invalid sinceSeq parameter.", code: "INVALID_SINCE_SEQ" }, { headOnly });
      return;
    }
    const sinceSeq = sinceParsed.ok ? sinceParsed.value : 0;

    if (headOnly) {
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.end();
      return;
    }

    let questUnsubscribe = null;
    let initialQuestSnapshot = null;
    let readyForLiveFrames = false;
    const pendingQuestDeltas = [];

    const emitQuestDelta = (delta) => {
      if (!delta || typeof delta !== "object") {
        return;
      }
      if (delta.type === "event") {
        writeSseFrame(res, {
          event: "chronicle",
          id: delta.payload?.seq,
          data: delta.payload,
        });
      } else if (delta.type === "state") {
        writeSseFrame(res, { event: "state", data: delta.payload });
      } else if (delta.type === "artifacts") {
        writeSseFrame(res, { event: "artifacts", data: delta.payload });
      } else if (delta.type === "reset") {
        writeSseFrame(res, { event: "reset", data: delta.payload });
      } else if (delta.type === "removed") {
        writeSseFrame(res, { event: "removed", data: delta.payload });
      }
    };

    const onQuestDelta = (delta) => {
      if (!readyForLiveFrames) {
        pendingQuestDeltas.push(delta);
        return;
      }
      emitQuestDelta(delta);
    };

    if (questId) {
      const subRes = await watcher.subscribeQuest(questId, onQuestDelta, {
        repoSlugFilter: repo,
      });
      if (!subRes.ok) {
        sendJson(res, subRes.status, {
          error: subRes.error,
          code: subRes.code,
          ...(subRes.matches ? { matches: subRes.matches } : {}),
        });
        return;
      }
      questUnsubscribe = subRes.unsubscribe;
      initialQuestSnapshot = subRes.initial;
    }

    res.writeHead(200, {
      ...SECURITY_HEADERS,
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    const onQuestsUpdate = (quests) => {
      if (!readyForLiveFrames) {
        return;
      }
      writeSseFrame(res, { event: "quest_list", data: { quests } });
    };
    watcher.on("quests", onQuestsUpdate);

    const heartbeatTimer = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(": heartbeat\n\n");
      }
    }, SSE_HEARTBEAT_MS);
    if (typeof heartbeatTimer.unref === "function") {
      heartbeatTimer.unref();
    }

    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) {
        return;
      }
      cleanedUp = true;
      clearInterval(heartbeatTimer);
      watcher.off("quests", onQuestsUpdate);
      if (questUnsubscribe) {
        questUnsubscribe();
        questUnsubscribe = null;
      }
      sseClients.delete(clientRecord);
    };

    const clientRecord = {
      res,
      close() {
        cleanup();
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      },
    };
    sseClients.add(clientRecord);

    req.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);

    // Emit initial quest_list frame (no `id:`)
    const quests = await listQuestsEnriched(resolvedGuildRoot, {
      secretValues: getSecrets(),
      lockOptions,
    });
    if (cleanedUp) {
      return;
    }
    writeSseFrame(res, { event: "quest_list", data: { quests } });

    // Emit initial quest snapshot / incremental chronicle catch-up
    if (initialQuestSnapshot) {
      const { viewModel, events, artifacts, lastSeq } = initialQuestSnapshot;
      if (sinceSeq > 0 && sinceSeq <= lastSeq) {
        writeSseFrame(res, {
          event: "snapshot",
          data: { viewModel, artifacts, lastSeq, incremental: true },
        });
        for (const ev of events) {
          if (Number.isInteger(ev?.seq) && ev.seq > sinceSeq) {
            writeSseFrame(res, {
              event: "chronicle",
              id: ev.seq,
              data: ev,
            });
          }
        }
      } else {
        writeSseFrame(res, {
          event: "snapshot",
          data: { viewModel, events, artifacts, lastSeq, incremental: false },
        });
      }
    }

    readyForLiveFrames = true;
    while (pendingQuestDeltas.length > 0 && !cleanedUp) {
      emitQuestDelta(pendingQuestDeltas.shift());
    }
  }

  async function handleRequest(req, res) {
    const activeBoundPort = boundAddress?.port ?? port;

    // 1. Validate Host header before routing (DNS rebinding protection)
    if (!isHostHeaderAllowed(req.headers.host, host, activeBoundPort)) {
      sendJson(res, 403, {
        error: "Forbidden Host header.",
        code: "FORBIDDEN_HOST",
      });
      return;
    }

    // 2. Enforce strictly read-only HTTP methods
    const method = (req.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      sendJson(
        res,
        405,
        {
          error: "Visual Observer is strictly read-only. Only GET and HEAD are allowed.",
          code: "METHOD_NOT_ALLOWED",
        },
        { extraHeaders: { Allow: "GET, HEAD" } }
      );
      return;
    }
    const headOnly = method === "HEAD";

    let url;
    try {
      url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    } catch {
      sendJson(res, 400, { error: "Malformed request URL.", code: "BAD_REQUEST" }, { headOnly });
      return;
    }

    const pathname = url.pathname;

    // Static frontend routes
    if (pathname === "/" || pathname === "/index.html") {
      sendStaticFile(res, path.join(PUBLIC_DIR, "index.html"), "text/html; charset=utf-8", {
        headOnly,
      });
      return;
    }

    if (pathname.startsWith("/assets/")) {
      const assetName = pathname.slice("/assets/".length);
      if (Object.hasOwn(STATIC_ASSETS, assetName)) {
        sendStaticFile(res, path.join(PUBLIC_DIR, assetName), STATIC_ASSETS[assetName], {
          headOnly,
        });
        return;
      }
      sendJson(res, 404, { error: "Static asset not found.", code: "NOT_FOUND" }, { headOnly });
      return;
    }

    // API routes
    if (pathname === "/api/health") {
      sendJson(
        res,
        200,
        {
          ok: true,
          mode: "read-only",
          guildRootName,
        },
        { headOnly }
      );
      return;
    }

    if (pathname === "/api/quests") {
      const quests = await listQuestsEnriched(resolvedGuildRoot, {
        secretValues: getSecrets(),
        lockOptions,
      });
      sendJson(res, 200, { quests }, { headOnly });
      return;
    }

    if (pathname === "/api/stream") {
      await handleSseStream(req, res, url, headOnly);
      return;
    }

    // /api/quests/:questId[/events|/artifact]
    if (pathname.startsWith("/api/quests/")) {
      const tail = pathname.slice("/api/quests/".length);
      const parts = tail.split("/");
      let rawQuestId;
      try {
        rawQuestId = decodeURIComponent(parts[0] || "");
      } catch {
        sendJson(res, 400, { error: "Invalid questId encoding.", code: "INVALID_QUEST_ID" }, { headOnly });
        return;
      }

      if (!isValidQuestId(rawQuestId)) {
        sendJson(res, 400, { error: "Invalid questId parameter.", code: "INVALID_QUEST_ID" }, { headOnly });
        return;
      }

      const repoFilter = url.searchParams.get("repo") || null;
      if (repoFilter && !isValidRepoSlug(repoFilter)) {
        sendJson(res, 400, { error: "Invalid repo parameter.", code: "INVALID_REPO_SLUG" }, { headOnly });
        return;
      }

      // GET /api/quests/:questId
      if (parts.length === 1) {
        const detail = await loadQuestDetail(resolvedGuildRoot, rawQuestId, {
          repoSlugFilter: repoFilter,
          secretValues: getSecrets(),
          lockOptions,
        });
        if (!detail.ok) {
          sendJson(
            res,
            detail.status,
            {
              error: detail.error,
              code: detail.code,
              ...(detail.matches ? { matches: detail.matches } : {}),
            },
            { headOnly }
          );
          return;
        }
        sendJson(
          res,
          200,
          {
            viewModel: detail.viewModel,
            events: detail.events,
            artifacts: detail.artifacts,
            lastSeq: detail.lastSeq,
          },
          { headOnly }
        );
        return;
      }

      // GET /api/quests/:questId/events?sinceSeq=<N>
      if (parts.length === 2 && parts[1] === "events") {
        const sinceParsed = parseNonNegativeInt(url.searchParams.get("sinceSeq"));
        if (!sinceParsed.ok) {
          sendJson(
            res,
            400,
            { error: "sinceSeq must be a non-negative integer.", code: "INVALID_SINCE_SEQ" },
            { headOnly }
          );
          return;
        }
        const detail = await loadQuestDetail(resolvedGuildRoot, rawQuestId, {
          repoSlugFilter: repoFilter,
          secretValues: getSecrets(),
          lockOptions,
        });
        if (!detail.ok) {
          sendJson(
            res,
            detail.status,
            {
              error: detail.error,
              code: detail.code,
              ...(detail.matches ? { matches: detail.matches } : {}),
            },
            { headOnly }
          );
          return;
        }
        const filtered = detail.events.filter((ev) => (ev?.seq ?? 0) > sinceParsed.value);
        sendJson(
          res,
          200,
          {
            events: filtered,
            lastSeq: detail.lastSeq,
          },
          { headOnly }
        );
        return;
      }

      // GET /api/quests/:questId/artifact?path=<relPath>
      if (parts.length === 2 && parts[1] === "artifact") {
        const relPath = url.searchParams.get("path");
        if (relPath === null || relPath.length === 0) {
          sendJson(
            res,
            400,
            { error: "Missing required ?path=<relPath> query parameter.", code: "MISSING_PATH" },
            { headOnly }
          );
          return;
        }

        const resolved = resolveQuestDirectory(resolvedGuildRoot, rawQuestId, repoFilter);
        if (resolved.status === "not_found") {
          sendJson(
            res,
            404,
            { error: `Quest not found: ${rawQuestId}`, code: "NOT_FOUND" },
            { headOnly }
          );
          return;
        }
        if (resolved.status === "ambiguous") {
          sendJson(
            res,
            409,
            {
              error: `Quest "${rawQuestId}" exists in multiple repositories.`,
              code: "AMBIGUOUS_QUEST_ID",
              matches: resolved.matches.map((m) => m.repoSlug),
            },
            { headOnly }
          );
          return;
        }
        if (resolved.status !== "ok") {
          sendJson(res, 400, { error: "Invalid quest lookup.", code: "INVALID_QUEST_ID" }, { headOnly });
          return;
        }

        const preview = readQuestArtifactPreview(resolved.questDir, relPath, {
          secretValues: getSecrets(),
        });
        if (!preview.ok) {
          sendJson(
            res,
            preview.status,
            { error: preview.error, code: preview.code },
            { headOnly }
          );
          return;
        }
        sendJson(res, 200, preview, { headOnly });
        return;
      }
    }

    sendJson(res, 404, { error: "Route not found.", code: "NOT_FOUND" }, { headOnly });
  }

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: err?.message || "Internal observer error",
          code: "INTERNAL_ERROR",
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  async function start() {
    if (stopped) {
      throw new Error("Observer server has already been stopped.");
    }
    await watcher.start();

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, host);
    });

    const addr = server.address();
    const resolvedPort = typeof addr === "object" && addr ? addr.port : port;
    const url = `http://${formatHostForUrl(host)}:${resolvedPort}`;
    boundAddress = { host, port: resolvedPort, url };
    return boundAddress;
  }

  async function stop() {
    if (stopped) {
      return;
    }
    stopped = true;

    for (const client of [...sseClients]) {
      client.close();
    }
    sseClients.clear();

    watcher.close();

    if (server.listening) {
      await new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === "function") {
          server.closeAllConnections();
        }
      });
    }
    boundAddress = null;
  }

  function getAddress() {
    return boundAddress ? { ...boundAddress } : null;
  }

  return {
    server,
    watcher,
    start,
    stop,
    getAddress,
  };
}
