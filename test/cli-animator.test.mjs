import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";

import {
  charDisplayWidth,
  clampVisibleWidth,
  createCliAnimator,
  detectTerminalCapabilities,
  sanitizeTerminalText,
  stripAnsi,
  visibleWidth,
} from "../src/cli/animator.mjs";
import { PERSONAS, computeEncounterHp, getFlavorCopy } from "../src/cli/personas.mjs";

function createMockTtyStream({ isTTY = true, columns = 80, hasColors = true } = {}) {
  const emitter = new EventEmitter();
  emitter.isTTY = isTTY;
  emitter.columns = columns;
  emitter.chunks = [];
  emitter.hasColors = () => hasColors;
  emitter.write = (chunk) => {
    emitter.chunks.push(String(chunk));
    return true;
  };
  emitter.allOutput = () => emitter.chunks.join("");
  emitter.clearChunks = () => {
    emitter.chunks.length = 0;
  };
  return emitter;
}

function createFakeTimers() {
  const active = new Map();
  let nextId = 1;
  let createdCount = 0;

  return {
    setIntervalFn(fn, ms) {
      const id = nextId++;
      createdCount += 1;
      let unrefCalled = false;
      const handle = {
        id,
        fn,
        ms,
        unref() {
          unrefCalled = true;
        },
        get unrefCalled() {
          return unrefCalled;
        },
      };
      active.set(id, handle);
      return handle;
    },
    clearIntervalFn(handle) {
      if (handle && active.has(handle.id)) {
        active.delete(handle.id);
      }
    },
    get activeCount() {
      return active.size;
    },
    get createdCount() {
      return createdCount;
    },
    getHandles() {
      return [...active.values()];
    },
  };
}

