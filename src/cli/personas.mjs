/**
 * Self-contained pure data & helpers for CLI party persona animations,
 * Encounter HP computation, ANSI color tokens, and RPG flavor copy.
 *
 * Strictly zero I/O, zero timers, and zero imports from src/observer/public/.
 * Every sprite frame is strictly 4 rows x 16 single-width columns.
 */

export const SPRITE_ROWS = 4;
export const SPRITE_COLS = 16;

export const STAGE_ORDER = Object.freeze([
  "ANALYZING",
  "DESIGNING",
  "AWAITING_SPEC_APPROVAL",
  "IMPLEMENTING",
  "GAUNTLET",
  "PALADIN",
  "PR_PUBLISHING",
  "AWAITING_PR_APPROVAL",
  "COMPLETED",
]);

export const STAGE_BADGES = Object.freeze([
  Object.freeze({ stage: "ANALYZING", code: "ANL", optionalFlag: null }),
  Object.freeze({ stage: "DESIGNING", code: "DES", optionalFlag: "illusionistEnabled" }),
  Object.freeze({ stage: "IMPLEMENTING", code: "IMP", optionalFlag: null }),
  Object.freeze({ stage: "GAUNTLET", code: "GNT", optionalFlag: null }),
  Object.freeze({ stage: "PALADIN", code: "PAL", optionalFlag: "paladinEnabled" }),
  Object.freeze({ stage: "PR_PUBLISHING", code: "PUB", optionalFlag: null }),
]);

function freezeFrames(frameSet) {
  return Object.freeze({
    unicode: Object.freeze(frameSet.unicode.map((frame) => Object.freeze([...frame]))),
    ascii: Object.freeze(frameSet.ascii.map((frame) => Object.freeze([...frame]))),
  });
}

