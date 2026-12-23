const MIN_SECRET_LENGTH = 8;
const LINE_BUFFER_CAP_BYTES = 65536;
const LINE_OVERLAP_TAIL_BYTES = 256;
const PEM_BUFFER_CAP_BYTES = 32768;

const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const PEM_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;
const PEM_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

const PATTERN_SCRUBBERS = [
  {
    re: /(?:postgres|postgresql):\/\/[^:\s/]+:[^@\s]+@/g,
    replace: (match) => {
      const schemeEnd = match.indexOf("://") + 3;
      return `${match.slice(0, schemeEnd)}[REDACTED]@`;
    },
  },
  { re: PEM_BLOCK_RE, replace: "[REDACTED]" },
  { re: /(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, replace: "[REDACTED]" },
  { re: /github_pat_[A-Za-z0-9_]{20,}/g, replace: "[REDACTED]" },
  { re: /\bsk-[A-Za-z0-9_-]{16,}/g, replace: "[REDACTED]" },
  { re: /AIza[0-9A-Za-z_-]{20,}/g, replace: "[REDACTED]" },
  { re: /\bya29\.[A-Za-z0-9._-]{20,}/g, replace: "[REDACTED]" },
  { re: /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/g, replace: "$1[REDACTED]" },
];

const ALWAYS_SECRET_ENV_NAMES = ["GH_TOKEN", "GITHUB_TOKEN"];

function lookupEnvValue(env, name) {
  if (!env || typeof env !== "object") {
    return undefined;
  }
  if (Object.prototype.hasOwnProperty.call(env, name)) {
    return env[name];
  }
  if (process.platform === "win32") {
    const upper = name.toUpperCase();
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === upper) {
        return env[key];
      }
    }
  }
  return undefined;
}

/**
 * Collects non-empty secret values (>= 8 chars) from an environment object.
 * Always checks GH_TOKEN and GITHUB_TOKEN in addition to `secretNames`.
 */
export function collectSecretValues(env, secretNames = []) {
  const names = new Set(ALWAYS_SECRET_ENV_NAMES);
  for (const name of secretNames ?? []) {
    if (typeof name === "string" && name.length > 0) {
      names.add(name);
    }
  }

  const values = new Set();
  for (const name of names) {
    const val = lookupEnvValue(env, name);
    if (typeof val === "string" && val.length >= MIN_SECRET_LENGTH) {
      values.add(val);
    }
  }
  return [...values];
}

function expandSecretVariants(secretValues) {
  const variants = new Set();
  for (const val of secretValues ?? []) {
    if (typeof val !== "string" || val.length < MIN_SECRET_LENGTH) {
      continue;
    }
    variants.add(val);
    variants.add(JSON.stringify(val).slice(1, -1));
    try {
      variants.add(encodeURIComponent(val));
    } catch {
      // Ignore malformed lone surrogates in encodeURIComponent
    }
  }
  // Replace longest variants first so escaped/longer matches aren't partially torn.
  return [...variants].sort((a, b) => b.length - a.length);
}

/**
 * Redacts known credential patterns, PEM private key blocks, DB credentials in URLs,
 * and registered secret values (literal, JSON-escaped, and URL-encoded forms >= 8 chars).
 */
export function redact(text, secretValues = []) {
  if (text === null || text === undefined) {
    return "";
  }
  let out = typeof text === "string" ? text : String(text);

  const variants = expandSecretVariants(secretValues);
  for (const variant of variants) {
    if (out.includes(variant)) {
      out = out.replaceAll(variant, "[REDACTED]");
    }
  }

  for (const { re, replace } of PATTERN_SCRUBBERS) {
    out = typeof replace === "function" ? out.replace(re, replace) : out.replace(re, replace);
  }

  return out;
}

