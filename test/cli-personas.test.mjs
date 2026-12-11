import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { charDisplayWidth, visibleWidth } from "../src/cli/animator.mjs";
import {
  FLAVOR_COPY,
  OVERLAYS,
  PERSONAS,
  SPRITE_COLS,
  SPRITE_ROWS,
  STAGE_BADGES,
  STAGE_ORDER,
  computeEncounterHp,
  getFlavorCopy,
} from "../src/cli/personas.mjs";
import {
  KNOWN_PERSONAS,
  normalizePersona,
  redactEventDeep,
  safeNotify,
} from "../src/core/progress.mjs";

const EXPECTED_PERSONAS = [
  "sage",
  "goldfish",
  "illusionist",
  "artificer",
  "gauntlet",
  "paladin",
  "bard",
  "guild",
];

const EXPECTED_OVERLAYS = ["campfire", "alert", "victory"];

describe("CLI persona sprites, encounter HP, and flavor catalog", () => {
  it("defines all 8 personas and 3 overlays with uniform 4x4x16 single-width frames", () => {
    for (const id of EXPECTED_PERSONAS) {
      const persona = PERSONAS[id];
      assert.ok(persona, `Missing persona definition for "${id}"`);
      assert.equal(persona.id, id);
      assert.ok(typeof persona.name === "string" && persona.name.length > 0);
      assert.ok(typeof persona.badge === "string" && persona.badge.startsWith("["));
      assert.ok(typeof persona.ansiColor === "string" && persona.ansiColor.startsWith("\x1b["));
      assert.equal(persona.frames.unicode.length, 4, `${id} unicode should have 4 frames`);
      assert.equal(persona.frames.ascii.length, 4, `${id} ascii should have 4 frames`);

      for (let f = 0; f < 4; f += 1) {
        const uFrame = persona.frames.unicode[f];
        const aFrame = persona.frames.ascii[f];
        assert.equal(uFrame.length, SPRITE_ROWS, `${id} unicode frame ${f} must have 4 rows`);
        assert.equal(aFrame.length, SPRITE_ROWS, `${id} ascii frame ${f} must have 4 rows`);

        for (let r = 0; r < SPRITE_ROWS; r += 1) {
          const aRow = aFrame[r];
          assert.match(
            aRow,
            /^[\x20-\x7e]{16}$/,
            `${id} ascii frame ${f} row ${r} must be 16 strict 7-bit ASCII chars (got ${JSON.stringify(aRow)})`
          );

          const uRow = uFrame[r];
          const chars = [...uRow];
          assert.equal(
            chars.length,
            SPRITE_COLS,
            `${id} unicode frame ${f} row ${r} must have 16 code points (got ${chars.length}: ${JSON.stringify(uRow)})`
          );
          for (const ch of chars) {
            const cp = ch.codePointAt(0);
            assert.equal(
              charDisplayWidth(cp),
              1,
              `${id} unicode frame ${f} row ${r} char "${ch}" (U+${cp.toString(16)}) must have display width 1`
            );
          }
          assert.equal(visibleWidth(uRow), SPRITE_COLS);
        }
      }
    }

    for (const id of EXPECTED_OVERLAYS) {
      const overlay = OVERLAYS[id];
      assert.ok(overlay, `Missing overlay definition for "${id}"`);
      assert.equal(overlay.frames.unicode.length, 4);
      assert.equal(overlay.frames.ascii.length, 4);

      for (let f = 0; f < 4; f += 1) {
        for (let r = 0; r < SPRITE_ROWS; r += 1) {
          const aRow = overlay.frames.ascii[f][r];
          assert.match(aRow, /^[\x20-\x7e]{16}$/, `overlay ${id} ascii frame ${f} row ${r}`);

          const uRow = overlay.frames.unicode[f][r];
          assert.equal([...uRow].length, SPRITE_COLS);
          for (const ch of uRow) {
            assert.equal(charDisplayWidth(ch.codePointAt(0)), 1);
          }
          assert.equal(visibleWidth(uRow), SPRITE_COLS);
        }
      }
    }
  });

  it("keeps all curated flavor phrases within 40 visible columns for 64-col rich cards", () => {
    function checkList(list, label) {
      assert.ok(Array.isArray(list) && list.length > 0, `Expected non-empty list for ${label}`);
      for (const phrase of list) {
        assert.ok(
          visibleWidth(phrase) <= 40,
          `Flavor copy "${phrase}" in ${label} exceeds 40 cols (${visibleWidth(phrase)})`
        );
      }
    }

    for (const [key, val] of Object.entries(FLAVOR_COPY)) {
      if (Array.isArray(val)) {
        checkList(val, key);
      } else {
        for (const [sub, list] of Object.entries(val)) {
          checkList(list, `${key}.${sub}`);
        }
      }
    }

    assert.equal(typeof getFlavorCopy({ persona: "sage", step: "sage-draft", index: 0 }), "string");
    assert.equal(typeof getFlavorCopy({ overlay: "campfire", index: 1 }), "string");
    assert.equal(typeof getFlavorCopy({ persona: "guild", step: "pr_push", index: 2 }), "string");
  });

  it("computes Encounter HP monotonically across all 9 FSM stages and BOSS vs MONSTER labels", () => {
    assert.equal(STAGE_ORDER.length, 9);
    assert.equal(STAGE_BADGES.length, 6);

    const sequence = [
      computeEncounterHp({ stage: "INIT", isBoss: false, issueNumber: 19 }),
      computeEncounterHp({ stage: "ANALYZING", step: "sage-draft", isBoss: false, issueNumber: 19 }),
      computeEncounterHp({
        stage: "ANALYZING",
        step: "goldfish-zoom-out",
        lensIndex: 1,
        lensTotal: 3,
        isBoss: false,
        issueNumber: 19,
      }),
      computeEncounterHp({
        stage: "ANALYZING",
        step: "goldfish-readiness",
        lensIndex: 3,
        lensTotal: 3,
        isBoss: false,
        issueNumber: 19,
      }),
      computeEncounterHp({ stage: "ANALYZING", step: "sage-synthesize", isBoss: false, issueNumber: 19 }),
      computeEncounterHp({ stage: "DESIGNING", isBoss: false, issueNumber: 19 }),
      computeEncounterHp({ stage: "AWAITING_SPEC_APPROVAL", isBoss: false, issueNumber: 19 }),
      computeEncounterHp({ stage: "IMPLEMENTING", attempt: 1, isBoss: false, issueNumber: 19 }),
      computeEncounterHp({ stage: "IMPLEMENTING", attempt: 3, isBoss: false, issueNumber: 19 }),
      computeEncounterHp({ stage: "GAUNTLET", isBoss: false, issueNumber: 19 }),
      computeEncounterHp({ stage: "PALADIN", isBoss: false, issueNumber: 19 }),
      computeEncounterHp({ stage: "PR_PUBLISHING", isBoss: false, issueNumber: 19 }),
      computeEncounterHp({ stage: "AWAITING_PR_APPROVAL", isBoss: false, issueNumber: 19 }),
      computeEncounterHp({ stage: "COMPLETED", isBoss: false, issueNumber: 19 }),
    ];

    assert.equal(sequence[0].hp, 100);
    assert.equal(sequence[1].hp, 98);
    assert.equal(sequence[2].hp, 95);
    assert.equal(sequence[3].hp, 90);
    assert.equal(sequence[4].hp, 90);
    assert.equal(sequence[5].hp, 85);
    assert.equal(sequence[6].hp, 80);
    assert.equal(sequence[7].hp, 75);
    assert.equal(sequence[8].hp, 55);
    assert.equal(sequence[9].hp, 35);
    assert.equal(sequence[10].hp, 20);
    assert.equal(sequence[11].hp, 10);
    assert.equal(sequence[12].hp, 5);
    assert.equal(sequence[13].hp, 0);

    for (let i = 1; i < sequence.length; i += 1) {
      assert.ok(sequence[i].hp <= sequence[i - 1].hp, `HP should not increase at step ${i}`);
    }

    const monsterUnicode = computeEncounterHp({
      stage: "GAUNTLET",
      isBoss: false,
      issueNumber: 19,
      unicode: true,
    });
    assert.equal(monsterUnicode.label, "MONSTER #19");
    assert.match(monsterUnicode.bar, /^\[[█░]{12}\] 35%$/);

    const bossAscii = computeEncounterHp({
      stage: "IMPLEMENTING",
      attempt: 4,
      isBoss: true,
      issueNumber: 99,
      unicode: false,
    });
    assert.equal(bossAscii.label, "BOSS #99");
    assert.equal(bossAscii.hp, 50);
    assert.equal(bossAscii.bar, "[######......] 50%");
    assert.equal(bossAscii.formatted, "BOSS #99 [######......] 50%");
  });
});