export const PERSONAS = Object.freeze({
  sage: Object.freeze({
    id: "sage",
    name: "Sage",
    title: "Analyst",
    ansiColor: "\x1b[96m",
    badge: "[SAGE]",
    frames: freezeFrames({
      unicode: [
        [
          "     /\\      ✦  ",
          "    /__\\    ┌┤  ",
          "    (oo)    ││  ",
          "   /│  │\\   ││  ",
        ],
        [
          "     /\\     ·◆· ",
          "    /__\\    ┌┤  ",
          "    (oo)    ││  ",
          "   /│  │\\   ││  ",
        ],
        [
          "     /\\      ◇  ",
          "    /__\\   ·┌┤· ",
          "    (oo)    ││  ",
          "   /│  │\\   ││  ",
        ],
        [
          "     /\\    ✦ ◇  ",
          "    /__\\    ┌┤  ",
          "    (oo)    ││  ",
          "   /│  │\\   ││  ",
        ],
      ],
      ascii: [
        [
          "     /\\      *  ",
          "    /__\\    +|  ",
          "    (oo)    ||  ",
          "   /|  |\\   ||  ",
        ],
        [
          "     /\\     .+. ",
          "    /__\\    +|  ",
          "    (oo)    ||  ",
          "   /|  |\\   ||  ",
        ],
        [
          "     /\\      +  ",
          "    /__\\   .+|. ",
          "    (oo)    ||  ",
          "   /|  |\\   ||  ",
        ],
        [
          "     /\\    * +  ",
          "    /__\\    +|  ",
          "    (oo)    ||  ",
          "   /|  |\\   ||  ",
        ],
      ],
    }),
  }),

  goldfish: Object.freeze({
    id: "goldfish",
    name: "Goldfish",
    title: "Spec Auditor",
    ansiColor: "\x1b[93m",
    badge: "[FISH]",
    frames: freezeFrames({
      unicode: [
        [
          "   ┌────────┐   ",
          "  │    °     │  ",
          "  │   ><>    │  ",
          "   └────────┘   ",
        ],
        [
          "   ┌────────┐   ",
          "  │      °   │  ",
          "  │     ><>  │  ",
          "   └────────┘   ",
        ],
        [
          "   ┌────────┐   ",
          "  │     · °  │  ",
          "  │    <><   │  ",
          "   └────────┘   ",
        ],
        [
          "   ┌────────┐   ",
          "  │  °  ·    │  ",
          "  │  <><     │  ",
          "   └────────┘   ",
        ],
      ],
      ascii: [
        [
          "   +--------+   ",
          "  |    o     |  ",
          "  |   ><>    |  ",
          "   +--------+   ",
        ],
        [
          "   +--------+   ",
          "  |      o   |  ",
          "  |     ><>  |  ",
          "   +--------+   ",
        ],
        [
          "   +--------+   ",
          "  |     . o  |  ",
          "  |    <><   |  ",
          "   +--------+   ",
        ],
        [
          "   +--------+   ",
          "  |  o  .    |  ",
          "  |  <><     |  ",
          "   +--------+   ",
        ],
      ],
    }),
  }),

  illusionist: Object.freeze({
    id: "illusionist",
    name: "Illusionist",
    title: "UI/UX Designer",
    ansiColor: "\x1b[95m",
    badge: "[ILLU]",
    frames: freezeFrames({
      unicode: [
        [
          "    ┌──┐   ◇    ",
          "   /·  ·\\ ◆ ✦   ",
          "   │ () │  ◇    ",
          "   └─┬┬─┘       ",
        ],
        [
          "    ┌──┐   ◆    ",
          "   /·  ·\\ ◇ ◇   ",
          "   │ () │  ✦    ",
          "   └─┬┬─┘       ",
        ],
        [
          "    ┌──┐   ✦    ",
          "   /·  ·\\ ✦ ◆   ",
          "   │ () │  ◆    ",
          "   └─┬┬─┘       ",
        ],
        [
          "    ┌──┐  ·◇·   ",
          "   /·  ·\\ ◇ ✦   ",
          "   │ () │  ◇    ",
          "   └─┬┬─┘       ",
        ],
      ],
      ascii: [
        [
          "    +--+   <>   ",
          "   /.  .\\ * +   ",
          "   | () |  <>   ",
          "   +-++-+       ",
        ],
        [
          "    +--+   *    ",
          "   /.  .\\ <> .  ",
          "   | () |  +    ",
          "   +-++-+       ",
        ],
        [
          "    +--+   +    ",
          "   /.  .\\ + *   ",
          "   | () |  *    ",
          "   +-++-+       ",
        ],
        [
          "    +--+  .+.   ",
          "   /.  .\\ * <>  ",
          "   | () |  .    ",
          "   +-++-+       ",
        ],
      ],
    }),
  }),

  artificer: Object.freeze({
    id: "artificer",
    name: "Artificer",
    title: "Developer",
    ansiColor: "\x1b[33m",
    badge: "[ARTI]",
    frames: freezeFrames({
      unicode: [
        [
          "  ┌─┐   ┌┐      ",
          "  │o│  ─┘│      ",
          "  └┬┘   ┌────┐  ",
          "  / \\   └─██─┘  ",
        ],
        [
          "  ┌─┐     ✦     ",
          "  │o├───┐  ·    ",
          "  └┬┘   ┌────┐  ",
          "  / \\   └─██─┘  ",
        ],
        [
          "  ┌─┐    · ✦ ·  ",
          "  │o├───┐ ✦     ",
          "  └┬┘   ┌────┐  ",
          "  / \\   └─██─┘  ",
        ],
        [
          "  ┌─┐   ┌┐ ·    ",
          "  │o│  ─┘│      ",
          "  └┬┘   ┌────┐  ",
          "  / \\   └─██─┘  ",
        ],
      ],
      ascii: [
        [
          "  +-+   ++      ",
          "  |o|  -+|      ",
          "  +-+   +----+  ",
          "  / \\   +-##-+  ",
        ],
        [
          "  +-+     *     ",
          "  |o+---+  .    ",
          "  +-+   +----+  ",
          "  / \\   +-##-+  ",
        ],
        [
          "  +-+    . * .  ",
          "  |o+---+ *     ",
          "  +-+   +----+  ",
          "  / \\   +-##-+  ",
        ],
        [
          "  +-+   ++ .    ",
          "  |o|  -+|      ",
          "  +-+   +----+  ",
          "  / \\   +-##-+  ",
        ],
      ],
    }),
  }),

  gauntlet: Object.freeze({
    id: "gauntlet",
    name: "Gauntlet",
    title: "QA Gate",
    ansiColor: "\x1b[92m",
    badge: "[GAUN]",
    frames: freezeFrames({
      unicode: [
        [
          "   \\  ┌──┐  /   ",
          "    \\ │██│ /    ",
          "     X│──│X     ",
          "    / └──┘ \\    ",
        ],
        [
          "  ✦\\  ┌──┐  /   ",
          "    \\ │██│ /    ",
          "     X│──│X     ",
          "    / └──┘ \\✦   ",
        ],
        [
          "   \\  ┌──┐  /✦  ",
          "    \\ │██│ /    ",
          "     X│──│X     ",
          "   ✦/ └──┘ \\    ",
        ],
        [
          "   \\  ┌──┐  /   ",
          "   ·\\ │██│ /·   ",
          "     X│✦✦│X     ",
          "    / └──┘ \\    ",
        ],
      ],
      ascii: [
        [
          "   \\  +--+  /   ",
          "    \\ |##| /    ",
          "     X|--|X     ",
          "    / +--+ \\    ",
        ],
        [
          "  *\\  +--+  /   ",
          "    \\ |##| /    ",
          "     X|--|X     ",
          "    / +--+ \\*   ",
        ],
        [
          "   \\  +--+  /*  ",
          "    \\ |##| /    ",
          "     X|--|X     ",
          "   */ +--+ \\    ",
        ],
        [
          "   \\  +--+  /   ",
          "   .\\ |##| /.   ",
          "     X|**|X     ",
          "    / +--+ \\    ",
        ],
      ],
    }),
  }),

  paladin: Object.freeze({
    id: "paladin",
    name: "Paladin",
    title: "Code Reviewer",
    ansiColor: "\x1b[97m",
    badge: "[PALA]",
    frames: freezeFrames({
      unicode: [
        [
          "   ┌─┐  ┌───┐   ",
          "   │┼│  │ ✦ │   ",
          "   └┬┘  │ │ │   ",
          "   / \\   \\_/    ",
        ],
        [
          "   ┌─┐  ┌───┐✦  ",
          "   │┼│  │ ◆ │   ",
          "   └┬┘  │ │ │   ",
          "   / \\   \\_/    ",
        ],
        [
          "   ┌─┐  ┌───┐   ",
          "   │┼│  │ ◇ │·  ",
          "   └┬┘  │ ✦ │   ",
          "   / \\   \\_/    ",
        ],
        [
          "   ┌─┐ ✦┌───┐   ",
          "   │┼│  │ ┼ │   ",
          "   └┬┘  │ │ │   ",
          "   / \\   \\_/    ",
        ],
      ],
      ascii: [
        [
          "   +-+  +---+   ",
          "   |+|  | * |   ",
          "   +-+  | | |   ",
          "   / \\   \\_/    ",
        ],
        [
          "   +-+  +---+*  ",
          "   |+|  | + |   ",
          "   +-+  | | |   ",
          "   / \\   \\_/    ",
        ],
        [
          "   +-+  +---+   ",
          "   |+|  | . |.  ",
          "   +-+  | * |   ",
          "   / \\   \\_/    ",
        ],
        [
          "   +-+ *+---+   ",
          "   |+|  | + |   ",
          "   +-+  | | |   ",
          "   / \\   \\_/    ",
        ],
      ],
    }),
  }),

  bard: Object.freeze({
    id: "bard",
    name: "Bard",
    title: "Chronicler",
    ansiColor: "\x1b[36m",
    badge: "[BARD]",
    frames: freezeFrames({
      unicode: [
        [
          "    ┌──┐   ♪    ",
          "   /·  ·\\    ♪  ",
          "   │ () │ ♪     ",
          "   └─┬┬─┘       ",
        ],
        [
          "    ┌──┐    ♪   ",
          "   /·  ·\\  ♪    ",
          "   │ () │   ♪   ",
          "   └─┬┬─┘       ",
        ],
        [
          "    ┌──┐  ♪  ♪  ",
          "   /·  ·\\   ·   ",
          "   │ () │  ♪    ",
          "   └─┬┬─┘       ",
        ],
        [
          "    ┌──┐   ♪ ·  ",
          "   /·  ·\\  · ♪  ",
          "   │ () │ ♪     ",
          "   └─┬┬─┘       ",
        ],
      ],
      ascii: [
        [
          "    +--+   ~    ",
          "   /.  .\\    ~  ",
          "   | () | ~     ",
          "   +-++-+       ",
        ],
        [
          "    +--+    ~   ",
          "   /.  .\\  ~    ",
          "   | () |   ~   ",
          "   +-++-+       ",
        ],
        [
          "    +--+  ~  ~  ",
          "   /.  .\\   .   ",
          "   | () |  ~    ",
          "   +-++-+       ",
        ],
        [
          "    +--+   ~ .  ",
          "   /.  .\\  . ~  ",
          "   | () | ~     ",
          "   +-++-+       ",
        ],
      ],
    }),
  }),

  guild: Object.freeze({
    id: "guild",
    name: "Guild",
    title: "Host Orchestrator",
    ansiColor: "\x1b[1;33m",
    badge: "[GULD]",
    frames: freezeFrames({
      unicode: [
        [
          "       /\\       ",
          "      (✦ )      ",
          "     ┌────┐     ",
          "    ┌┴────┴┐    ",
        ],
        [
          "      /\\·       ",
          "      ( ✦)      ",
          "     ┌────┐     ",
          "    ┌┴────┴┐    ",
        ],
        [
          "       ·/\\      ",
          "      (◆ )      ",
          "     ┌────┐     ",
          "    ┌┴────┴┐    ",
        ],
        [
          "      ·/\\·      ",
          "      (✦✦)      ",
          "     ┌────┐     ",
          "    ┌┴────┴┐    ",
        ],
      ],
      ascii: [
        [
          "       /\\       ",
          "      (* )      ",
          "     +----+     ",
          "    ++----++    ",
        ],
        [
          "      /\\.       ",
          "      ( *)      ",
          "     +----+     ",
          "    ++----++    ",
        ],
        [
          "       ./\\      ",
          "      (+ )      ",
          "     +----+     ",
          "    ++----++    ",
        ],
        [
          "      ./\\.      ",
          "      (**)      ",
          "     +----+     ",
          "    ++----++    ",
        ],
      ],
    }),
  }),
});