function splitTailByUtf8Bytes(str, targetTailBytes) {
  let bytes = 0;
  let idx = str.length;
  while (idx > 0 && bytes < targetTailBytes) {
    const code = str.charCodeAt(idx - 1);
    let charStart = idx - 1;
    // Keep UTF-16 surrogate pairs intact.
    if (code >= 0xdc00 && code <= 0xdfff && idx - 2 >= 0) {
      const high = str.charCodeAt(idx - 2);
      if (high >= 0xd800 && high <= 0xdbff) {
        charStart = idx - 2;
      }
    }
    bytes += Buffer.byteLength(str.slice(charStart, idx), "utf8");
    idx = charStart;
  }
  return [str.slice(0, idx), str.slice(idx)];
}

function chunkToString(chunk) {
  if (chunk === null || chunk === undefined) {
    return "";
  }
  if (typeof chunk === "string") {
    return chunk;
  }
  if (Buffer.isBuffer(chunk)) {
    return chunk.toString("utf8");
  }
  if (ArrayBuffer.isView(chunk)) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("utf8");
  }
  return String(chunk);
}

/**
 * Creates a stateful line- and PEM-block-aware redacting transform.
 * Buffers incomplete lines up to 65536 bytes (retaining a 256-byte overlap tail
 * on forced flush) and buffers active PEM private key blocks up to 32768 bytes.
 */
export function createRedactingLineTransform(secretValues = [], onLine = null) {
  let lineBuffer = "";
  let inPem = false;
  let pemBuffer = "";
  let pemBytes = 0;

  function emitLine(rawText, emitted) {
    const scrubbed = redact(rawText, secretValues);
    for (const part of scrubbed.split("\n")) {
      const clean = part.endsWith("\r") ? part.slice(0, -1) : part;
      emitted.push(clean);
      if (typeof onLine === "function") {
        onLine(clean);
      }
    }
  }

  function flushPemBuffer(emitted) {
    if (!pemBuffer) {
      inPem = false;
      pemBytes = 0;
      return;
    }
    const content = pemBuffer.endsWith("\n") ? pemBuffer.slice(0, -1) : pemBuffer;
    pemBuffer = "";
    pemBytes = 0;
    inPem = false;
    emitLine(content, emitted);
  }

  function processLine(line, emitted) {
    const cleanLine = line.endsWith("\r") ? line.slice(0, -1) : line;

    if (inPem) {
      const addition = `${cleanLine}\n`;
      pemBuffer += addition;
      pemBytes += Buffer.byteLength(addition, "utf8");
      if (PEM_END_RE.test(cleanLine) || pemBytes >= PEM_BUFFER_CAP_BYTES) {
        flushPemBuffer(emitted);
      }
      return;
    }

    const beginMatch = PEM_BEGIN_RE.exec(cleanLine);
    if (beginMatch) {
      const afterBegin = cleanLine.slice(beginMatch.index + beginMatch[0].length);
      if (!PEM_END_RE.test(afterBegin)) {
        inPem = true;
        pemBuffer = `${cleanLine}\n`;
        pemBytes = Buffer.byteLength(pemBuffer, "utf8");
        if (pemBytes >= PEM_BUFFER_CAP_BYTES) {
          flushPemBuffer(emitted);
        }
        return;
      }
    }

    emitLine(cleanLine, emitted);
  }

  return {
    push(chunk) {
      const emitted = [];
      const text = chunkToString(chunk);
      if (!text) {
        return emitted;
      }

      lineBuffer += text;

      let nlIdx = lineBuffer.indexOf("\n");
      while (nlIdx !== -1) {
        const line = lineBuffer.slice(0, nlIdx);
        lineBuffer = lineBuffer.slice(nlIdx + 1);
        processLine(line, emitted);
        nlIdx = lineBuffer.indexOf("\n");
      }

      while (Buffer.byteLength(lineBuffer, "utf8") >= LINE_BUFFER_CAP_BYTES) {
        const [head, tail] = splitTailByUtf8Bytes(lineBuffer, LINE_OVERLAP_TAIL_BYTES);
        if (!head) {
          break;
        }
        lineBuffer = tail;
        processLine(head, emitted);
      }

      return emitted;
    },

    flush() {
      const emitted = [];
      if (lineBuffer.length > 0) {
        const remainder = lineBuffer;
        lineBuffer = "";
        processLine(remainder, emitted);
      }
      if (inPem) {
        flushPemBuffer(emitted);
      }
      return emitted;
    },
  };
}