describe("Terminal capability detection & sanitization helpers", () => {
  it("disables animations automatically on non-TTY, CI, TERM=dumb, GUILD_NO_ANIM=1, and noAnim", () => {
    const tty = createMockTtyStream({ isTTY: true, columns: 80 });
    const nonTty = createMockTtyStream({ isTTY: false, columns: 80 });

    assert.equal(detectTerminalCapabilities({ stream: nonTty, env: {} }).animated, false);
    assert.equal(detectTerminalCapabilities({ stream: tty, env: { CI: "true" } }).animated, false);
    assert.equal(detectTerminalCapabilities({ stream: tty, env: { CI: "1" } }).animated, false);
    assert.equal(detectTerminalCapabilities({ stream: tty, env: { TERM: "dumb" } }).animated, false);
    assert.equal(
      detectTerminalCapabilities({ stream: tty, env: { GUILD_NO_ANIM: "1" } }).animated,
      false
    );
    assert.equal(
      detectTerminalCapabilities({ stream: tty, env: {}, noAnim: true }).animated,
      false
    );
    assert.equal(
      detectTerminalCapabilities({ stream: tty, env: { TERM: "xterm-256color" } }).animated,
      true
    );
  });

  it("selects ASCII on legacy win32 conhost and Unicode when WT_SESSION or vscode is set", () => {
    const tty = createMockTtyStream({ isTTY: true, columns: 80 });

    assert.equal(
      detectTerminalCapabilities({ stream: tty, env: {}, platform: "win32" }).unicode,
      false
    );
    assert.equal(
      detectTerminalCapabilities({
        stream: tty,
        env: { WT_SESSION: "abc-123" },
        platform: "win32",
      }).unicode,
      true
    );
    assert.equal(
      detectTerminalCapabilities({
        stream: tty,
        env: { TERM_PROGRAM: "vscode" },
        platform: "win32",
      }).unicode,
      true
    );
    assert.equal(
      detectTerminalCapabilities({
        stream: tty,
        env: { ConEmuPID: "1234" },
        platform: "win32",
      }).unicode,
      true
    );
  });

  it("honors NO_COLOR=1 by stripping all SGR color sequences while still animating", () => {
    const stream = createMockTtyStream({ isTTY: true, columns: 80 });
    const timers = createFakeTimers();
    let now = 1000;

    const animator = createCliAnimator({
      stream,
      env: { NO_COLOR: "1", WT_SESSION: "1" },
      platform: "win32",
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
      nowFn: () => now,
    });

    assert.equal(animator.isAnimated(), true);
    assert.equal(animator.getCapabilities().color, false);

    animator.handleProgress({
      type: "step_started",
      persona: "sage",
      stage: "ANALYZING",
      step: "sage-draft",
      label: "Drafting spec.draft.md",
    });
    animator.tick();
    animator.handleProgress({
      type: "step_completed",
      persona: "sage",
      stage: "ANALYZING",
      step: "sage-draft",
      label: "Drafted spec.draft.md",
      durationMs: 1200,
    });
    animator.stop();

    const output = stream.allOutput();
    assert.ok(output.includes("Sage"));
    assert.equal(/\x1b\[[0-9;]*m/.test(output), false, "NO_COLOR=1 must strip all SGR color codes");
  });

  it("strips ANSI escapes, control chars, and computes accurate Unicode display widths", () => {
    assert.equal(stripAnsi("\x1b[31mred\x1b[0m \x1b]0;title\x07ok"), "red ok");
    assert.equal(
      sanitizeTerminalText("\x1b[2JHello\r\n\tWorld\x07\u200d\ufe0f"),
      "Hello World"
    );

    // Single-width sprite chrome symbols vs double-width emojis & CJK
    assert.equal(charDisplayWidth("✓".codePointAt(0)), 1);
    assert.equal(charDisplayWidth("✗".codePointAt(0)), 1);
    assert.equal(charDisplayWidth("✦".codePointAt(0)), 1);
    assert.equal(charDisplayWidth("♪".codePointAt(0)), 1);
    assert.equal(charDisplayWidth("✨".codePointAt(0)), 2);
    assert.equal(charDisplayWidth("⚡".codePointAt(0)), 2);
    assert.equal(charDisplayWidth("🔥".codePointAt(0)), 2);
    assert.equal(charDisplayWidth("日".codePointAt(0)), 2);

    const wideTitle = "\x1b[31m✨⚡日本語タイトル🔥\r\nInjected\x1b[2J";
    const clamped = clampVisibleWidth(wideTitle, 14);
    assert.ok(visibleWidth(clamped) <= 14, `Expected width <= 14, got ${visibleWidth(clamped)}`);
    assert.equal(/\x1b/.test(clamped), false);
    assert.equal(/[\r\n\t]/.test(clamped), false);
  });
});

describe("CliAnimator lifecycle, frame progression, resize, and cursor hygiene", () => {
  it("activates lazily: quest_init emits 0 bytes, starts 0 timers, and attaches 0 process listeners", () => {
    const stream = createMockTtyStream({ isTTY: true, columns: 80 });
    const timers = createFakeTimers();
    const initialExitListeners = process.listenerCount("exit");

    const animator = createCliAnimator({
      stream,
      env: { WT_SESSION: "1" },
      platform: "win32",
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
    });

    animator.handleProgress({
      type: "quest_init",
      persona: "guild",
      stage: "INIT",
      questMeta: { questId: "q1", issueNumber: 19, issueTitle: "CLI interface" },
    });

    assert.equal(stream.chunks.length, 0);
    assert.equal(timers.createdCount, 0);
    assert.equal(stream.listenerCount("resize"), 0);
    assert.equal(process.listenerCount("exit"), initialExitListeners);

    animator.stop();
    assert.equal(stream.chunks.length, 0);
  });

  it("steps deterministically across all 8 personas and handles rate_limit_wait -> step_retry recovery", () => {
    const stream = createMockTtyStream({ isTTY: true, columns: 80 });
    const timers = createFakeTimers();
    const fakeProcess = new EventEmitter();
    let now = 10_000;

    const animator = createCliAnimator({
      stream,
      env: { WT_SESSION: "1" },
      platform: "win32",
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
      nowFn: () => now,
      processTarget: fakeProcess,
    });

    animator.handleProgress({
      type: "quest_init",
      persona: "guild",
      stage: "ANALYZING",
      questMeta: {
        questId: "the-guild-issue-19",
        issueNumber: 19,
        issueTitle: "CLI interface",
        isBoss: true,
        illusionistEnabled: true,
        paladinEnabled: true,
      },
    });

    const personaStages = [
      ["sage", "ANALYZING", "sage-draft"],
      ["goldfish", "ANALYZING", "goldfish-design"],
      ["illusionist", "DESIGNING", "illusionist"],
      ["artificer", "IMPLEMENTING", "artificer-1"],
      ["gauntlet", "GAUNTLET", "gauntlet:test"],
      ["paladin", "PALADIN", "paladin-1"],
      ["guild", "PR_PUBLISHING", "pr_open"],
      ["bard", undefined, "bard-en"],
    ];

    for (const [persona, stage, step] of personaStages) {
      stream.clearChunks();
      animator.handleProgress({
        type: "step_started",
        persona,
        stage,
        step,
        label: `Running ${persona}`,
      });
      assert.equal(timers.activeCount, 1);
      assert.equal(timers.getHandles()[0].unrefCalled, true);

      const frame0 = stripAnsi(stream.allOutput());
      assert.ok(frame0.includes(PERSONAS[persona].name), `Frame should show ${persona}`);

      stream.clearChunks();
      now += 1000;
      animator.tick();
      const frame1 = stripAnsi(stream.allOutput());
      assert.notEqual(frame1, frame0, `Persona ${persona} should animate between ticks`);
    }

    // Rate-limit campfire overlay and recovery on step_retry
    stream.clearChunks();
    animator.handleProgress({
      type: "rate_limit_wait",
      persona: "artificer",
      step: "artificer-1",
      label: "Rate limit hit — cooling down",
      retryAttempt: 1,
      retryMax: 3,
      delayMs: 15_000,
    });
    const cooldownFrame = stripAnsi(stream.allOutput());
    assert.ok(cooldownFrame.includes("Zzz"), "rate_limit_wait should display campfire Zzz sprite");
    assert.ok(cooldownFrame.includes("Retry 1/3"), "rate_limit_wait should display retry progress");

    stream.clearChunks();
    animator.handleProgress({
      type: "step_retry",
      persona: "artificer",
      step: "artificer-1",
      label: "Retrying after rate-limit cooldown",
      retryAttempt: 1,
      retryMax: 3,
    });
    const recoveredFrame = stripAnsi(stream.allOutput());
    assert.equal(recoveredFrame.includes("Zzz"), false, "step_retry must clear campfire overlay");
    assert.ok(recoveredFrame.includes("Artificer"));

    // Escalation & victory overlays
    stream.clearChunks();
    animator.handleProgress({
      type: "quest_blocked",
      persona: "guild",
      stage: "IMPLEMENTING",
      summary: "Halted for DM",
    });
    assert.ok(stripAnsi(stream.allOutput()).includes("Halted for DM"));

    stream.clearChunks();
    animator.handleProgress({
      type: "quest_completed",
      persona: "guild",
      stage: "COMPLETED",
      summary: "PR merged",
    });
    assert.ok(stripAnsi(stream.allOutput()).includes("PR merged"));

    // Listener attached on fakeProcess and removed on stop()
    assert.equal(fakeProcess.listenerCount("exit"), 1);
    animator.stop();
    assert.equal(fakeProcess.listenerCount("exit"), 0);
    assert.equal(stream.listenerCount("resize"), 0);
    assert.equal(timers.activeCount, 0);
  });

  it("never emits \\x1b[0A, fits all 6 stage badges at columns=64, clamps untrusted text, and accounts for shrink resize", () => {
    const stream = createMockTtyStream({ isTTY: true, columns: 64 });
    const timers = createFakeTimers();

    const animator = createCliAnimator({
      stream,
      env: { WT_SESSION: "1" },
      platform: "win32",
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
    });

    animator.handleProgress({
      type: "quest_init",
      persona: "guild",
      stage: "IMPLEMENTING",
      questMeta: {
        questId: "q19",
        issueNumber: 19,
        issueTitle: "\x1b[31m✨⚡日本語のタイトル\r\nInjected\x1b[2J",
        isBoss: true,
        illusionistEnabled: true,
        paladinEnabled: true,
      },
    });

    animator.handleProgress({
      type: "step_started",
      persona: "artificer",
      stage: "IMPLEMENTING",
      step: "artificer-1",
      label: "Forging \x1b[32mattempt #1\x1b[0m ✨⚡",
      detail: "日本語 detail\twith\nnewlines",
    });

    const rendered64 = stream.allOutput();
    assert.equal(rendered64.includes("\x1b[0A"), false, "Must never emit \\x1b[0A");

    // Verify every rendered line at columns=64 fits strictly within columns - 1 = 63
    const lines64 = stripAnsi(rendered64).split("\n");
    assert.equal(lines64.length, 6);
    for (const line of lines64) {
      assert.ok(
        visibleWidth(line) <= 63,
        `Line exceeded columns-1 (63): width=${visibleWidth(line)} line=${JSON.stringify(line)}`
      );
    }

    // All 6 compact stage badges must appear intact at columns === 64
    const plain64 = lines64.join("\n");
    for (const badge of ["ANL✓", "DES✓", "IMP►", "GNT·", "PAL·", "PUB·"]) {
      assert.ok(plain64.includes(badge), `Expected stage badge ${badge} at columns=64`);
    }

    // Grow to 80 cols, then shrink to 40 cols (each 79-col line wraps into 2 physical rows -> 12 rows -> \x1b[11A)
    stream.columns = 80;
    stream.emit("resize");
    stream.clearChunks();

    stream.columns = 40;
    stream.emit("resize");
    const shrinkOut = stream.allOutput();
    assert.ok(
      shrinkOut.includes("\x1b[11A"),
      `Expected wrapped physical row clear \\x1b[11A on 80->40 shrink, got ${JSON.stringify(shrinkOut)}`
    );
    assert.equal(shrinkOut.includes("\x1b[0A"), false);

    // Compact 1-line mode at columns=40: verify width <= 39 and tick never emits \x1b[0A
    const compactAfterShrink = stripAnsi(shrinkOut.slice(shrinkOut.indexOf("\x1b[0J") + 4));
    assert.equal(compactAfterShrink.split("\n").length, 1);
    assert.ok(visibleWidth(compactAfterShrink) <= 39);

    stream.clearChunks();
    animator.tick();
    const compactTick = stream.allOutput();
    assert.equal(compactTick.includes("\x1b[0A"), false, "Compact mode must never emit \\x1b[0A");
    assert.ok(compactTick.includes("\r\x1b[0J"));

    animator.stop();
  });

  it("coordinates milestones, optional soft-failures, writeLogLine, pause/resume, and idempotent stop", () => {
    const stream = createMockTtyStream({ isTTY: true, columns: 80 });
    const timers = createFakeTimers();

    const animator = createCliAnimator({
      stream,
      env: { WT_SESSION: "1" },
      platform: "win32",
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
    });

    animator.handleProgress({
      type: "step_started",
      persona: "gauntlet",
      stage: "GAUNTLET",
      step: "gauntlet:lint",
      label: "Running lint",
    });

    // Optional soft failure clears live block, writes warning milestone, redraws live block underneath
    stream.clearChunks();
    animator.handleProgress({
      type: "step_failed",
      persona: "gauntlet",
      stage: "GAUNTLET",
      step: "gauntlet:lint",
      label: "lint",
      required: false,
      exitCode: 1,
      durationMs: 800,
    });
    const optFailOut = stream.allOutput();
    assert.ok(optFailOut.includes("\x1b[0J"), "Should clear live block before milestone");
    assert.ok(
      stripAnsi(optFailOut).includes("! Gauntlet — lint (optional) failed (exit 1, 0.8s, continuing)")
    );
    assert.ok(stripAnsi(optFailOut).includes("Ctrl+C to interrupt"), "Should redraw card underneath");

    // Required failure milestone
    stream.clearChunks();
    animator.handleProgress({
      type: "step_failed",
      persona: "gauntlet",
      stage: "GAUNTLET",
      step: "gauntlet:test",
      label: "test",
      required: true,
      exitCode: 1,
      durationMs: 2100,
    });
    assert.ok(stripAnsi(stream.allOutput()).includes("✗ Gauntlet — test failed (exit 1, 2.1s)"));

    // Cached step milestone
    stream.clearChunks();
    animator.handleProgress({
      type: "step_completed",
      persona: "goldfish",
      stage: "ANALYZING",
      step: "goldfish-zoom-out",
      label: "lens 1/3: zoom-out",
      cached: true,
    });
    assert.ok(stripAnsi(stream.allOutput()).includes("✓ Goldfish — lens 1/3: zoom-out (cached)"));

    // writeLogLine clears, writes sanitized log line, redraws card
    stream.clearChunks();
    animator.writeLogLine("[guild:stdout] \x1b[31mHello log\x1b[0m");
    const logOut = stream.allOutput();
    assert.ok(logOut.includes("\x1b[0J"));
    assert.ok(stripAnsi(logOut).includes("[guild:stdout] Hello log\n"));
    assert.ok(stripAnsi(logOut).includes("Ctrl+C to interrupt"));

    // pause() clears live block, stops timer, restores cursor, retains resize listener
    stream.clearChunks();
    animator.pause();
    assert.equal(timers.activeCount, 0);
    assert.equal(stream.listenerCount("resize"), 1);
    assert.ok(stream.allOutput().includes("\x1b[?25h"));

    // resume() + next step_started restarts timer & rendering cleanly
    stream.clearChunks();
    animator.resume();
    assert.equal(stream.chunks.length, 0, "resume() must not flash an empty frame");

    animator.handleProgress({
      type: "step_started",
      persona: "sage",
      stage: "ANALYZING",
      step: "sage-draft",
      label: "Drafting spec.draft.md",
    });
    assert.equal(timers.activeCount, 1);
    assert.ok(stream.allOutput().includes("\x1b[?25l"));

    // stop() restores cursor exactly once even when called repeatedly
    stream.clearChunks();
    animator.stop();
    animator.stop();
    animator.stop();
    const stopOut = stream.allOutput();
    const showMatches = stopOut.match(/\x1b\[\?25h/g) ?? [];
    assert.equal(showMatches.length, 1, "stop() must emit \\x1b[?25h exactly once");
    assert.equal(timers.activeCount, 0);
    assert.equal(stream.listenerCount("resize"), 0);
  });

  it("writes zero ANSI escapes and starts zero timers in non-animated mode", () => {
    const stream = createMockTtyStream({ isTTY: false, columns: 80 });
    const timers = createFakeTimers();

    const animator = createCliAnimator({
      stream,
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
    });

    assert.equal(animator.isAnimated(), false);
    animator.handleProgress({
      type: "step_started",
      persona: "sage",
      stage: "ANALYZING",
      step: "sage-draft",
      label: "Drafting",
    });
    animator.tick();
    animator.writeLogLine("plain \x1b[31mlog\x1b[0m line");
    animator.pause();
    animator.resume();
    animator.stop();

    assert.equal(timers.createdCount, 0);
    assert.equal(stream.allOutput(), "plain log line\n");
    assert.equal(/\x1b/.test(stream.allOutput()), false);
  });

  it("supports keepActive worker milestones, concurrent rateLimitWaitCount, and wave Encounter HP", () => {
    const stream = createMockTtyStream({ isTTY: true, columns: 90 });
    const timers = createFakeTimers();
    let now = 5000;

    const animator = createCliAnimator({
      stream,
      env: { WT_SESSION: "1", NO_COLOR: "1" },
      platform: "win32",
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
      nowFn: () => now,
    });

    animator.handleProgress({
      type: "quest_init",
      stage: "IMPLEMENTING",
      questMeta: { questId: "q-22", issueNumber: 22, issueTitle: "Parallel waves", isBoss: true },
    });

    animator.handleProgress({
      type: "step_started",
      persona: "artificer",
      stage: "IMPLEMENTING",
      step: "artificer-a1-w2",
      label: "Wave 2/3 · parallel",
      detail: "parallel · 0/2 workers",
      attempt: 1,
      waveIndex: 2,
      waveTotal: 3,
      workersDone: 0,
      workersTotal: 2,
    });

    // Two concurrent workers hit rate limits; clearing one keeps campfire overlay active until both clear
    animator.handleProgress({
      type: "rate_limit_wait",
      persona: "artificer",
      step: "artificer-a1-w2-a",
      delayMs: 5000,
    });
    animator.handleProgress({
      type: "rate_limit_wait",
      persona: "artificer",
      step: "artificer-a1-w2-b",
      delayMs: 5000,
    });

    stream.clearChunks();
    animator.handleProgress({
      type: "step_retry",
      persona: "artificer",
      step: "artificer-a1-w2-a",
      retryAttempt: 1,
      retryMax: 3,
    });
    assert.ok(
      stripAnsi(stream.allOutput()).includes("quota") ||
        stripAnsi(stream.allOutput()).includes("rate-limit") ||
        stripAnsi(stream.allOutput()).includes("embers"),
      "Campfire overlay should stay active while a second worker is still cooling down"
    );

    // Worker A finishes with keepActive: true -> prints milestone AND keeps stage card alive
    stream.clearChunks();
    animator.handleProgress({
      type: "step_completed",
      persona: "artificer",
      stage: "IMPLEMENTING",
      step: "artificer-a1-w2-a",
      label: "Wave 2/3 · task-a",
      detail: "parallel · 1/2 workers",
      durationMs: 8400,
      waveIndex: 2,
      waveTotal: 3,
      workersDone: 1,
      workersTotal: 2,
      keepActive: true,
    });
    const workerOut = stripAnsi(stream.allOutput());
    assert.ok(workerOut.includes("Wave 2/3 · task-a"));
    assert.ok(workerOut.includes("1/2 workers"));
    assert.ok(workerOut.includes("Ctrl+C to interrupt"));

    // Pause + resume confirms hasActiveStep remained true
    stream.clearChunks();
    animator.pause();
    animator.resume();
    assert.ok(timers.activeCount === 1, "Active wave card should resume after keepActive milestone");

    animator.stop();

    // Encounter HP interpolates smoothly across waves (75% -> 50%)
    const hpW1 = computeEncounterHp({ stage: "IMPLEMENTING", waveIndex: 1, waveTotal: 3 });
    const hpW2 = computeEncounterHp({ stage: "IMPLEMENTING", waveIndex: 2, waveTotal: 3 });
    const hpW3 = computeEncounterHp({ stage: "IMPLEMENTING", waveIndex: 3, waveTotal: 3 });
    assert.equal(hpW1.hp, 75);
    assert.equal(hpW2.hp, 63);
    assert.equal(hpW3.hp, 50);

    assert.ok(visibleWidth(getFlavorCopy({ persona: "artificer", step: "artificer-plan-1" })) <= 40);
    assert.ok(visibleWidth(getFlavorCopy({ persona: "artificer", step: "artificer-a1-w2-task-a" })) <= 40);
  });

  it("seeds initialGold passively on quest_init, accumulates live Gold without double-counting, and renders stepUsage on milestones", () => {
    const stream = createMockTtyStream({ isTTY: true, columns: 84 });
    const timers = createFakeTimers();
    let now = 20_000;

    const animator = createCliAnimator({
      stream,
      env: { WT_SESSION: "1" },
      platform: "win32",
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
      nowFn: () => now,
    });

    // quest_init seeds initialGold passively (0 bytes, 0 timers)
    animator.handleProgress({
      type: "quest_init",
      persona: "guild",
      stage: "ANALYZING",
      questMeta: {
        questId: "q-18",
        issueNumber: 18,
        issueTitle: "Include token counting (as gold)",
        initialGold: 1000,
        goldEstimated: false,
      },
    });
    assert.equal(stream.chunks.length, 0);
    assert.equal(timers.createdCount, 0);

    // step_started renders seeded Gold on Line 6
    animator.handleProgress({
      type: "step_started",
      persona: "sage",
      stage: "ANALYZING",
      step: "sage-draft",
      label: "Drafting spec.draft.md",
    });
    const initialFrame = stripAnsi(stream.allOutput());
    assert.ok(initialFrame.includes("Gold: 1.0k"), `Expected seeded Gold: 1.0k in:\n${initialFrame}`);
    assert.equal(initialFrame.includes("Gold: ~"), false);

    // rate_limit_wait with burned tokens increments totalGold immediately (+200 => 1200)
    stream.clearChunks();
    animator.handleProgress({
      type: "rate_limit_wait",
      persona: "sage",
      step: "sage-draft",
      retryAttempt: 1,
      retryMax: 3,
      delayMs: 5000,
      usage: { totalTokens: 200, estimated: false },
    });
    assert.ok(stripAnsi(stream.allOutput()).includes("Gold: 1.2k"));

    // step_retry increments totalGold (+300 => 1500)
    stream.clearChunks();
    animator.handleProgress({
      type: "step_retry",
      persona: "sage",
      step: "sage-draft",
      retryAttempt: 1,
      retryMax: 3,
      usage: { totalTokens: 300, estimated: false },
    });
    assert.ok(stripAnsi(stream.allOutput()).includes("Gold: 1.5k"));

    // step_progress does not increment totalGold
    stream.clearChunks();
    animator.handleProgress({
      type: "step_progress",
      persona: "sage",
      step: "sage-draft",
      detail: "Validating output",
      usage: { totalTokens: 9999, estimated: false },
    });
    assert.ok(stripAnsi(stream.allOutput()).includes("Gold: 1.5k"));

    // step_completed displays stepUsage on milestone line, but increments totalGold ONLY by single-invocation usage (+500 => 2000)
    stream.clearChunks();
    animator.handleProgress({
      type: "step_completed",
      persona: "sage",
      stage: "ANALYZING",
      step: "sage-draft",
      label: "Drafted spec.draft.md",
      durationMs: 4200,
      usage: { totalTokens: 500, estimated: false },
      stepUsage: { totalTokens: 800, estimated: false },
      keepActive: true,
    });
    const completedOut = stripAnsi(stream.allOutput());
    assert.ok(
      completedOut.includes("✓ Sage — Drafted spec.draft.md (800 gold, 4.2s)"),
      `Expected stepUsage before duration in:\n${completedOut}`
    );
    assert.ok(
      completedOut.includes("Gold: 2.0k"),
      `Expected single-invocation delta (2.0k, not 2.3k) in:\n${completedOut}`
    );

    // Cached step_completed neither adds Gold nor prints Gold on milestone
    stream.clearChunks();
    animator.handleProgress({
      type: "step_completed",
      persona: "goldfish",
      stage: "ANALYZING",
      step: "goldfish-design",
      label: "lens 1/1: design",
      cached: true,
      usage: { totalTokens: 5000, estimated: false },
      keepActive: true,
    });
    const cachedOut = stripAnsi(stream.allOutput());
    assert.ok(cachedOut.includes("✓ Goldfish — lens 1/1: design (cached)"));
    assert.equal(cachedOut.includes("5,000 gold"), false);
    assert.ok(cachedOut.includes("Gold: 2.0k"));

    // Rollup step_completed without usage leaves totalGold untouched
    stream.clearChunks();
    animator.handleProgress({
      type: "step_completed",
      persona: "artificer",
      stage: "IMPLEMENTING",
      step: "artificer-a1-w1",
      label: "Wave 1/1 checkpointed",
      durationMs: 1200,
      keepActive: true,
    });
    const rollupOut = stripAnsi(stream.allOutput());
    assert.ok(rollupOut.includes("✓ Artificer — Wave 1/1 checkpointed (1.2s)"));
    assert.ok(rollupOut.includes("Gold: 2.0k"));

    // step_failed with estimated usage flips goldEstimated -> true, increments by usage (+400 => 2400), and renders stepUsage on milestone
    stream.clearChunks();
    animator.handleProgress({
      type: "step_failed",
      persona: "artificer",
      stage: "IMPLEMENTING",
      step: "artificer-plan-1",
      label: "artificer-plan-1",
      durationMs: 3100,
      usage: { totalTokens: 400, estimated: true },
      stepUsage: { totalTokens: 620, estimated: true },
      keepActive: true,
    });
    const failedOut = stripAnsi(stream.allOutput());
    assert.ok(
      failedOut.includes("✗ Artificer — artificer-plan-1 failed (~620 gold, 3.1s)"),
      `Expected estimated stepUsage on failed milestone in:\n${failedOut}`
    );
    assert.ok(
      failedOut.includes("Gold: ~2.4k"),
      `Expected estimated cumulative Gold ~2.4k in:\n${failedOut}`
    );

    // step_failed without stepUsage falls back to event.usage
    stream.clearChunks();
    animator.handleProgress({
      type: "step_failed",
      persona: "paladin",
      stage: "PALADIN",
      step: "paladin-1",
      label: "paladin-1",
      durationMs: 1500,
      usage: { totalTokens: 600, estimated: false },
    });
    const failedFallbackOut = stripAnsi(stream.allOutput());
    assert.ok(failedFallbackOut.includes("✗ Paladin — paladin-1 failed (600 gold, 1.5s)"));
    assert.ok(failedFallbackOut.includes("Gold: ~3.0k"));

    animator.stop();
  });

  it("enforces Line 6 Gold width at columns=64 under NO_COLOR=1 and legacy win32 ASCII, and adapts compact mode Gold by width", () => {
    // 1. Legacy Win32 conhost + NO_COLOR=1 at columns === 64 (cardWidth === 63)
    const winStream = createMockTtyStream({ isTTY: true, columns: 64 });
    const winTimers = createFakeTimers();
    const winAnimator = createCliAnimator({
      stream: winStream,
      env: { NO_COLOR: "1" },
      platform: "win32",
      setIntervalFn: winTimers.setIntervalFn,
      clearIntervalFn: winTimers.clearIntervalFn,
    });

    winAnimator.handleProgress({
      type: "quest_init",
      stage: "IMPLEMENTING",
      questMeta: {
        questId: "q-18",
        issueNumber: 18,
        issueTitle: "Include token counting",
        initialGold: 20100,
        goldEstimated: true,
      },
    });
    winAnimator.handleProgress({
      type: "step_started",
      persona: "artificer",
      stage: "IMPLEMENTING",
      step: "artificer-1",
      label: "Forging wave 1/2",
    });

    const winRaw = winStream.allOutput();
    assert.equal(/\x1b\[[0-9;]*m/.test(winRaw), false, "NO_COLOR=1 must emit zero SGR color codes");
    const winLines = stripAnsi(winRaw).split("\n");
    assert.equal(winLines.length, 6);
    for (const line of winLines) {
      assert.ok(
        visibleWidth(line) <= 63,
        `ASCII line exceeded cardWidth 63: width=${visibleWidth(line)} line=${JSON.stringify(line)}`
      );
    }
    const line6Ascii = winLines[5];
    assert.ok(line6Ascii.startsWith("+- Gold: ~20.1k "));
    assert.ok(line6Ascii.endsWith(" Ctrl+C to interrupt -+"));
    assert.equal(visibleWidth(line6Ascii), 63);
    winAnimator.stop();

    // 2. Unicode card at columns === 64 with extreme token count stays within cardWidth === 63
    const uniStream = createMockTtyStream({ isTTY: true, columns: 64 });
    const uniTimers = createFakeTimers();
    const uniAnimator = createCliAnimator({
      stream: uniStream,
      env: { WT_SESSION: "1" },
      platform: "win32",
      setIntervalFn: uniTimers.setIntervalFn,
      clearIntervalFn: uniTimers.clearIntervalFn,
    });
    uniAnimator.handleProgress({
      type: "quest_init",
      stage: "IMPLEMENTING",
      questMeta: { questId: "q-18", initialGold: 12_400 },
    });
    uniAnimator.handleProgress({
      type: "step_started",
      persona: "artificer",
      stage: "IMPLEMENTING",
      step: "artificer-1",
      label: "Forging",
    });
    const uniLines = stripAnsi(uniStream.allOutput()).split("\n");
    assert.equal(uniLines.length, 6);
    assert.ok(uniLines[5].startsWith("└─ Gold: 12.4k "));
    assert.ok(uniLines[5].endsWith(" Ctrl+C to interrupt ─┘"));
    assert.ok(visibleWidth(uniLines[5]) <= 63);
    uniAnimator.stop();

    // 3. Compact mode (columns < 64): shows Gold when maxWidth >= prefixW + elapsedW + goldW + 14
    const wideCompactStream = createMockTtyStream({ isTTY: true, columns: 52 });
    const wideCompactTimers = createFakeTimers();
    let now = 100_000;
    const wideCompactAnimator = createCliAnimator({
      stream: wideCompactStream,
      env: { WT_SESSION: "1", NO_COLOR: "1" },
      platform: "win32",
      setIntervalFn: wideCompactTimers.setIntervalFn,
      clearIntervalFn: wideCompactTimers.clearIntervalFn,
      nowFn: () => now,
    });
    wideCompactAnimator.handleProgress({
      type: "quest_init",
      stage: "IMPLEMENTING",
      questMeta: { questId: "q-18", initialGold: 20100 },
    });
    wideCompactAnimator.handleProgress({
      type: "step_started",
      persona: "artificer",
      stage: "IMPLEMENTING",
      step: "artificer-1",
      label: "Forging wave 1/2",
    });
    const wideCompactLine = stripAnsi(wideCompactStream.allOutput());
    assert.ok(wideCompactLine.includes("20.1k 00:00"), `Expected compact Gold next to elapsed in ${JSON.stringify(wideCompactLine)}`);
    assert.ok(visibleWidth(wideCompactLine) <= 51);
    assert.equal(/\x1b\[[0-9;]*m/.test(wideCompactStream.allOutput()), false);

    // Shrink to narrow compact width (columns = 32 -> maxWidth = 31 < 9 + 5 + 5 + 14 = 33) -> omits Gold
    wideCompactStream.clearChunks();
    wideCompactStream.columns = 32;
    wideCompactStream.emit("resize");
    const narrowRaw = wideCompactStream.allOutput();
    const narrowCompactLine = stripAnsi(narrowRaw.slice(narrowRaw.indexOf("\x1b[0J") + 4));
    assert.equal(narrowCompactLine.includes("20.1k"), false, "Narrow compact line must omit Gold");
    assert.ok(narrowCompactLine.includes("00:00"));
    assert.ok(visibleWidth(narrowCompactLine) <= 31);
    wideCompactAnimator.stop();
  });

  it("handles parallel Goldfish lenses smoothly (keepActive HP 95%->93%->90%, validation vs rate_limit retry, keepActive step_failed)", () => {
    const stream = createMockTtyStream({ isTTY: true, columns: 90 });
    const timers = createFakeTimers();
    let now = 50_000;

    const animator = createCliAnimator({
      stream,
      env: { WT_SESSION: "1", NO_COLOR: "1" },
      platform: "win32",
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
      nowFn: () => now,
    });

    animator.handleProgress({
      type: "quest_init",
      stage: "ANALYZING",
      questMeta: {
        questId: "q-4",
        issueNumber: 4,
        issueTitle: "Bounded parallel Goldfish",
        isBoss: true,
      },
    });

    // 1. Batch step_started -> 95% HP (lensIndex 1/3)
    animator.handleProgress({
      type: "step_started",
      persona: "goldfish",
      stage: "ANALYZING",
      step: "goldfish-lenses",
      label: "Auditing spec draft (parallel)",
      detail: "0/3 lenses · cap=2",
      lensIndex: 1,
      lensTotal: 3,
    });
    const startOut = stripAnsi(stream.allOutput());
    assert.ok(startOut.includes("95%"), `Expected 95% HP on start:\n${startOut}`);
    assert.ok(startOut.includes("Auditing spec draft (parallel)"));
    assert.ok(startOut.includes("0/3 lenses · cap=2"));

    // 2. First lens completes with keepActive: true -> milestone + 93% HP (lensIndex 2/3)
    stream.clearChunks();
    animator.handleProgress({
      type: "step_completed",
      persona: "goldfish",
      stage: "ANALYZING",
      step: "goldfish-design",
      label: "lens 2/3: design",
      detail: "1/3 lenses · cap=2",
      lensIndex: 2,
      lensTotal: 3,
      counts: { BLOCKER: 0, MAJOR: 1, NIT: 2 },
      durationMs: 1200,
      keepActive: true,
    });
    const afterFirst = stripAnsi(stream.allOutput());
    assert.ok(afterFirst.includes("✓ Goldfish — lens 2/3: design (0 BLOCKER, 1 MAJOR, 2 NIT, 1.2s)"));
    assert.ok(afterFirst.includes("93%"), `Expected 93% HP after first lens:\n${afterFirst}`);
    assert.ok(afterFirst.includes("1/3 lenses · cap=2"));

    // 3. Validation retry without campfire does NOT clobber batch label
    stream.clearChunks();
    animator.handleProgress({
      type: "step_retry",
      retryKind: "validation",
      persona: "goldfish",
      stage: "ANALYZING",
      step: "goldfish-readiness",
      label: "Auditing spec draft",
      detail: "Markdown retry 1/5",
      retryAttempt: 1,
      retryMax: 5,
      keepActive: true,
    });
    const afterValRetry = stripAnsi(stream.allOutput());
    assert.ok(
      afterValRetry.includes("Auditing spec draft (parallel)"),
      `Validation retry must preserve parallel batch label:\n${afterValRetry}`
    );
    assert.ok(afterValRetry.includes("Markdown retry 1/5"));

    // 4. Sibling hits rate limit -> campfire overlay active; validation retry from other lens MUST NOT clear campfire
    stream.clearChunks();
    animator.handleProgress({
      type: "rate_limit_wait",
      persona: "goldfish",
      step: "goldfish-zoom-out",
      label: "Rate limit hit — cooling down",
      retryAttempt: 1,
      retryMax: 3,
      delayMs: 10_000,
    });
    const campfireOut = stripAnsi(stream.allOutput());
    assert.ok(campfireOut.includes("Zzz"));
    assert.ok(campfireOut.includes("Rate limit hit — cooling down"));

    stream.clearChunks();
    animator.handleProgress({
      type: "step_retry",
      retryKind: "validation",
      persona: "goldfish",
      stage: "ANALYZING",
      step: "goldfish-readiness",
      label: "Auditing spec draft",
      detail: "Markdown retry 2/5",
      retryAttempt: 2,
      retryMax: 5,
      keepActive: true,
    });
    const stillCampfire = stripAnsi(stream.allOutput());
    assert.ok(
      stillCampfire.includes("Zzz"),
      `Validation retry must NOT clear sibling's campfire overlay:\n${stillCampfire}`
    );
    assert.ok(stillCampfire.includes("Rate limit hit — cooling down"));
    assert.equal(stillCampfire.includes("Markdown retry 2/5"), false);

    // Rate-limit retry clears campfire overlay properly
    stream.clearChunks();
    animator.handleProgress({
      type: "step_retry",
      retryKind: "rate_limit",
      persona: "goldfish",
      step: "goldfish-zoom-out",
      label: "Retrying after rate-limit cooldown",
      retryAttempt: 1,
      retryMax: 3,
    });
    const clearedCampfire = stripAnsi(stream.allOutput());
    assert.equal(clearedCampfire.includes("Zzz"), false, "rate_limit retry must clear campfire");

    // 5. Second lens completes with keepActive: true -> 90% HP (lensIndex 3/3)
    stream.clearChunks();
    animator.handleProgress({
      type: "step_completed",
      persona: "goldfish",
      stage: "ANALYZING",
      step: "goldfish-readiness",
      label: "lens 3/3: readiness",
      detail: "2/3 lenses · cap=2",
      lensIndex: 3,
      lensTotal: 3,
      durationMs: 1400,
      keepActive: true,
    });
    const afterSecond = stripAnsi(stream.allOutput());
    assert.ok(afterSecond.includes("90%"), `Expected 90% HP after second lens:\n${afterSecond}`);
    assert.ok(afterSecond.includes("2/3 lenses · cap=2"));

    // 6. Per-lens step_failed with keepActive: true preserves active card (pause/resume re-activates) until final batch step_failed
    stream.clearChunks();
    animator.handleProgress({
      type: "step_failed",
      persona: "goldfish",
      stage: "ANALYZING",
      step: "goldfish-zoom-out",
      label: "Auditing spec draft",
      summary: "timeout",
      lensIndex: 3,
      lensTotal: 3,
      keepActive: true,
    });
    const afterKeepActiveFail = stripAnsi(stream.allOutput());
    assert.ok(afterKeepActiveFail.includes("✗ Goldfish — Auditing spec draft failed"));
    animator.pause();
    stream.clearChunks();
    animator.resume();
    assert.ok(
      stream.allOutput().length > 0,
      "step_failed with keepActive: true must preserve hasActiveStep"
    );

    // Final non-keepActive batch step_failed clears hasActiveStep
    animator.handleProgress({
      type: "step_failed",
      persona: "goldfish",
      stage: "ANALYZING",
      step: "goldfish-lenses",
      label: "Auditing spec draft (parallel)",
      summary: "timeout",
    });
    animator.pause();
    stream.clearChunks();
    animator.resume();
    assert.equal(
      stream.allOutput().length,
      0,
      "Final non-keepActive step_failed must clear hasActiveStep"
    );

    animator.stop();
  });
});