export const OVERLAYS = Object.freeze({
  campfire: Object.freeze({
    id: "campfire",
    name: "Campfire",
    ansiColor: "\x1b[33m",
    badge: "[WAIT]",
    frames: freezeFrames({
      unicode: [
        [
          "     Zzz        ",
          "      /\\   z    ",
          "     (✦ )       ",
          "    ═/══\\═      ",
        ],
        [
          "      Zzz       ",
          "     ·/\\  z     ",
          "     ( ✦)       ",
          "    ═/══\\═      ",
        ],
        [
          "       Zzz      ",
          "      /\\·  z    ",
          "     (◆ )       ",
          "    ═/══\\═      ",
        ],
        [
          "     z  Zzz     ",
          "      /\\        ",
          "     (✦✦)       ",
          "    ═/══\\═      ",
        ],
      ],
      ascii: [
        [
          "     Zzz        ",
          "      /\\   z    ",
          "     (* )       ",
          "    =/==\\=      ",
        ],
        [
          "      Zzz       ",
          "     ./\\  z     ",
          "     ( *)       ",
          "    =/==\\=      ",
        ],
        [
          "       Zzz      ",
          "      /\\.  z    ",
          "     (+ )       ",
          "    =/==\\=      ",
        ],
        [
          "     z  Zzz     ",
          "      /\\        ",
          "     (**)       ",
          "    =/==\\=      ",
        ],
      ],
    }),
  }),

  alert: Object.freeze({
    id: "alert",
    name: "Alert",
    ansiColor: "\x1b[1;91m",
    badge: "[ALRT]",
    frames: freezeFrames({
      unicode: [
        [
          "       /\\       ",
          "      /! \\      ",
          "     / !! \\     ",
          "    └──────┘    ",
        ],
        [
          "      ·/\\·      ",
          "      /! \\      ",
          "     / !! \\     ",
          "    └──────┘    ",
        ],
        [
          "     ✦ /\\ ✦     ",
          "      /!!\\      ",
          "     / !  \\     ",
          "    └──────┘    ",
        ],
        [
          "       /\\       ",
          "     ·/!!\\·     ",
          "     / !! \\     ",
          "    └──────┘    ",
        ],
      ],
      ascii: [
        [
          "       /\\       ",
          "      /! \\      ",
          "     / !! \\     ",
          "    +------+    ",
        ],
        [
          "      ./\\.      ",
          "      /! \\      ",
          "     / !! \\     ",
          "    +------+    ",
        ],
        [
          "     * /\\ *     ",
          "      /!!\\      ",
          "     / !  \\     ",
          "    +------+    ",
        ],
        [
          "       /\\       ",
          "     ./!!\\.     ",
          "     / !! \\     ",
          "    +------+    ",
        ],
      ],
    }),
  }),

  victory: Object.freeze({
    id: "victory",
    name: "Victory",
    ansiColor: "\x1b[1;92m",
    badge: "[WIN!]",
    frames: freezeFrames({
      unicode: [
        [
          "    ✦      ✦    ",
          "      \\◆✦/      ",
          "     ·/✦◆\\·     ",
          "    ✦      ✦    ",
        ],
        [
          "   ·  ✦  ✦  ·   ",
          "    ✦  ◆✦  ✦    ",
          "      /✦◆\\      ",
          "   ·        ·   ",
        ],
        [
          "  ✦   ·  ·   ✦  ",
          "     ◆ ✦✦ ◆     ",
          "     ✦ ◇◇ ✦     ",
          "  ✦   ·  ·   ✦  ",
        ],
        [
          "     ◆    ◆     ",
          "   · ✦ ✦✦ ✦ ·   ",
          "     ✦ ◆◆ ✦     ",
          "     ·    ·     ",
        ],
      ],
      ascii: [
        [
          "    *      *    ",
          "      \\+*/      ",
          "     ./*+\\.     ",
          "    *      *    ",
        ],
        [
          "   .  *  *  .   ",
          "    *  +*  *    ",
          "      /*+\\      ",
          "   .        .   ",
        ],
        [
          "  *   .  .   *  ",
          "     + ** +     ",
          "     * ++ *     ",
          "  *   .  .   *  ",
        ],
        [
          "     +    +     ",
          "   . * ** * .   ",
          "     * ++ *     ",
          "     .    .     ",
        ],
      ],
    }),
  }),
});

