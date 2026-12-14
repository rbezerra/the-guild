import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_FALLBACK_EXCERPT_CHARS,
  MAX_REPORT_FAILURES,
  buildFailureSummary,
  cleanFallbackExcerpt,
  normalizeFailureFile,
  parseCommandFailures,
  parseFailureSummaryFromExcerpt,
  stripAnsi,
} from "../src/core/gauntlet-parser.mjs";

describe("core/gauntlet-parser", () => {
  it("stripAnsi removes SGR color codes, OSC hyperlinks, and normalizes CRLF/CR", () => {
    const raw =
      "\x1b[31mFAIL\x1b[0m \x1b]8;;https://example.com\x07test/a.test.mjs\x1b]8;;\x07\r\n" +
      "\x1b[1;33mwarning\x1b[m\rnext\x1b]8;;file:///x\x1b\\link\x1b]8;;\x1b\\";
    assert.equal(stripAnsi(raw), "FAIL test/a.test.mjs\nwarning\nnextlink");
    assert.equal(stripAnsi(null), "");
    assert.equal(stripAnsi(undefined), "");
  });

  it("normalizeFailureFile strips Windows/POSIX repoPath with boundary safety, decodes file:// URLs, and never leaks host paths", () => {
    // Windows and POSIX repoPath stripping
    assert.equal(
      normalizeFailureFile("D:\\Codes\\the-guild\\test\\gauntlet.test.mjs", "D:\\Codes\\the-guild"),
      "test/gauntlet.test.mjs"
    );
    assert.equal(
      normalizeFailureFile("/home/dev/the-guild/src/core/comments.mjs", "/home/dev/the-guild"),
      "src/core/comments.mjs"
    );

    // Sibling prefix must NOT be corrupted into -work/test/a.test.mjs
    const siblingWithProjectTail = normalizeFailureFile(
      "D:\\Codes\\the-guild-work\\test\\a.test.mjs",
      "D:\\Codes\\the-guild"
    );
    assert.equal(siblingWithProjectTail, "test/a.test.mjs");
    assert.equal(siblingWithProjectTail.includes("-work"), false);

    const siblingWithoutAnchor = normalizeFailureFile(
      "D:\\Codes\\the-guild-work\\notes\\scratch.mjs",
      "D:\\Codes\\the-guild"
    );
    assert.equal(siblingWithoutAnchor, "scratch.mjs");
    assert.equal(siblingWithoutAnchor.includes("-work"), false);

    // POSIX and Windows file:// URLs (including percent-encoded spaces)
    assert.equal(
      normalizeFailureFile("file:///home/dev/the-guild/test/a.test.mjs", "/home/dev/the-guild"),
      "test/a.test.mjs"
    );
    assert.equal(
      normalizeFailureFile(
        "file:///D:/Codes/the-guild/test/a%20b.test.mjs",
        "D:\\Codes\\the-guild"
      ),
      "test/a b.test.mjs"
    );

    // Docker container paths and unmatched host-absolute paths
    assert.equal(normalizeFailureFile("/app/test/foo_test.exs", null), "test/foo_test.exs");
    assert.equal(normalizeFailureFile("/app/api/test/bar_test.exs", "D:\\Codes\\ticket-rush"), "api/test/bar_test.exs");
    assert.equal(normalizeFailureFile("/Users/alice/Desktop/scratch.mjs", null), "scratch.mjs");

    // Relative paths preserved cleanly
    assert.equal(normalizeFailureFile("./test/unit.test.mjs", null), "test/unit.test.mjs");
    assert.equal(normalizeFailureFile("  'test/quoted.test.mjs'  ", null), "test/quoted.test.mjs");
    assert.equal(normalizeFailureFile("", null), null);
  });

  it("parses node --test spec reporter failures with Node 22 blank-line assertions, counts, Windows paths, and subtest filtering", () => {
    const raw = [
      "▶ parent suite",
      "  ✔ passes cleanly (0.5ms)",
      "  ✖ calculates total correctly (1.2ms)",
      "✖ parent suite (3.1ms)",
      "ℹ tests 12",
      "ℹ suites 1",
      "ℹ pass 10",
      "ℹ fail 2",
      "ℹ skipped 0",
      "",
      "✖ failing tests:",
      "",
      "test at D:\\My Repo\\the-guild\\test\\suite wrapper.test.mjs:3:1",
      "✖ parent suite (3.1ms)",
      "  Error [ERR_TEST_FAILURE]: 1 subtest failed",
      "      at Test.run (node:internal/test_runner/test:1054:25) {",
      "    failureType: 'subtestsFailed',",
      "    code: 'ERR_TEST_FAILURE'",
      "  }",
      "",
      "test at D:\\My Repo\\the-guild\\test\\math utils.test.mjs:42:3",
      "✖ calculates total correctly (1.234ms)",
      "  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:",
      "",
      "  1 !== 2",
      "",
      "      at TestContext.<anonymous> (file:///D:/My%20Repo/the-guild/test/math%20utils.test.mjs:43:10)",
      "      at async Test.run (node:internal/test_runner/test:1054:7) {",
      "    generatedMessage: true,",
      "    code: 'ERR_ASSERTION',",
      "    actual: 1,",
      "    expected: 2,",
      "    operator: 'strictEqual'",
      "  }",
      "",
      "test at D:\\My Repo\\the-guild\\test\\deep.test.mjs:19:1",
      "✖ compares objects (0.8ms)",
      "  AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:",
      "  + actual - expected",
      "",
      "    {",
      "  +   ok: false",
      "  -   ok: true",
      "    }",
      "      at TestContext.<anonymous> (file:///D:/My%20Repo/the-guild/test/deep.test.mjs:20:10)",
    ].join("\n");

    const parsed = parseCommandFailures(raw, {
      commandName: "test",
      exitCode: 1,
      repoPath: "D:\\My Repo\\the-guild",
    });

    assert.equal(parsed.runner, "node-test");
    assert.deepEqual(parsed.counts, { total: 12, passed: 10, failed: 2, skipped: 0 });
    assert.equal(parsed.failures.length, 2);
    assert.equal(parsed.fallbackExcerpt, "");

    assert.deepEqual(parsed.failures[0], {
      command: "test",
      runner: "node-test",
      name: "calculates total correctly",
      file: "test/math utils.test.mjs",
      line: 42,
      reason: "AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: 1 !== 2",
    });

    assert.deepEqual(parsed.failures[1], {
      command: "test",
      runner: "node-test",
      name: "compares objects",
      file: "test/deep.test.mjs",
      line: 19,
      reason: "AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:",
    });

    // Stack frames must not leak into reasons
    for (const f of parsed.failures) {
      assert.equal(f.reason.includes("node:internal/test_runner"), false);
      assert.equal(f.reason.includes("+ actual - expected"), false);
    }
  });

  it("parses node --test crashed/module-load failed test files without test at lines and pulls stderr reason", () => {
    const syntaxCrash = [
      "✖ test\\broken.test.mjs (45.12ms)",
      "  'test failed'",
      "",
      "ℹ tests 1",
      "ℹ pass 0",
      "ℹ fail 1",
      "",
      "✖ failing tests:",
      "",
      "✖ test\\broken.test.mjs (45.12ms)",
      "  'test failed'",
      "file:///D:/Codes/the-guild/test/broken.test.mjs:5",
      "const x = ;",
      "          ^",
      "",
      "SyntaxError: Unexpected token ';'",
      "    at compileSourceTextModule (node:internal/modules/esm/utils:337:16)",
    ].join("\n");

    const parsedSyntax = parseCommandFailures(syntaxCrash, {
      commandName: "test",
      repoPath: "D:\\Codes\\the-guild",
    });
    assert.equal(parsedSyntax.runner, "node-test");
    assert.equal(parsedSyntax.failures.length, 1);
    assert.deepEqual(parsedSyntax.failures[0], {
      command: "test",
      runner: "node-test",
      name: "test/broken.test.mjs",
      file: "test/broken.test.mjs",
      line: 5,
      reason: "SyntaxError: Unexpected token ';'",
    });

    const missingMod = [
      "✖ failing tests:",
      "",
      "✖ test/missing-import.test.mjs (12.0ms)",
      "  'test failed'",
      "Error [ERR_MODULE_NOT_FOUND]: Cannot find module 'D:\\Codes\\the-guild\\src\\nope.mjs' imported from D:\\Codes\\the-guild\\test\\missing-import.test.mjs",
      "    at finalizeResolution (node:internal/modules/esm/resolve:275:11)",
    ].join("\n");

    const parsedMissing = parseCommandFailures(missingMod, {
      commandName: "test",
      repoPath: "D:\\Codes\\the-guild",
    });
    assert.equal(parsedMissing.runner, "node-test");
    assert.equal(parsedMissing.failures.length, 1);
    assert.equal(parsedMissing.failures[0].file, "test/missing-import.test.mjs");
    assert.ok(parsedMissing.failures[0].reason.includes("ERR_MODULE_NOT_FOUND"));
  });

  it("captures an early failing node --test test followed by > 20 KB of noisy output", () => {
    const noise = Array.from(
      { length: 400 },
      (_, i) => `  ✔ passing noisy test ${i + 1} (${"z".repeat(45)}) (0.1ms)`
    ).join("\n");
    assert.ok(noise.length > 20_000);

    const raw = [
      "✖ early failing test (1.0ms)",
      "  AssertionError [ERR_ASSERTION]: early failure",
      "      at TestContext.<anonymous> (file:///repo/test/early.test.mjs:11:5)",
      noise,
      "ℹ tests 401",
      "ℹ pass 400",
      "ℹ fail 1",
      "",
      "✖ failing tests:",
      "",
      "test at /repo/test/early.test.mjs:10:1",
      "✖ early failing test (1.0ms)",
      "  AssertionError [ERR_ASSERTION]: early failure",
      "      at TestContext.<anonymous> (file:///repo/test/early.test.mjs:11:5)",
    ].join("\n");

    const parsed = parseCommandFailures(raw, { commandName: "test", repoPath: "/repo" });
    assert.equal(parsed.runner, "node-test");
    assert.equal(parsed.failures.length, 1);
    assert.equal(parsed.failures[0].name, "early failing test");
    assert.equal(parsed.failures[0].file, "test/early.test.mjs");
    assert.equal(parsed.failures[0].line, 10);
    assert.equal(parsed.failures[0].reason, "AssertionError [ERR_ASSERTION]: early failure");
  });

  it("parses Elixir ExUnit failures with container/Windows paths, counts, and no stacktrace, while rejecting false positives", () => {
    const exunitRaw = [
      "Running ExUnit with seed: 99999, max_cases: 16",
      "....",
      "",
      "  1) test creates reservation when available (TicketRush.ReservationsTest)",
      "     /app/test/ticket_rush/reservations_test.exs:42",
      "     Assertion with == failed",
      "     code:  assert result == :ok",
      "     left:  {:error, :sold_out}",
      "     right: :ok",
      "     stacktrace:",
      "       test/ticket_rush/reservations_test.exs:45: (test)",
      "",
      "  2) test rejects invalid payload (TicketRush.ApiTest)",
      "     D:\\Codes\\ticket-rush\\test\\ticket_rush\\api_test.exs:88",
      "     ** (MatchError) no match of right hand side value: {:error, :bad_request}",
      "     stacktrace:",
      "       (ticket_rush 0.1.0) lib/ticket_rush/orders.ex:12: TicketRush.Orders.create/1",
      "       test/ticket_rush/api_test.exs:90: (test)",
      "",
      "Finished in 0.8 seconds (0.2s async, 0.6s sync)",
      "48 tests, 2 failures",
    ].join("\n");

    const parsed = parseCommandFailures(exunitRaw, {
      commandName: "test",
      repoPath: "D:\\Codes\\ticket-rush",
    });

    assert.equal(parsed.runner, "exunit");
    assert.deepEqual(parsed.counts, { total: 48, passed: 46, failed: 2, skipped: null });
    assert.equal(parsed.failures.length, 2);
    assert.equal(parsed.fallbackExcerpt, "");

    assert.equal(parsed.failures[0].file, "test/ticket_rush/reservations_test.exs");
    assert.equal(parsed.failures[0].line, 42);
    assert.ok(parsed.failures[0].name.includes("creates reservation when available"));
    assert.ok(parsed.failures[0].reason.includes("Assertion with == failed"));
    assert.equal(parsed.failures[0].reason.includes("stacktrace"), false);

    assert.equal(parsed.failures[1].file, "test/ticket_rush/api_test.exs");
    assert.equal(parsed.failures[1].line, 88);
    assert.ok(parsed.failures[1].reason.includes("** (MatchError)"));
    assert.equal(parsed.failures[1].reason.includes("TicketRush.Orders.create"), false);

    // Reject unconfirmed numbered compiler/linter output
    const fakeNumbered = [
      "Compiler warnings found:",
      "  1) unused variable foo (lib/foo.ex)",
      "  2) missing @doc annotation (lib/bar.ex)",
    ].join("\n");
    const nonExUnit = parseCommandFailures(fakeNumbered, { commandName: "compile-strict" });
    assert.equal(nonExUnit.runner, "generic");
    assert.equal(nonExUnit.failures.length, 0);
  });

  it("parses secondary runners (node-tap, jest-vitest, pytest, go-test, cargo-test) and preserves cross-runner safety", () => {
    // 1. node-tap
    const tapRaw = [
      "TAP version 13",
      "# Subtest: outer suite",
      "    not ok 1 - leaf assertion fails",
      "      ---",
      "      duration_ms: 1.5",
      "      location: '/repo/test/tap.test.mjs:18:3'",
      "      error: 'Expected 1 to equal 2'",
      "      ...",
      "    1..1",
      "not ok 1 - outer suite",
      "  ---",
      "  failureType: 'subtestsFailed'",
      "  error: '1 subtest failed'",
      "  ...",
      "1..1",
      "# tests 2",
      "# pass 1",
      "# fail 1",
    ].join("\n");
    const tap = parseCommandFailures(tapRaw, { commandName: "test", repoPath: "/repo" });
    assert.equal(tap.runner, "node-tap");
    assert.deepEqual(tap.counts, { total: 2, passed: 1, failed: 1, skipped: null });
    assert.equal(tap.failures.length, 1);
    assert.equal(tap.failures[0].name, "leaf assertion fails");
    assert.equal(tap.failures[0].file, "test/tap.test.mjs");
    assert.equal(tap.failures[0].line, 18);
    assert.equal(tap.failures[0].reason, "Expected 1 to equal 2");

    // 2. jest-vitest (anchored vs unanchored)
    const jestRaw = [
      "FAIL src/cart.test.ts",
      "  ● Cart › applies discount",
      "",
      "    expect(received).toBe(expected)",
      "",
      "      at Object.<anonymous> (src/cart.test.ts:27:19)",
      "",
      "Tests: 1 failed, 9 passed, 10 total",
    ].join("\n");
    const jest = parseCommandFailures(jestRaw, { commandName: "test" });
    assert.equal(jest.runner, "jest-vitest");
    assert.deepEqual(jest.counts, { total: 10, passed: 9, failed: 1, skipped: null });
    assert.equal(jest.failures.length, 1);
    assert.equal(jest.failures[0].file, "src/cart.test.ts");
    assert.equal(jest.failures[0].line, 27);
    assert.equal(jest.failures[0].name, "Cart › applies discount");
    assert.equal(jest.failures[0].reason, "expect(received).toBe(expected)");

    // Unanchored × line without FAIL/summary must be rejected
    const unanchoredCross = parseCommandFailures("  × lint rule failed on line 5", {
      commandName: "lint",
    });
    assert.equal(unanchoredCross.runner, "generic");
    assert.equal(unanchoredCross.failures.length, 0);

    // 3. pytest (short summary + FAILURES fallback)
    const pytestShort = [
      "=================================== FAILURES ===================================",
      "__________________________________ test_div ____________________________________",
      "tests/test_math.py:14: ZeroDivisionError",
      "E   ZeroDivisionError: division by zero",
      "=========================== short test summary info ============================",
      "FAILED tests/test_math.py::test_div - ZeroDivisionError: division by zero",
      "========================= 1 failed, 5 passed in 0.12s ==========================",
    ].join("\n");
    const py1 = parseCommandFailures(pytestShort, { commandName: "pytest" });
    assert.equal(py1.runner, "pytest");
    assert.deepEqual(py1.counts, { total: 6, passed: 5, failed: 1, skipped: null });
    assert.equal(py1.failures.length, 1);
    assert.equal(py1.failures[0].file, "tests/test_math.py");
    assert.equal(py1.failures[0].line, 14);
    assert.equal(py1.failures[0].name, "test_div");
    assert.equal(py1.failures[0].reason, "ZeroDivisionError: division by zero");

    const pytestFallback = [
      "=================================== FAILURES ===================================",
      "_________________________________ test_parse ___________________________________",
      "    def test_parse():",
      ">       assert parse('x') == 1",
      "E       AssertionError: assert 0 == 1",
      "tests/test_parser.py:22: AssertionError",
    ].join("\n");
    const py2 = parseCommandFailures(pytestFallback, { commandName: "pytest" });
    assert.equal(py2.runner, "pytest");
    assert.equal(py2.failures.length, 1);
    assert.equal(py2.failures[0].file, "tests/test_parser.py");
    assert.equal(py2.failures[0].line, 22);
    assert.equal(py2.failures[0].reason, "AssertionError: assert 0 == 1");

    // 4. go-test
    const goRaw = [
      "--- FAIL: TestCalculate (0.01s)",
      "    calc_test.go:33: expected 42, got 41",
      "FAIL",
      "FAIL\texample.com/calc\t0.020s",
    ].join("\n");
    const go = parseCommandFailures(goRaw, { commandName: "go-test" });
    assert.equal(go.runner, "go-test");
    assert.equal(go.failures.length, 1);
    assert.deepEqual(go.failures[0], {
      command: "go-test",
      runner: "go-test",
      name: "TestCalculate",
      file: "calc_test.go",
      line: 33,
      reason: "expected 42, got 41",
    });

    // 5. cargo-test
    const cargoRaw = [
      "failures:",
      "",
      "---- parser::tests::rejects_empty stdout ----",
      "thread 'parser::tests::rejects_empty' panicked at src/parser.rs:77:9:",
      "assertion `left == right` failed",
      "  left: true",
      " right: false",
      "",
      "test result: FAILED. 14 passed; 1 failed; 2 ignored; 0 measured; 0 filtered out",
    ].join("\n");
    const cargo = parseCommandFailures(cargoRaw, { commandName: "cargo-test" });
    assert.equal(cargo.runner, "cargo-test");
    assert.deepEqual(cargo.counts, { total: 17, passed: 14, failed: 1, skipped: 2 });
    assert.equal(cargo.failures.length, 1);
    assert.deepEqual(cargo.failures[0], {
      command: "cargo-test",
      runner: "cargo-test",
      name: "parser::tests::rejects_empty",
      file: "src/parser.rs",
      line: 77,
      reason: "assertion `left == right` failed",
    });

    // 6. Cross-runner safety: node --test output quoting ExUnit/Jest text stays node-test
    const crossRaw = [
      "ℹ tests 1",
      "ℹ pass 0",
      "ℹ fail 1",
      "",
      "✖ failing tests:",
      "",
      "test at test/parser.test.mjs:15:1",
      "✖ quotes other runner output (0.9ms)",
      "  AssertionError [ERR_ASSERTION]: Expected '1) test x (Mod)' to match 'FAIL src/a.test.ts'",
      "      at TestContext.<anonymous> (file:///repo/test/parser.test.mjs:16:5)",
    ].join("\n");
    const cross = parseCommandFailures(crossRaw, { commandName: "test", repoPath: "/repo" });
    assert.equal(cross.runner, "node-test");
    assert.equal(cross.failures.length, 1);
    assert.equal(cross.failures[0].name, "quotes other runner output");
  });

  it("cleanFallbackExcerpt strips noise/stacks, hoists timeouts, guarantees non-empty output, and preserves pass-through strings", () => {
    // Strips JS/Node/Elixir/Python stacks and passing-test noise while keeping error headlines
    const noisy = [
      "\x1b[32m✔ passing test 1\x1b[0m",
      "ok 2 - another pass",
      "....F...",
      "TypeError: Cannot read properties of undefined (reading 'x')",
      "    at Object.run (src/index.mjs:12:4)",
      "    at async Test.run (node:internal/test_runner/test:1054:7)",
      "Traceback (most recent call last):",
      '  File "app.py", line 10, in main',
      "stacktrace:",
      "  (my_app 0.1.0) lib/my_app.ex:44: MyApp.run/1",
      "  test/my_app_test.exs:12: (test)",
    ].join("\n");
    const cleaned = cleanFallbackExcerpt(noisy);
    assert.ok(cleaned.includes("TypeError: Cannot read properties of undefined"));
    assert.equal(cleaned.includes("✔ passing test 1"), false);
    assert.equal(cleaned.includes("node:internal/test_runner"), false);
    assert.equal(cleaned.includes("MyApp.run/1"), false);
    assert.equal(cleaned.includes('File "app.py"'), false);

    // Hoists timeout marker into the first 450 chars even after > 1000 chars of output
    const longWithTimeout =
      Array.from({ length: 40 }, (_, i) => `build log step ${i + 1}: ${"a".repeat(30)}`).join("\n") +
      "\n[timed out after 300000ms]";
    const timedOutCleaned = cleanFallbackExcerpt(longWithTimeout);
    assert.ok(timedOutCleaned.startsWith("[timed out after 300000ms]"));
    assert.ok(timedOutCleaned.indexOf("[timed out after 300000ms]") < 450);

    // All-filtered noise falls back to non-empty ANSI-stripped slice
    const allNoise = [
      "\x1b[32m✔ test 1\x1b[0m",
      "\x1b[32m✔ test 2\x1b[0m",
      "    at foo (src/a.mjs:1:1)",
      "    at bar (node:internal/test:1:1)",
    ].join("\n");
    const nonEmpty = cleanFallbackExcerpt(allNoise);
    assert.ok(nonEmpty.length > 0);
    assert.equal(nonEmpty.includes("\x1b["), false);

    // Preserves short non-noisy strings and synthetic unstructured strings verbatim within maxChars
    assert.equal(cleanFallbackExcerpt("db down"), "db down");
    const synthetic = "```err\n" + "E".repeat(800);
    const passThrough = cleanFallbackExcerpt(synthetic);
    assert.equal(passThrough.length, DEFAULT_FALLBACK_EXCERPT_CHARS);
    assert.ok(passThrough.startsWith("```err\nEEE"));
  });

  it("buildFailureSummary is prototype-safe, JSON-round-trip strict-equal, redacts secrets, deduplicates, and caps at MAX_REPORT_FAILURES", () => {
    const secret = "super-secret-parser-token-9999";

    // Prototype & JSON round-trip safety with __proto__ and constructor command names
    const protoSummary = buildFailureSummary([
      {
        name: "__proto__",
        exitCode: 1,
        output: [
          "ℹ tests 5",
          "ℹ pass 4",
          "ℹ fail 1",
          "✖ failing tests:",
          "test at test/proto.test.mjs:10:1",
          `✖ leaks ${secret} (1ms)`,
          `  Error: boom ${secret}`,
        ].join("\n"),
      },
      {
        name: "constructor",
        exitCode: 1,
        output: [
          "ℹ tests 3",
          "ℹ pass 2",
          "ℹ fail 1",
          "✖ failing tests:",
          "test at test/ctor.test.mjs:5:1",
          "✖ ctor check (1ms)",
          "  Error: failed",
        ].join("\n"),
      },
    ], { secretValues: [secret] });

    assert.equal(Object.getPrototypeOf(protoSummary.commandCounts), Object.prototype);
    assert.equal(({}).failed, undefined);
    assert.equal(Object.hasOwn(protoSummary.commandCounts, "__proto__"), true);
    assert.equal(Object.hasOwn(protoSummary.commandCounts, "constructor"), true);
    assert.deepEqual(JSON.parse(JSON.stringify(protoSummary)), protoSummary);

    // Secret redaction across all emitted fields
    const serialized = JSON.stringify(protoSummary);
    assert.equal(serialized.includes(secret), false);
    assert.ok(serialized.includes("[REDACTED]"));

    // Deduplication and MAX_REPORT_FAILURES cap with accurate totalFailures
    const manyLines = [
      `ℹ tests ${MAX_REPORT_FAILURES + 10}`,
      `ℹ pass 5`,
      `ℹ fail ${MAX_REPORT_FAILURES + 5}`,
      "✖ failing tests:",
      // Duplicate entry should collapse to one
      "test at test/dup.test.mjs:1:1",
      "✖ duplicated test (0.5ms)",
      "  Error: dup",
      "test at test/dup.test.mjs:1:1",
      "✖ duplicated test (0.5ms)",
      "  Error: dup",
    ];
    for (let i = 1; i <= MAX_REPORT_FAILURES + 4; i += 1) {
      manyLines.push(`test at test/f${i}.test.mjs:${i}:1`);
      manyLines.push(`✖ broken case ${i} (0.5ms)`);
      manyLines.push(`  Error: failed #${i}`);
    }

    const capped = buildFailureSummary([
      { name: "test", exitCode: 1, output: manyLines.join("\n") },
    ]);
    assert.equal(capped.failures.length, MAX_REPORT_FAILURES);
    assert.equal(capped.totalFailures, MAX_REPORT_FAILURES + 5);
    assert.equal(
      capped.failures.filter((f) => f.name === "duplicated test").length,
      1
    );

    // parseFailureSummaryFromExcerpt splits multi-command legacy excerpts
    const legacy = parseFailureSummaryFromExcerpt(
      [
        "[command: test exit=1]",
        "ℹ tests 2",
        "ℹ pass 1",
        "ℹ fail 1",
        "✖ failing tests:",
        "test at test/legacy.test.mjs:7:1",
        "✖ legacy fail (1.0ms)",
        "  AssertionError: expected true",
        "",
        "[command: compile exit=2]",
        "error: cannot find symbol",
      ].join("\n")
    );
    assert.equal(legacy.failures.length, 1);
    assert.equal(legacy.failures[0].file, "test/legacy.test.mjs");
    assert.equal(legacy.failures[0].line, 7);
    assert.ok(legacy.fallbackExcerpt.includes("[command: compile exit=2]"));
    assert.ok(legacy.fallbackExcerpt.includes("error: cannot find symbol"));
  });
});
