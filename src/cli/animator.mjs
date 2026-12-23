import { formatGold } from "../core/usage.mjs";
import {
  OVERLAYS,
  PERSONAS,
  STAGE_BADGES,
  STAGE_ORDER,
  computeEncounterHp,
  getFlavorCopy,
} from "./personas.mjs";

const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_ESC_2BYTE_RE = /\x1b[@-Z\\-_]/g;

// oxlint-disable-next-line eslint/no-misleading-character-class
const ZERO_WIDTH_STRIP_RE = /[\u200c\u200d\ufe00-\ufe0f\ufeff\u00ad]/g;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/g;

const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";
const GREEN = "\x1b[92m";
const AMBER = "\x1b[33m";
const RED = "\x1b[1;91m";
const RESET = "\x1b[0m";

const COMPACT_SPINNER_UNICODE = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const COMPACT_SPINNER_ASCII = ["|", "/", "-", "\\"];

// Emoji-presentation / double-width BMP code points inside U+2300-U+2BFF
// (keeps single-width text symbols like ✓ U+2713, ✗ U+2717, ✦ U+2726, ♪ U+266A at width 1).
const WIDE_BMP_EMOJI_SET = new Set([
  0x231a, 0x231b, 0x23e9, 0x23ea, 0x23eb, 0x23ec, 0x23f0, 0x23f3,
  0x25fd, 0x25fe,
  0x2614, 0x2615, 0x2648, 0x2649, 0x264a, 0x264b, 0x264c, 0x264d,
  0x264e, 0x264f, 0x2650, 0x2651, 0x2652, 0x2653, 0x267f, 0x2693,
  0x26a1, 0x26aa, 0x26ab, 0x26bd, 0x26be, 0x26c4, 0x26c5, 0x26ce,
  0x26d4, 0x26ea, 0x26f2, 0x26f3, 0x26f5, 0x26fa, 0x26fd,
  0x2705, 0x270a, 0x270b, 0x2728, 0x274c, 0x274e, 0x2753, 0x2754,
  0x2755, 0x2757, 0x2795, 0x2796, 0x2797, 0x27b0, 0x27bf,
  0x2b1b, 0x2b1c, 0x2b50, 0x2b55,
]);

/**
 * Strips ANSI CSI, OSC, and stray 2-byte ESC sequences from a string.
 */
export function stripAnsi(str) {
  if (str === null || str === undefined) {
    return "";
  }
  return String(str)
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_ESC_2BYTE_RE, "");
}

/**
 * Sanitizes untrusted text for safe single-line terminal rendering:
 * strips ANSI escapes, zero-width variation selectors & ZWJ, replaces control
 * characters and whitespace newlines/tabs with single spaces, and collapses spaces.
 */