/**
 * Curated RPG flavor phrases (every phrase <= 40 visible columns so it fits
 * cleanly inside the 40-column right pane at columns === 64).
 */
export const FLAVOR_COPY = Object.freeze({
  sage: Object.freeze({
    default: Object.freeze([
      "Tracing requirements into a battle plan.",
      "Mapping files, boundaries, and tests.",
      "Inscribing arcane runes onto spec.md.",
    ]),
    draft: Object.freeze([
      "Drafting initial spec from issue lore.",
      "Auditing repo context for edge cases.",
      "Plotting clean implementation steps.",
    ]),
    synthesize: Object.freeze([
      "Weaving Goldfish findings into spec.md.",
      "Refining plan and resolving tensions.",
      "Sealing the Checkpoint 1 battle plan.",
    ]),
    revise: Object.freeze([
      "Folding DM edits back into the scroll.",
      "Reconciling diff notes with the spec.",
      "Polishing revised spec requirements.",
    ]),
  }),

  goldfish: Object.freeze({
    default: Object.freeze([
      "Checking architecture & edge-case traps.",
      "Swimming fresh eyes across the draft.",
      "Hunting hidden assumptions in the spec.",
    ]),
  }),

  illusionist: Object.freeze({
    default: Object.freeze([
      "Weaving wireframes and visual tokens.",
      "Conjuring states, spacing, and flows.",
      "Polishing accessible UI specifications.",
    ]),
  }),

  artificer: Object.freeze({
    default: Object.freeze([
      "Hammering code and tests on the anvil.",
      "Forging clean modules from the spec.",
      "Tempering edge cases and unit tests.",
    ]),
    plan: Object.freeze([
      "Mapping contracts and parallel waves.",
      "Carving disjoint ownership boundaries.",
      "Drafting wave schedule for the forge.",
    ]),
    wave: Object.freeze([
      "Parallel smiths forging in worktrees.",
      "Hammering isolated tasks in parallel.",
      "Tempering wave output for clean merge.",
    ]),
  }),

  gauntlet: Object.freeze({
    default: Object.freeze([
      "Testing steel on deterministic gates.",
      "Running automated checks in isolation.",
      "Verifying every command without mercy.",
    ]),
  }),

  paladin: Object.freeze({
    default: Object.freeze([
      "Inspecting the diff with shield raised.",
      "Checking invariants and security rules.",
      "Weighing findings for final verdict.",
    ]),
  }),

  bard: Object.freeze({
    default: Object.freeze([
      "Weaving diff & chronicle into lore.",
      "Tuning verses from quest artifacts.",
      "Scribing the tale for the tavern.",
    ]),
  }),

  guild: Object.freeze({
    default: Object.freeze([
      "Verifying scrolls, tools, and hearth.",
      "Preparing deterministic host controls.",
      "Coordinating the quest chronicle.",
    ]),
    pr: Object.freeze([
      "Squashing commits and raising the PR.",
      "Pushing verified branch to origin.",
      "Opening Pull Request for Checkpoint 2.",
    ]),
  }),

  campfire: Object.freeze([
    "Resting by the tavern hearth for quota.",
    "Waiting patiently for rate-limit reset.",
    "Stoking embers until the retry window.",
  ]),

  alert: Object.freeze([
    "Halting quest for Dungeon Master review.",
    "Escalation recorded in state & logs.",
  ]),

  victory: Object.freeze([
    "Encounter vanquished! Loot secured.",
    "Quest chronicle sealed in triumph.",
  ]),
});