describe("Shared progress notifier (src/core/progress.mjs)", () => {
  it("normalizes known and unknown personas cleanly", () => {
    for (const persona of EXPECTED_PERSONAS) {
      assert.equal(KNOWN_PERSONAS.has(persona), true);
      assert.equal(normalizePersona(persona), persona);
      assert.equal(normalizePersona(persona.toUpperCase()), persona);
    }
    assert.equal(normalizePersona("agent"), "guild");
    assert.equal(normalizePersona("unknown-role"), "guild");
    assert.equal(normalizePersona(""), "guild");
    assert.equal(normalizePersona(null), "guild");
    assert.equal(normalizePersona(undefined), "guild");
  });

  it("deep-redacts secrets across nested questMeta and isolates callback throws", () => {
    const secret = "super-secret-token-value-12345";
    const received = [];

    const rawEvent = {
      type: "quest_init",
      persona: "agent",
      label: `Bearer ${secret}`,
      detail: "ghp_1234567890abcdefghij1234567890",
      questMeta: {
        questId: "repo-issue-19",
        issueNumber: 19,
        issueTitle: `Fix auth leak ${secret} in title`,
        lenses: ["zoom-out", `custom-${secret}`],
      },
    };

    safeNotify((ev) => received.push(ev), rawEvent, [secret]);

    assert.equal(received.length, 1);
    const ev = received[0];
    assert.equal(ev.persona, "guild");
    assert.equal(ev.label.includes(secret), false);
    assert.equal(ev.detail.includes("ghp_1234567890"), false);
    assert.equal(ev.questMeta.issueTitle.includes(secret), false);
    assert.equal(ev.questMeta.issueTitle.includes("[REDACTED]"), true);
    assert.equal(ev.questMeta.lenses[1].includes(secret), false);
    // Original object must not be mutated
    assert.equal(rawEvent.questMeta.issueTitle.includes(secret), true);

    // Throw isolation: must never propagate presenter errors
    assert.doesNotThrow(() => {
      safeNotify(
        () => {
          throw new Error("boom in presenter");
        },
        { type: "step_started", persona: "sage", label: "Drafting" },
        [secret]
      );
    });

    // Handles null/non-function callbacks safely
    assert.doesNotThrow(() => {
      safeNotify(null, { type: "step_started", persona: "sage" });
      safeNotify(undefined, null);
    });

    // Circular objects do not blow the stack
    const cyclic = { label: `leak ${secret}` };
    cyclic.self = cyclic;
    const redactedCyclic = redactEventDeep(cyclic, [secret]);
    assert.equal(redactedCyclic.label.includes("[REDACTED]"), true);
    assert.equal(redactedCyclic.self, "[Circular]");
  });
});