export function sanitizeTerminalText(str) {
  if (str === null || str === undefined) {
    return "";
  }
  return stripAnsi(String(str))
    .replace(ZERO_WIDTH_STRIP_RE, "")
    .replace(CONTROL_CHARS_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizeLogLine(str) {
  if (str === null || str === undefined) {
    return "";
  }
  return stripAnsi(String(str))
    .replace(ZERO_WIDTH_STRIP_RE, "")
    .replace(/\t/g, "  ")
    .replace(CONTROL_CHARS_RE, " ");
}

/**
 * Returns the terminal cell display width (0, 1, or 2) of a Unicode code point.
 */
export function charDisplayWidth(codePoint) {
  if (!Number.isInteger(codePoint) || codePoint < 0) {
    return 0;
  }

  // C0 / C1 control characters
  if (codePoint < 0x20 || (codePoint >= 0x7f && codePoint < 0xa0)) {
    return 0;
  }

  // Zero-width formatters, variation selectors, and combining diacritical marks
  if (
    codePoint === 0x00ad ||
    (codePoint >= 0x0300 && codePoint <= 0x036f) ||
    (codePoint >= 0x1ab0 && codePoint <= 0x1aff) ||
    (codePoint >= 0x1dc0 && codePoint <= 0x1dff) ||
    (codePoint >= 0x200b && codePoint <= 0x200f) ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2060 && codePoint <= 0x206f) ||
    (codePoint >= 0x20d0 && codePoint <= 0x20ff) ||
    (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
    (codePoint >= 0xfe20 && codePoint <= 0xfe2f) ||
    codePoint === 0xfeff ||
    (codePoint >= 0xe0100 && codePoint <= 0xe01ef)
  ) {
    return 0;
  }

  // Astral-plane emojis and supplementary CJK ideographs
  if (codePoint >= 0x1f000) {
    return 2;
  }

  // Emoji-presentation BMP symbols
  if (WIDE_BMP_EMOJI_SET.has(codePoint)) {
    return 2;
  }

  // East Asian Wide and Fullwidth ranges
  if (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    codePoint === 0x2329 ||
    codePoint === 0x232a ||
    (codePoint >= 0x2e80 && codePoint <= 0x303e) ||
    (codePoint >= 0x3040 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6)
  ) {
    return 2;
  }

  return 1;
}

/**
 * Calculates total terminal column display width of a string (ignoring ANSI SGR/CSI).
 */
export function visibleWidth(str) {
  const plain = stripAnsi(str);
  let width = 0;
  for (const ch of plain) {
    width += charDisplayWidth(ch.codePointAt(0));
  }
  return width;
}

/**
 * Sanitizes and truncates text at code-point boundaries so `visibleWidth(result) <= maxCols`,
 * never splitting surrogate pairs or overflowing narrow viewports.
 */
export function clampVisibleWidth(str, maxCols, ellipsis = "...") {
  const limit = Math.max(0, Math.floor(Number(maxCols) || 0));
  if (limit === 0) {
    return "";
  }

  const clean = sanitizeTerminalText(str);
  if (visibleWidth(clean) <= limit) {
    return clean;
  }

  const cleanEllipsis = sanitizeTerminalText(ellipsis);
  const ellipsisWidth = visibleWidth(cleanEllipsis);

  if (ellipsisWidth === 0 || limit <= ellipsisWidth) {
    let out = "";
    let width = 0;
    for (const ch of clean) {
      const cw = charDisplayWidth(ch.codePointAt(0));
      if (width + cw > limit) {
        break;
      }
      out += ch;
      width += cw;
    }
    return out;
  }

  const contentBudget = limit - ellipsisWidth;
  let out = "";
  let width = 0;
  for (const ch of clean) {
    const cw = charDisplayWidth(ch.codePointAt(0));
    if (width + cw > contentBudget) {
      break;
    }
    out += ch;
    width += cw;
  }

  return `${out.trimEnd()}${cleanEllipsis}`;
}

/**
 * Detects terminal animation, color, Unicode, and column capabilities safely.
 */
export function detectTerminalCapabilities({
  stream,
  env = process.env,
  platform = process.platform,
  noAnim = false,
} = {}) {
  const safeEnv = env && typeof env === "object" ? env : {};
  const isTTY = Boolean(stream?.isTTY);
  const isCI = safeEnv.CI === "true" || safeEnv.CI === "1";
  const isDumb = safeEnv.TERM === "dumb";
  const envNoAnim = safeEnv.GUILD_NO_ANIM === "1";

  const animated = !noAnim && !envNoAnim && !isCI && !isDumb && isTTY;

  const noColor = safeEnv.NO_COLOR !== undefined && safeEnv.NO_COLOR !== "";
  let color = false;
  if (!noColor && !isDumb) {
    if (
      safeEnv.FORCE_COLOR !== undefined &&
      safeEnv.FORCE_COLOR !== "" &&
      safeEnv.FORCE_COLOR !== "0"
    ) {
      color = true;
    } else if (typeof stream?.hasColors === "function") {
      color = Boolean(stream.hasColors());
    } else {
      color = isTTY;
    }
  }

  let unicode = false;
  if (platform === "win32") {
    unicode = Boolean(
      safeEnv.WT_SESSION ||
        safeEnv.TERM_PROGRAM === "vscode" ||
        safeEnv.ConEmuPID
    );
  } else if (!isDumb) {
    const locale = safeEnv.LC_ALL || safeEnv.LC_CTYPE || safeEnv.LANG || "";
    if (!locale) {
      unicode = true;
    } else if (/utf-?8/i.test(locale)) {
      unicode = true;
    } else {
      unicode = locale !== "C" && locale !== "POSIX";
    }
  }

  const columns =
    Number.isInteger(stream?.columns) && stream.columns > 0 ? stream.columns : 80;

  return {
    animated,
    color,
    unicode,
    columns,
    isTTY,
  };
}

function formatClock(ms) {
  const totalSec = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const mm = String(mins).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  if (hrs > 0) {
    return `${String(hrs).padStart(2, "0")}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

function formatDurationSec(ms) {
  if (!Number.isFinite(ms) || ms < 0) {
    return null;
  }
  const sec = ms / 1000;
  return `${sec.toFixed(1)}s`;
}

function formatCounts(counts) {
  if (!counts || typeof counts !== "object") {
    return "";
  }
  const parts = [];
  if (Number.isFinite(counts.BLOCKER)) parts.push(`${counts.BLOCKER} BLOCKER`);
  if (Number.isFinite(counts.MAJOR)) parts.push(`${counts.MAJOR} MAJOR`);
  if (Number.isFinite(counts.NIT)) parts.push(`${counts.NIT} NIT`);
  return parts.join(", ");
}

function padRightVisible(styledStr, targetWidth) {
  const current = visibleWidth(styledStr);
  if (current >= targetWidth) {
    return styledStr;
  }
  return `${styledStr}${" ".repeat(targetWidth - current)}`;
}

/**
 * Creates a lazy-activating, cross-platform CLI persona animator on `stderr`.
 */
export function createCliAnimator({
  stream = process.stderr,
  noAnim = false,
  verbose: _verbose = false,
  env = process.env,
  platform = process.platform,
  frameIntervalMs = 140,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  nowFn = Date.now,
  processTarget = stream === process.stderr ? process : null,
} = {}) {
  const caps = detectTerminalCapabilities({ stream, env, platform, noAnim });

  function style(sgr, text) {
    if (!caps.color || !sgr) {
      return text;
    }
    return `${sgr}${text}${RESET}`;
  }

  function writeRaw(text) {
    if (!text || typeof stream?.write !== "function") {
      return;
    }
    stream.write(text);
  }

  // Non-animated silent no-op mode (non-TTY, CI, TERM=dumb, GUILD_NO_ANIM=1, --no-anim)
  if (!caps.animated) {
    return {
      isAnimated: () => false,
      getCapabilities: () => ({ ...caps }),
      handleProgress() {},
      writeLogLine(line) {
        const parts = String(line ?? "").split(/\r?\n/);
        const cleaned = parts.map((p) => sanitizeLogLine(p)).join("\n");
        writeRaw(`${cleaned}\n`);
      },
      pause() {},
      resume() {},
      stop() {},
      tick() {},
    };
  }

  let columns = caps.columns;
  let active = false;
  let paused = false;
  let stopped = false;
  let hasActiveStep = false;
  let cursorHidden = false;
  let timer = null;
  let listenersAttached = false;

  let frameIndex = 0;
  let flavorIndex = 0;
  let stepStartedAt = null;
  let cooldownStartedAt = null;
  let cooldownDelayMs = 0;

  let mode = "quest"; // "quest" | "doctor" | "bard"
  let activePersona = "guild";
  let activeOverlay = null; // "campfire" | "alert" | "victory" | null
  let stage = "INIT";
  let step = "";
  let label = "";
  let detail = "";
  let lensIndex = null;
  let lensTotal = null;
  let waveIndex = null;
  let waveTotal = null;
  let workersDone = null;
  let workersTotal = null;
  let rateLimitWaitCount = 0;
  let attempt = 1;
  let retryAttempt = null;
  let retryMax = null;
  let questMeta = null;
  let doctorStats = { passed: 0, failed: 0, current: 0, total: 0 };
  let totalGold = 0;
  let goldEstimated = false;

  let prevLineWidths = [];

  function accumulateGold(usage) {
    if (Number.isFinite(usage?.totalTokens) && usage.totalTokens > 0) {
      totalGold += usage.totalTokens;
      goldEstimated = goldEstimated || Boolean(usage.estimated);
    }
  }

  function buildClearSequence(activeCols) {
    if (prevLineWidths.length === 0) {
      return "";
    }
    const width = Math.max(1, activeCols);
    const physicalRows = prevLineWidths.reduce(
      (sum, w) => sum + Math.max(1, Math.ceil(w / width)),
      0
    );
    prevLineWidths = [];
    if (physicalRows > 1) {
      return `\r\x1b[${physicalRows - 1}A\x1b[0J`;
    }
    return "\r\x1b[0J";
  }

  function buildStageStrip() {
    const unicode = caps.unicode;
    const currentIdx = STAGE_ORDER.indexOf(stage);
    const personaObj = PERSONAS[activePersona] ?? PERSONAS.guild;

    const badges = STAGE_BADGES.filter((entry) => {
      if (!entry.optionalFlag) return true;
      return Boolean(questMeta?.[entry.optionalFlag]) || stage === entry.stage;
    });

    return badges
      .map((entry) => {
        const entryIdx = STAGE_ORDER.indexOf(entry.stage);
        let mark;
        let colorCode = DIM;

        if (stage === "COMPLETED" || (currentIdx !== -1 && entryIdx !== -1 && entryIdx < currentIdx)) {
          mark = unicode ? "✓" : "+";
          colorCode = GREEN;
        } else if (entry.stage === stage) {
          if (activeOverlay === "alert") {
            mark = "!";
            colorCode = RED;
          } else if (activeOverlay === "campfire") {
            mark = "~";
            colorCode = AMBER;
          } else {
            mark = unicode ? "►" : ">";
            colorCode = personaObj.ansiColor;
          }
        } else {
          mark = unicode ? "·" : ".";
          colorCode = DIM;
        }

        return style(colorCode, `${entry.code}${mark}`);
      })
      .join(" ");
  }

  function buildRichCardLines() {
    const unicode = caps.unicode;
    const cardWidth = Math.min(Math.max(63, columns - 1), 96);
    const innerRightWidth = cardWidth - 23;

    const tl = unicode ? "┌" : "+";
    const tr = unicode ? "┐" : "+";
    const bl = unicode ? "└" : "+";
    const br = unicode ? "┘" : "+";
    const h = unicode ? "─" : "-";
    const v = unicode ? "│" : "|";
    const sep = unicode ? "·" : "-";

    // Line 1: Top border + title + right badge/HP
    let leftTitle = "The Guild";
    if (mode === "doctor") {
      leftTitle = "Guild Doctor";
    } else if (questMeta?.issueNumber) {
      const cleanIssueTitle = sanitizeTerminalText(questMeta.issueTitle || "");
      leftTitle = cleanIssueTitle
        ? `#${questMeta.issueNumber} ${cleanIssueTitle}`
        : `#${questMeta.issueNumber}`;
    } else if (questMeta?.questId) {
      leftTitle = sanitizeTerminalText(questMeta.questId);
    }

    let rightHeader;
    if (mode === "doctor") {
      const countLabel =
        doctorStats.total > 0
          ? `[${Math.min(doctorStats.current, doctorStats.total)}/${doctorStats.total}]`
          : `[${doctorStats.current}]`;
      rightHeader = `PREFLIGHT ${countLabel}`;
    } else if (mode === "bard") {
      rightHeader = unicode ? "BARD · CHRONICLE" : "BARD - CHRONICLE";
    } else {
      rightHeader = computeEncounterHp({
        stage,
        step,
        isBoss: Boolean(questMeta?.isBoss),
        issueNumber: questMeta?.issueNumber,
        lensIndex,
        lensTotal,
        waveIndex,
        waveTotal,
        attempt,
        unicode,
      }).formatted;
    }

    const rightClamped = clampVisibleWidth(rightHeader, Math.max(8, cardWidth - 15));
    const rightWidth = visibleWidth(rightClamped);
    const leftBudget = Math.max(4, cardWidth - 9 - rightWidth);
    const leftClamped = clampVisibleWidth(leftTitle, leftBudget);
    const leftWidth = visibleWidth(leftClamped);
    const topFill = Math.max(1, cardWidth - 8 - leftWidth - rightWidth);

    const line1 =
      style(DIM, `${tl}${h} `) +
      style(BOLD, leftClamped) +
      style(DIM, ` ${h.repeat(topFill)} `) +
      style(
        activeOverlay === "alert"
          ? RED
          : activeOverlay === "victory"
            ? GREEN
            : mode === "quest" && questMeta?.isBoss
              ? RED
              : AMBER,
        rightClamped
      ) +
      style(DIM, ` ${h}${tr}`);

    // Sprite frame selection (4 rows x 16 cols)
    const personaObj = PERSONAS[activePersona] ?? PERSONAS.guild;
    const spriteEntity =
      activeOverlay && OVERLAYS[activeOverlay] ? OVERLAYS[activeOverlay] : personaObj;
    const variant = unicode ? "unicode" : "ascii";
    const spriteFrame = spriteEntity.frames[variant][frameIndex % 4];
    const spriteColor = spriteEntity.ansiColor;

    // Right pane Row 1: Persona name · action label
    const cleanLabel = sanitizeTerminalText(label || personaObj.title);
    const row1Plain = `${personaObj.name} ${sep} ${cleanLabel}`;
    const row1Clamped = clampVisibleWidth(row1Plain, innerRightWidth);
    const row1Prefix = `${personaObj.name} `;
    let row1Styled;
    if (caps.color && row1Clamped.startsWith(row1Prefix)) {
      row1Styled =
        style(`${BOLD}${personaObj.ansiColor}`, personaObj.name) +
        row1Clamped.slice(personaObj.name.length);
    } else {
      row1Styled = style(personaObj.ansiColor, row1Clamped);
    }
    const row1Padded = padRightVisible(row1Styled, innerRightWidth);

    // Right pane Row 2: Substep detail + right-aligned live elapsed clock
    const now = nowFn();
    const elapsedStr = formatClock(stepStartedAt !== null ? now - stepStartedAt : 0);
    let detailText = detail;
    if (activeOverlay === "campfire" && cooldownDelayMs > 0) {
      const remMs = Math.max(0, cooldownDelayMs - (now - (cooldownStartedAt ?? now)));
      const retryPart =
        retryAttempt && retryMax ? `Retry ${retryAttempt}/${retryMax} ${sep} ` : "";
      detailText = `${retryPart}resuming in ${formatClock(remMs)}`;
    }
    const elapsedWidth = visibleWidth(elapsedStr);
    const detailBudget = Math.max(0, innerRightWidth - elapsedWidth - 1);
    const detailClamped = clampVisibleWidth(detailText || "", detailBudget);
    const detailGap = Math.max(1, innerRightWidth - visibleWidth(detailClamped) - elapsedWidth);
    const row2Padded = `${detailClamped}${" ".repeat(detailGap)}${style(DIM, elapsedStr)}`;

    // Right pane Row 3: Rotating RPG flavor copy (dimmed)
    const flavor = getFlavorCopy({
      persona: activePersona,
      overlay: activeOverlay,
      step,
      index: flavorIndex,
    });
    const flavorClamped = clampVisibleWidth(flavor, innerRightWidth);
    const row3Padded = padRightVisible(style(DIM, flavorClamped), innerRightWidth);

    // Right pane Row 4: Stage strip / Doctor counter / Bard source summary
    let row4Styled;
    if (mode === "doctor") {
      const remaining =
        doctorStats.total > 0
          ? Math.max(0, doctorStats.total - doctorStats.passed - doctorStats.failed)
          : 0;
      const summary =
        doctorStats.total > 0
          ? `Checks: ${doctorStats.passed} passed ${sep} ${doctorStats.failed} failed ${sep} ${remaining} remaining`
          : `Checks: ${doctorStats.passed} passed ${sep} ${doctorStats.failed} failed`;
      row4Styled = style(DIM, clampVisibleWidth(summary, innerRightWidth));
    } else if (mode === "bard") {
      const bardSummary = `Source: spec.md ${sep} events.jsonl ${sep} patches`;
      row4Styled = style(DIM, clampVisibleWidth(bardSummary, innerRightWidth));
    } else {
      const strip = buildStageStrip();
      row4Styled =
        visibleWidth(strip) <= innerRightWidth
          ? strip
          : clampVisibleWidth(strip, innerRightWidth);
    }
    const row4Padded = padRightVisible(row4Styled, innerRightWidth);

    const rightRows = [row1Padded, row2Padded, row3Padded, row4Padded];
    const bodyLines = rightRows.map(
      (rightRow, idx) =>
        `${style(DIM, v)} ${style(spriteColor, spriteFrame[idx])} ${style(DIM, v)} ${rightRow} ${style(DIM, v)}`
    );

    // Line 6: Bottom border + optional live Gold + Ctrl+C hint
    let line6;
    if (totalGold > 0) {
      const rawGoldText = `Gold: ${formatGold(totalGold, {
        compact: true,
        estimated: goldEstimated,
        suffix: "",
      })}`;
      const hintClamped = clampVisibleWidth(
        "Ctrl+C to interrupt",
        Math.max(0, cardWidth - 9)
      );
      const hintWidth = visibleWidth(hintClamped);
      const goldBudget = Math.max(0, cardWidth - 9 - hintWidth);
      const goldClamped = clampVisibleWidth(rawGoldText, goldBudget);
      const goldWidth = visibleWidth(goldClamped);
      const botFill = Math.max(1, cardWidth - 8 - goldWidth - hintWidth);
      line6 =
        style(DIM, `${bl}${h} `) +
        style(AMBER, goldClamped) +
        style(DIM, ` ${h.repeat(botFill)} `) +
        style(DIM, hintClamped) +
        style(DIM, ` ${h}${br}`);
    } else {
      const hintText = clampVisibleWidth("Ctrl+C to interrupt", Math.max(0, cardWidth - 6));
      const hintWidth = visibleWidth(hintText);
      const botFill = Math.max(1, cardWidth - 5 - hintWidth);
      line6 =
        style(DIM, `${bl}${h.repeat(botFill)} `) +
        style(DIM, hintText) +
        style(DIM, ` ${h}${br}`);
    }

    return [line1, ...bodyLines, line6];
  }

  function buildCompactLines() {
    const unicode = caps.unicode;
    const maxWidth = Math.max(1, columns - 1);
    const personaObj = PERSONAS[activePersona] ?? PERSONAS.guild;
    const entity =
      activeOverlay && OVERLAYS[activeOverlay] ? OVERLAYS[activeOverlay] : personaObj;
    const badge = entity.badge;
    const spinnerFrames = unicode ? COMPACT_SPINNER_UNICODE : COMPACT_SPINNER_ASCII;
    const spin = spinnerFrames[frameIndex % spinnerFrames.length];

    const now = nowFn();
    const elapsedStr = formatClock(stepStartedAt !== null ? now - stepStartedAt : 0);
    let text = detail || label || personaObj.name;
    if (activeOverlay === "campfire" && cooldownDelayMs > 0) {
      const remMs = Math.max(0, cooldownDelayMs - (now - (cooldownStartedAt ?? now)));
      text =
        retryAttempt && retryMax
          ? `Retry ${retryAttempt}/${retryMax} (${formatClock(remMs)})`
          : `Cooldown ${formatClock(remMs)}`;
    }

    const prefixPlain = `${badge} ${spin} `;
    const prefixW = visibleWidth(prefixPlain);
    const elapsedW = visibleWidth(elapsedStr);
    const goldStr =
      totalGold > 0
        ? formatGold(totalGold, {
            compact: true,
            estimated: goldEstimated,
            suffix: "",
          })
        : "";
    const goldW = goldStr ? visibleWidth(goldStr) : 0;

    let line;
    if (goldStr && maxWidth >= prefixW + elapsedW + goldW + 14) {
      const bodyBudget = maxWidth - prefixW - elapsedW - goldW - 2;
      const bodyClamped = clampVisibleWidth(text, bodyBudget);
      const gap = Math.max(
        1,
        maxWidth - prefixW - visibleWidth(bodyClamped) - goldW - 1 - elapsedW
      );
      line =
        style(entity.ansiColor, `${badge} ${spin}`) +
        ` ${bodyClamped}${" ".repeat(gap)}` +
        style(AMBER, goldStr) +
        " " +
        style(DIM, elapsedStr);
    } else if (maxWidth >= prefixW + elapsedW + 4) {
      const bodyBudget = maxWidth - prefixW - elapsedW - 1;
      const bodyClamped = clampVisibleWidth(text, bodyBudget);
      const gap = Math.max(1, maxWidth - prefixW - visibleWidth(bodyClamped) - elapsedW);
      line =
        style(entity.ansiColor, `${badge} ${spin}`) +
        ` ${bodyClamped}${" ".repeat(gap)}` +
        style(DIM, elapsedStr);
    } else {
      const clamped = clampVisibleWidth(`${prefixPlain}${text}`, maxWidth);
      line = style(entity.ansiColor, clamped);
    }

    return [line];
  }

  function buildFrame() {
    const lines = columns >= 64 ? buildRichCardLines() : buildCompactLines();
    const widths = lines.map((line) => visibleWidth(line));
    return {
      frameStr: lines.join("\n"),
      widths,
    };
  }

  function formatMilestoneLine(event) {
    const unicode = caps.unicode;
    const dash = unicode ? "—" : "-";
    const personaObj = PERSONAS[event.persona] ?? PERSONAS.guild;
    const durStr = formatDurationSec(event.durationMs);

    if (event.type === "doctor_check_done") {
      const icon = event.ok ? (unicode ? "✓" : "+") : (unicode ? "✗" : "x");
      const iconColor = event.ok ? GREEN : RED;
      const checkLabel = sanitizeTerminalText(event.label || event.step || "check");
      const detailNote = event.detail ? ` (${sanitizeTerminalText(event.detail)})` : "";
      const durNote = durStr ? ` (${durStr})` : "";
      const suffix = detailNote || durNote;
      return `  ${style(iconColor, icon)} Doctor ${dash} ${checkLabel}${style(DIM, suffix)}`;
    }

    if (event.type === "step_completed") {
      const icon = unicode ? "✓" : "+";
      const mainText = sanitizeTerminalText(event.summary || event.label || event.step || "Completed");
      const metaParts = [];
      const countsStr = formatCounts(event.counts);
      if (countsStr) metaParts.push(countsStr);
      if (event.verdict) metaParts.push(sanitizeTerminalText(event.verdict));
      if (event.cached) {
        metaParts.push("cached");
      } else {
        const displayUsage = event.stepUsage ?? event.usage;
        if (Number.isFinite(displayUsage?.totalTokens) && displayUsage.totalTokens > 0) {
          metaParts.push(
            formatGold(displayUsage.totalTokens, { estimated: Boolean(displayUsage.estimated) })
          );
        }
        if (durStr) {
          metaParts.push(durStr);
        }
      }
      const meta = metaParts.length > 0 ? ` (${metaParts.join(", ")})` : "";
      return `  ${style(GREEN, icon)} ${personaObj.name} ${dash} ${mainText}${style(DIM, meta)}`;
    }

    if (event.type === "step_failed") {
      const baseLabel = sanitizeTerminalText(event.label || event.step || "step");
      const metaParts = [];
      if (event.exitCode !== undefined && event.exitCode !== null) {
        metaParts.push(`exit ${sanitizeTerminalText(String(event.exitCode))}`);
      }
      const displayUsage = event.stepUsage ?? event.usage;
      if (Number.isFinite(displayUsage?.totalTokens) && displayUsage.totalTokens > 0) {
        metaParts.push(
          formatGold(displayUsage.totalTokens, { estimated: Boolean(displayUsage.estimated) })
        );
      }
      if (durStr) {
        metaParts.push(durStr);
      }

      if (event.required === false) {
        metaParts.push("continuing");
        const meta = metaParts.length > 0 ? ` (${metaParts.join(", ")})` : "";
        return `  ${style(AMBER, "!")} ${personaObj.name} ${dash} ${baseLabel} (optional) failed${style(DIM, meta)}`;
      }

      const icon = unicode ? "✗" : "x";
      const meta = metaParts.length > 0 ? ` (${metaParts.join(", ")})` : "";
      const summaryTail =
        event.summary && !meta ? `: ${sanitizeTerminalText(event.summary)}` : "";
      return `  ${style(RED, icon)} ${personaObj.name} ${dash} ${baseLabel} failed${style(DIM, meta)}${summaryTail}`;
    }

    // Quest checkpoint / paused / blocked / completed / aborted
    const summary = sanitizeTerminalText(event.summary || event.label || event.type);
    if (event.type === "quest_paused") {
      return `  ${style(AMBER, "!")} ${personaObj.name} ${dash} ${summary}`;
    }
    if (event.type === "quest_blocked" || event.type === "quest_aborted") {
      const icon = unicode ? "✗" : "x";
      return `  ${style(RED, icon)} ${personaObj.name} ${dash} ${summary}`;
    }
    const icon = unicode ? "✓" : "+";
    return `  ${style(GREEN, icon)} ${personaObj.name} ${dash} ${summary}`;
  }

  function render() {
    if (stopped || paused || !active) {
      return;
    }
    const prefix = !cursorHidden ? "\x1b[?25l" : "";
    if (!cursorHidden) {
      cursorHidden = true;
    }
    const clearSeq = buildClearSequence(columns);
    const { frameStr, widths } = buildFrame();
    prevLineWidths = widths;
    writeRaw(prefix + clearSeq + frameStr);
  }

  function emitPersistentLine(styledLine) {
    if (stopped) {
      return;
    }
    if (active && !paused) {
      const clearSeq = buildClearSequence(columns);
      const { frameStr, widths } = buildFrame();
      prevLineWidths = widths;
      writeRaw(`${clearSeq}${styledLine}\n${frameStr}`);
      return;
    }
    writeRaw(`${styledLine}\n`);
  }

  function onResize() {
    if (stopped) {
      return;
    }
    const newCols =
      Number.isInteger(stream?.columns) && stream.columns > 0 ? stream.columns : 80;
    if (active && !paused && prevLineWidths.length > 0) {
      const clearSeq = buildClearSequence(newCols);
      columns = newCols;
      const { frameStr, widths } = buildFrame();
      prevLineWidths = widths;
      writeRaw(clearSeq + frameStr);
    } else {
      columns = newCols;
    }
  }

  function onProcessExit() {
    stop({ clear: false });
  }

  function ensureListeners() {
    if (listenersAttached) {
      return;
    }
    if (typeof stream?.on === "function") {
      stream.on("resize", onResize);
    }
    if (processTarget && typeof processTarget.on === "function") {
      processTarget.on("exit", onProcessExit);
    }
    listenersAttached = true;
  }

  function removeListeners() {
    if (!listenersAttached) {
      return;
    }
    if (typeof stream?.off === "function") {
      stream.off("resize", onResize);
    } else if (typeof stream?.removeListener === "function") {
      stream.removeListener("resize", onResize);
    }
    if (processTarget) {
      if (typeof processTarget.off === "function") {
        processTarget.off("exit", onProcessExit);
      } else if (typeof processTarget.removeListener === "function") {
        processTarget.removeListener("exit", onProcessExit);
      }
    }
    listenersAttached = false;
  }

  function startTimer() {
    if (timer || stopped || paused) {
      return;
    }
    timer = setIntervalFn(() => {
      tick();
    }, frameIntervalMs);
    timer?.unref?.();
  }

  function stopTimer() {
    if (timer) {
      clearIntervalFn(timer);
      timer = null;
    }
  }

  function activateAndRender() {
    if (stopped || paused) {
      return;
    }
    ensureListeners();
    active = true;
    startTimer();
    render();
  }

  function tick() {
    if (stopped || paused || !active) {
      return;
    }
    frameIndex += 1;
    if (frameIndex % 20 === 0) {
      flavorIndex += 1;
    }
    render();
  }

  function pause() {
    if (stopped || paused) {
      return;
    }
    paused = true;
    stopTimer();
    let payload = "";
    if (prevLineWidths.length > 0) {
      payload += buildClearSequence(columns);
    }
    if (cursorHidden) {
      payload += "\x1b[?25h";
      cursorHidden = false;
    }
    active = false;
    if (payload) {
      writeRaw(payload);
    }
  }

  function resume() {
    if (stopped || !paused) {
      return;
    }
    paused = false;
    if (hasActiveStep) {
      activateAndRender();
    }
  }

  function stop({ summaryLine, clear = true } = {}) {
    stopTimer();
    removeListeners();

    let payload = "";
    if (clear && prevLineWidths.length > 0) {
      payload += buildClearSequence(columns);
    }
    if (typeof summaryLine === "string" && summaryLine.length > 0) {
      payload += `${sanitizeTerminalText(summaryLine)}\n`;
    }
    if (cursorHidden) {
      payload += "\x1b[?25h";
      cursorHidden = false;
    }

    stopped = true;
    active = false;
    paused = false;
    hasActiveStep = false;
    rateLimitWaitCount = 0;

    if (payload) {
      writeRaw(payload);
    }
  }

  function writeLogLine(line) {
    const parts = String(line ?? "").split(/\r?\n/);
    const sanitizedLines = parts.map((p) => sanitizeLogLine(p));
    if (stopped || !active || paused) {
      writeRaw(`${sanitizedLines.join("\n")}\n`);
      return;
    }
    const clearSeq = buildClearSequence(columns);
    const logBlock = `${sanitizedLines.join("\n")}\n`;
    const { frameStr, widths } = buildFrame();
    prevLineWidths = widths;
    writeRaw(clearSeq + logBlock + frameStr);
  }

  function handleProgress(event) {
    if (stopped || !event || typeof event !== "object") {
      return;
    }

    switch (event.type) {
      case "quest_init": {
        if (event.questMeta && typeof event.questMeta === "object") {
          questMeta = { ...(questMeta || {}), ...event.questMeta };
        }
        const rawInitialGold = event.questMeta?.initialGold;
        totalGold = Number.isFinite(rawInitialGold)
          ? Math.max(0, Math.round(rawInitialGold))
          : 0;
        goldEstimated = Boolean(event.questMeta?.goldEstimated);
        if (event.stage) {
          stage = event.stage;
        }
        if (event.persona === "bard") {
          mode = "bard";
        }
        // Passive metadata event: strictly no activation, timer, or cursor hide.
        return;
      }

      case "doctor_check_started": {
        mode = "doctor";
        activePersona = event.persona || "guild";
        activeOverlay = null;
        cooldownStartedAt = null;
        cooldownDelayMs = 0;
        step = event.step || "";
        label = event.label || "Running preflight check";
        detail = event.detail || "";
        stepStartedAt = nowFn();
        doctorStats.current += 1;
        if (Number.isInteger(event.total) && event.total > 0) {
          doctorStats.total = event.total;
        }
        hasActiveStep = true;
        activateAndRender();
        return;
      }

      case "doctor_check_done": {
        if (event.ok) {
          doctorStats.passed += 1;
        } else {
          doctorStats.failed += 1;
        }
        hasActiveStep = false;
        emitPersistentLine(formatMilestoneLine(event));
        return;
      }

      case "step_started": {
        if (event.persona === "bard") {
          mode = "bard";
        } else if (event.stage) {
          mode = "quest";
        }
        activePersona = event.persona || "guild";
        activeOverlay = null;
        rateLimitWaitCount = 0;
        cooldownStartedAt = null;
        cooldownDelayMs = 0;
        retryAttempt = null;
        retryMax = null;
        if (event.stage) {
          stage = event.stage;
        }
        step = event.step || "";
        label = event.label || "";
        detail = event.detail || "";
        if (Number.isFinite(event.lensIndex)) {
          lensIndex = event.lensIndex;
        }
        if (Number.isFinite(event.lensTotal)) {
          lensTotal = event.lensTotal;
        }
        if (Number.isFinite(event.waveIndex) || Number.isFinite(event.waveTotal)) {
          if (Number.isFinite(event.waveIndex)) waveIndex = event.waveIndex;
          if (Number.isFinite(event.waveTotal)) waveTotal = event.waveTotal;
          workersDone = Number.isFinite(event.workersDone) ? event.workersDone : 0;
          workersTotal = Number.isFinite(event.workersTotal) ? event.workersTotal : null;
        } else {
          waveIndex = null;
          waveTotal = null;
          workersDone = null;
          workersTotal = null;
        }
        if (Number.isFinite(event.attempt)) {
          attempt = event.attempt;
        }
        stepStartedAt = nowFn();
        hasActiveStep = true;
        activateAndRender();
        return;
      }

      case "step_progress":
      case "step_retry": {
        const isValidationRetry = event.type === "step_retry" && event.retryKind === "validation";
        const keepActiveRetry = event.type === "step_retry" && event.keepActive === true;
        if (event.type === "step_retry") {
          accumulateGold(event.usage);
        }
        if (event.type === "step_retry" && !isValidationRetry && rateLimitWaitCount > 0) {
          rateLimitWaitCount = Math.max(0, rateLimitWaitCount - 1);
        }
        if (rateLimitWaitCount === 0) {
          activeOverlay = null;
          cooldownStartedAt = null;
          cooldownDelayMs = 0;
        }
        if (event.persona) {
          activePersona = event.persona;
        }
        if (event.stage) {
          stage = event.stage;
        }
        if (Number.isFinite(event.waveIndex)) {
          waveIndex = event.waveIndex;
        }
        if (Number.isFinite(event.waveTotal)) {
          waveTotal = event.waveTotal;
        }
        if (Number.isFinite(event.workersDone)) {
          workersDone = event.workersDone;
        }
        if (Number.isFinite(event.workersTotal)) {
          workersTotal = event.workersTotal;
        }
        if (keepActiveRetry && rateLimitWaitCount > 0) {
          activeOverlay = "campfire";
        } else {
          if (event.step && !keepActiveRetry) {
            step = event.step;
          }
          if (event.label && !keepActiveRetry) {
            label = event.label;
          }
          if (event.detail !== undefined) {
            detail = event.detail;
          } else if (event.type === "step_retry" && event.retryAttempt && event.retryMax) {
            detail = `Retry ${event.retryAttempt}/${event.retryMax}`;
          }
        }
        if (active && !paused) {
          render();
        }
        return;
      }

      case "rate_limit_wait": {
        accumulateGold(event.usage);
        activePersona = event.persona || activePersona || "guild";
        rateLimitWaitCount += 1;
        activeOverlay = "campfire";
        if (event.step) {
          step = event.step;
        }
        label = event.label || "Rate limit hit — cooling down";
        retryAttempt = event.retryAttempt ?? null;
        retryMax = event.retryMax ?? null;
        cooldownStartedAt = nowFn();
        cooldownDelayMs = Number.isFinite(event.delayMs) ? event.delayMs : 0;
        if (stepStartedAt === null) {
          stepStartedAt = nowFn();
        }
        hasActiveStep = true;
        activateAndRender();
        return;
      }

      case "step_completed": {
        if (!event.cached) {
          accumulateGold(event.usage);
        }
        if (rateLimitWaitCount > 0) {
          rateLimitWaitCount = Math.max(0, rateLimitWaitCount - 1);
          if (rateLimitWaitCount === 0 && activeOverlay === "campfire") {
            activeOverlay = null;
            cooldownStartedAt = null;
            cooldownDelayMs = 0;
          }
        }
        if (event.keepActive === true) {
          if (Number.isFinite(event.lensIndex)) lensIndex = event.lensIndex;
          if (Number.isFinite(event.lensTotal)) lensTotal = event.lensTotal;
          if (Number.isFinite(event.waveIndex)) waveIndex = event.waveIndex;
          if (Number.isFinite(event.waveTotal)) waveTotal = event.waveTotal;
          if (Number.isFinite(event.workersDone)) workersDone = event.workersDone;
          if (Number.isFinite(event.workersTotal)) workersTotal = event.workersTotal;
          if (event.detail !== undefined) {
            detail = event.detail;
          } else if (Number.isFinite(workersDone) && Number.isFinite(workersTotal)) {
            detail = `${workersDone}/${workersTotal} workers done`;
          }
        } else {
          hasActiveStep = false;
          rateLimitWaitCount = 0;
        }
        emitPersistentLine(formatMilestoneLine(event));
        return;
      }

      case "step_failed": {
        accumulateGold(event.usage);
        if (rateLimitWaitCount > 0) {
          rateLimitWaitCount = Math.max(0, rateLimitWaitCount - 1);
          if (rateLimitWaitCount === 0 && activeOverlay === "campfire") {
            activeOverlay = null;
            cooldownStartedAt = null;
            cooldownDelayMs = 0;
          }
        }
        if (event.keepActive === true) {
          if (Number.isFinite(event.lensIndex)) lensIndex = event.lensIndex;
          if (Number.isFinite(event.lensTotal)) lensTotal = event.lensTotal;
          if (Number.isFinite(event.waveIndex)) waveIndex = event.waveIndex;
          if (Number.isFinite(event.waveTotal)) waveTotal = event.waveTotal;
          if (Number.isFinite(event.workersDone)) workersDone = event.workersDone;
          if (Number.isFinite(event.workersTotal)) workersTotal = event.workersTotal;
          if (event.detail !== undefined) {
            detail = event.detail;
          }
        } else {
          hasActiveStep = false;
          rateLimitWaitCount = 0;
        }
        emitPersistentLine(formatMilestoneLine(event));
        return;
      }

      case "quest_checkpoint":
      case "quest_paused":
      case "quest_blocked":
      case "quest_completed":
      case "quest_aborted": {
        if (event.stage) {
          stage = event.stage;
        }
        if (event.type === "quest_paused") {
          activeOverlay = "campfire";
        } else if (event.type === "quest_blocked") {
          activeOverlay = "alert";
        } else if (event.type === "quest_completed") {
          stage = "COMPLETED";
          activeOverlay = "victory";
        }
        hasActiveStep = false;
        emitPersistentLine(formatMilestoneLine(event));
        return;
      }

      default:
        return;
    }
  }

  return {
    isAnimated: () => true,
    getCapabilities: () => ({ ...caps }),
    handleProgress,
    writeLogLine,
    pause,
    resume,
    stop,
    tick,
  };
}