/**
 * Selects a curated flavor phrase for the active persona/overlay and step.
 */
export function getFlavorCopy({ persona = "guild", overlay = null, step = "", index = 0 } = {}) {
  if (overlay && Array.isArray(FLAVOR_COPY[overlay]) && FLAVOR_COPY[overlay].length > 0) {
    const list = FLAVOR_COPY[overlay];
    return list[Math.abs(index) % list.length];
  }

  const personaKey = Object.hasOwn(FLAVOR_COPY, persona) ? persona : "guild";
  const group = FLAVOR_COPY[personaKey];
  if (!group || typeof group !== "object") {
    return FLAVOR_COPY.guild.default[0];
  }

  const lowerStep = String(step || "").toLowerCase();
  let list = group.default;
  if (personaKey === "sage") {
    if (lowerStep.includes("draft")) list = group.draft;
    else if (lowerStep.includes("synth")) list = group.synthesize;
    else if (lowerStep.includes("revise")) list = group.revise;
  } else if (personaKey === "artificer") {
    if (lowerStep.includes("plan")) list = group.plan;
    else if (/-w\d+/.test(lowerStep)) list = group.wave;
  } else if (personaKey === "guild" && lowerStep.startsWith("pr_")) {
    list = group.pr;
  }

  return list[Math.abs(index) % list.length];
}

/**
 * Computes Encounter HP (100% -> 0%) and formats a 12-cell HP bar labeled
 * `BOSS #N` or `MONSTER #N`, aligned with the Guild Hall encounter scale.
 */
export function computeEncounterHp({
  stage = "INIT",
  step = "",
  isBoss = false,
  issueNumber = null,
  lensIndex = null,
  lensTotal = null,
  waveIndex = null,
  waveTotal = null,
  attempt = 1,
  unicode = true,
} = {}) {
  const normalizedStage = String(stage || "INIT").toUpperCase();
  const normalizedStep = String(step || "").toLowerCase();

  let hp = 100;
  switch (normalizedStage) {
    case "INIT":
      hp = 100;
      break;
    case "ANALYZING": {
      if (normalizedStep.includes("sage-draft")) {
        hp = 98;
      } else if (normalizedStep.includes("goldfish")) {
        if (
          Number.isFinite(lensIndex) &&
          Number.isFinite(lensTotal) &&
          lensTotal > 0
        ) {
          const clampedIdx = Math.max(1, Math.min(lensTotal, lensIndex));
          const ratio = lensTotal === 1 ? 0.5 : (clampedIdx - 1) / (lensTotal - 1);
          hp = Math.round(95 - ratio * 5);
        } else {
          hp = 93;
        }
      } else if (
        normalizedStep.includes("sage-synthesize") ||
        normalizedStep.includes("sage-revise")
      ) {
        hp = 90;
      } else {
        hp = 95;
      }
      break;
    }
    case "DESIGNING":
      hp = 85;
      break;
    case "AWAITING_SPEC_APPROVAL":
      hp = 80;
      break;
    case "IMPLEMENTING": {
      if (
        Number.isFinite(waveIndex) &&
        Number.isFinite(waveTotal) &&
        waveTotal > 0
      ) {
        const clampedWave = Math.max(1, Math.min(waveTotal, Math.floor(waveIndex)));
        const ratio = waveTotal === 1 ? 0.5 : (clampedWave - 1) / (waveTotal - 1);
        hp = Math.round(75 - ratio * 25);
      } else {
        const attemptNum = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 1;
        hp = Math.max(50, 75 - (attemptNum - 1) * 10);
      }
      break;
    }
    case "GAUNTLET":
      hp = 35;
      break;
    case "PALADIN":
      hp = 20;
      break;
    case "PR_PUBLISHING":
      hp = 10;
      break;
    case "AWAITING_PR_APPROVAL":
      hp = 5;
      break;
    case "COMPLETED":
      hp = 0;
      break;
    default:
      hp = 100;
      break;
  }

  const cells = 12;
  const filled = Math.max(0, Math.min(cells, Math.round((hp / 100) * cells)));
  const empty = cells - filled;
  const bar = unicode
    ? `[${"█".repeat(filled)}${"░".repeat(empty)}] ${hp}%`
    : `[${"#".repeat(filled)}${".".repeat(empty)}] ${hp}%`;

  const kind = isBoss ? "BOSS" : "MONSTER";
  const label =
    issueNumber !== null && issueNumber !== undefined && String(issueNumber).length > 0
      ? `${kind} #${issueNumber}`
      : kind;

  return {
    hp,
    kind,
    label,
    bar,
    formatted: `${label} ${bar}`,
  };
}
