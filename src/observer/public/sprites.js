/**
 * Procedural 16-bit pixel-art `<canvas>` renderer for The Guild Hall Visual Observer.
 * Renders 16x16 party sprites, 24x24 Monster/Boss sprites, dungeon arena tiles,
 * and lightweight 2D particle effects at integer pixel coordinates.
 */

const CANVAS_W = 640;
const CANVAS_H = 220;

const PALETTE = {
  ".": null,
  k: "#090c12", // dark outline
  w: "#f1f5f9", // bright white / highlight
  s: "#94a3b8", // steel / slate
  d: "#475569", // dark slate
  f: "#f5cba7", // skin / warm parchment
  b: "#1e3a8a", // sage robe blue
  c: "#38bdf8", // sage cyan rune
  g: "#facc15", // gold / goldfish
  o: "#fb923c", // orange / forge flame
  v: "#c084fc", // violet / illusionist / boss aura
  p: "#6b21a8", // deep purple
  m: "#f472b6", // magenta cursor/prism
  e: "#22c55e", // emerald / gauntlet pass
  t: "#34d399", // bard teal-green
  r: "#ef4444", // crimson / boss eyes / danger
  n: "#78350f", // wood / leather brown
  a: "#1e1b4b", // obsidian dragon scales
  l: "#e2e8f0", // paladin silver
  y: "#fbbf24", // warm amber/gold
};

// 16x16 pixel art matrices for all 7 party roles
const PARTY_SPRITES = {
  sage: [
    "......kkk.......",
    ".....kbbbk......",
    "....kbbcbk......",
    "....kbbbbk..kk..",
    "...kbbbbbbk.kck.",
    "..kkkkkkkkkkkck.",
    "....kffkffk..nk.",
    "....kfffffk..nk.",
    "....kbbbbbkk.nk.",
    "...kbbbbbcbk.nk.",
    "...kbbbbbbbk.nk.",
    "...kbbbbbbbk.nk.",
    "....kbbbbbk..nk.",
    "....kbb.bbk..nk.",
    "....kkn.nkk..kk.",
    "................",
  ],
  goldfish: [
    ".....kkkkkk.....",
    "...kkcccccckk...",
    "..kccwwccccck...",
    ".kccw.kgggk.ck..",
    ".kc..kgygygk.ck.",
    "kc..koggggok..ck",
    "kc.koogkgogok.ck",
    "kc.kgoogggogk.ck",
    "kc..koogggok..ck",
    ".kc..kkggkk..ck.",
    ".kcc...kk...cck.",
    "..kccc....ccck..",
    "...kkcccccckk...",
    ".....kkkkkk.....",
    "......kssk......",
    ".....kssssk.....",
  ],
  illusionist: [
    ".....kkkkkk.....",
    "....kppppppk....",
    "...kppvvvvppk...",
    "...kpvffffvpk.k.",
    "...kpvfkkfvpkkmk",
    "...kppffffppkkmk",
    "....kkppppkk..k.",
    "...kppvvvvppk...",
    "..kppvvmmvvppk..",
    "..kpvvvmmvvvpk..",
    "..kppvvvvvvppk..",
    "...kppvvvvppk...",
    "...kppp..pppk...",
    "....kpp..ppk....",
    "....kkk..kkk....",
    "................",
  ],
  artificer: [
    "....kkkkkkkk....",
    "...kssssssssk...",
    "...kscckkccsk...",
    "...kffffffffk...",
    "....kffkkffk.kkk",
    "...knnffffnnkooo",
    "..knnnnnnnnnkoko",
    "..knnnssssnnk.nk",
    "..knnnssssnnk.nk",
    "...knnssssnnk.nk",
    "...knnnnnnnnk.nk",
    "....knnnnnnk..kk",
    "....kdd..ddk....",
    "....kdd..ddk....",
    "....kkk..kkk....",
    "................",
  ],
  gauntlet: [
    "......kkkk...k..",
    ".....kssssk.kek.",
    "....ksswwssk.kek",
    "....kskeeksk.kek",
    "....kssssssk.k..",
    "..k..kksskk.k...",
    ".kek.ksssskk....",
    "..kekkssessk....",
    "...kkssssssk....",
    "....kssddssk....",
    "....kssddssk....",
    "....kss..ssk....",
    "....kdd..ddk....",
    "....kdd..ddk....",
    "....kkk..kkk....",
    "................",
  ],
  paladin: [
    ".....kkyykk.....",
    "....kllllllk....",
    "....kllwwllk....",
    "....klkllklk....",
    "....kllllllk....",
    "..kkkkllllkk....",
    ".kyyyyklllllk...",
    ".kyllykllwllk...",
    ".kyyyyklllllk...",
    ".kyllyklllllk...",
    "..kyyk.klllk....",
    "...kk..kl.lk....",
    ".......kl.lk....",
    ".......ks.sk....",
    "......kkk.kkk...",
    "................",
  ],
  bard: [
    "......kkkktk....",
    ".....ktttttk....",
    "....ktttttttk...",
    "....kffffffk....",
    "....kfkffkfk....",
    "....kffffffk..kk",
    "....kkttttkk.knn",
    "...kttttttttk.nn",
    "...ktttyytttk.nk",
    "...kttttttttknnk",
    "....kttttttknnok",
    "....ktt..ttknnnk",
    "....knn..nnk.kk.",
    "....knn..nnk....",
    "....kkk..kkk....",
    "................",
  ],
};

// 24x24 pixel art matrices for Monster and Boss encounters
const ENCOUNTER_SPRITES = {
  monster: [
    "....kk............kk....",
    "...kwwk..........kwwk...",
    "...kwwkk..kkkk..kkwwk...",
    "....kwwkkddddddkkwwk....",
    ".....kkddddddddddkk.....",
    "....kddddddddddddddk....",
    "...kdddrrddddddrrdddk...",
    "...kdddrrddddddrrdddk...",
    "...kddddddddddddddddk...",
    "...kddddkwwwwwwkddddk...",
    "....kdddkwkwwkwkdddk....",
    "..kkkddddkkkkkkddddkkk..",
    ".kssskddddddddddddksssk.",
    ".ksssskddddddddddkssssk.",
    ".ksssskddssssssddkssssk.",
    "..kkkkkddssssssddkkkkk..",
    "....kdddddddddddddsk....",
    "....kdddddddddddddsk....",
    ".....kddddddddddddk.....",
    ".....kddddk..kddddk.....",
    ".....kddddk..kddddk.....",
    "....kdddddk..kdddddk....",
    "....kkkkkkk..kkkkkkk....",
    "........................",
  ],
  boss: [
    "......kk..kkkk..kk......",
    ".....kyykkyyyykkyyk.....",
    ".....kyyyyyyyyyyyyk.....",
    "....kkyyyvyyyyvyyyk.....",
    "...kaakkkkkkkkkkkaak....",
    "..kaaaakaaaaaaaakaaak...",
    ".kaaaaakaaavaaaakaaaak..",
    ".kaaakaaarwaawraakaaak..",
    ".kaakaaaarraarraaaakak..",
    "..kkkaaaaaaaaaaaaaakkk..",
    "....kaaaakwwwwkaaaak....",
    "..kkkaaaakwkkwkaaaakkk..",
    ".kvvvkaaaakkkkaaaakvvvk.",
    "kvvvvkaaaaaaaaaaaakvvvvk",
    "kvvvvkaaavvvvvvaaakvvvvk",
    ".kvvvkaaavvyyvvaaakvvvk.",
    "..kkkkaaaavvvvaaaakkkk..",
    "....kaaaaaaaaaaaaaak....",
    "....kaaaakaaaaakaaak....",
    "....kaaaak....kaaaak....",
    "...kaaaaak....kaaaaak...",
    "...kaaaaak....kaaaaak...",
    "...kkkkkkk....kkkkkkk...",
    "........................",
  ],
};

// Party formation coordinates (logical 640x220 arena)
const PARTY_POSITIONS = {
  sage: { x: 34, y: 72 },
  goldfish: { x: 96, y: 54 },
  illusionist: { x: 158, y: 72 },
  artificer: { x: 56, y: 134 },
  gauntlet: { x: 122, y: 134 },
  paladin: { x: 188, y: 134 },
  bard: { x: 254, y: 134 },
};

const ENCOUNTER_POS = { x: 486, y: 84 };

function drawMatrix(ctx, matrix, x, y, scale, { alpha = 1, tint = null, flipX = false } = {}) {
  ctx.save();
  ctx.globalAlpha = alpha;
  const rows = matrix.length;
  const cols = matrix[0].length;
  for (let r = 0; r < rows; r += 1) {
    const row = matrix[r];
    for (let c = 0; c < cols; c += 1) {
      const ch = row[c];
      const baseColor = PALETTE[ch];
      if (!baseColor) {
        continue;
      }
      ctx.fillStyle = tint && ch !== "k" ? tint : baseColor;
      const drawCol = flipX ? cols - 1 - c : c;
      ctx.fillRect(Math.round(x + drawCol * scale), Math.round(y + r * scale), scale, scale);
    }
  }
  ctx.restore();
}

function drawArenaBackdrop(ctx, { isBoss = false, isReplay = false, isRemoved = false, frame = 0 } = {}) {
  // Sky / stone wall
  ctx.fillStyle = isRemoved ? "#161920" : "#121829";
  ctx.fillRect(0, 0, CANVAS_W, 130);

  // Stone wall bricks
  ctx.fillStyle = "#182036";
  for (let y = 16; y < 126; y += 22) {
    const offset = ((y / 22) % 2) * 20;
    for (let x = offset; x < CANVAS_W; x += 44) {
      ctx.fillRect(x, y, 40, 18);
    }
  }

  // Wall torches
  const torchXs = [84, 316, 548];
  for (const tx of torchXs) {
    ctx.fillStyle = "#475569";
    ctx.fillRect(tx, 34, 6, 16);
    const flicker = frame % 2 === 0 ? 0 : 1;
    ctx.fillStyle = "#fb923c";
    ctx.fillRect(tx - 1, 24 - flicker, 8, 10 + flicker);
    ctx.fillStyle = "#facc15";
    ctx.fillRect(tx + 1, 27 - flicker, 4, 5);
  }

  // Floor horizon border
  ctx.fillStyle = isReplay ? "#f59e0b" : isBoss ? "#6b21a8" : "#2b354b";
  ctx.fillRect(0, 128, CANVAS_W, 4);

  // Dungeon stone floor tiles
  ctx.fillStyle = "#1c2436";
  ctx.fillRect(0, 132, CANVAS_W, CANVAS_H - 132);

  ctx.fillStyle = "#222c42";
  for (let y = 138; y < CANVAS_H; y += 20) {
    const offset = ((y - 138) / 20) % 2 === 0 ? 0 : 24;
    for (let x = offset; x < CANVAS_W; x += 48) {
      ctx.fillRect(x, y, 44, 16);
    }
  }
}

function drawStatusHalo(ctx, x, y, w, h, status, frame) {
  if (status === "active" || status === "retrying") {
    const color = status === "retrying" ? "#f59e0b" : "#38bdf8";
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    const pad = frame % 2 === 0 ? 2 : 4;
    ctx.strokeRect(Math.round(x - pad), Math.round(y - pad), Math.round(w + pad * 2), Math.round(h + pad * 2));
  } else if (status === "blocked") {
    ctx.fillStyle = frame % 2 === 0 ? "#ef4444" : "#fbbf24";
    ctx.fillRect(Math.round(x + w / 2 - 3), Math.round(y - 16), 6, 10);
    ctx.fillRect(Math.round(x + w / 2 - 3), Math.round(y - 4), 6, 3);
  } else if (status === "paused") {
    // Mini campfire + Zzz indicator
    ctx.fillStyle = "#78350f";
    ctx.fillRect(Math.round(x + w + 4), Math.round(y + h - 8), 14, 5);
    ctx.fillStyle = frame % 2 === 0 ? "#fb923c" : "#facc15";
    ctx.fillRect(Math.round(x + w + 7), Math.round(y + h - 16), 8, 8);
    ctx.fillStyle = "#cbd5e1";
    ctx.font = "bold 10px monospace";
    ctx.fillText("Zzz", Math.round(x + w + 2), Math.round(y + 6 - (frame % 3) * 2));
  }
}

function drawRoleLabel(ctx, text, centerX, y, color = "#cbd5e1") {
  ctx.font = "bold 10px monospace";
  ctx.textAlign = "center";
  ctx.fillStyle = "#090c12";
  ctx.fillText(text, Math.round(centerX + 1), Math.round(y + 1));
  ctx.fillStyle = color;
  ctx.fillText(text, Math.round(centerX), Math.round(y));
  ctx.textAlign = "left";
}

function createParticleBatch(viewModel, existing) {
  const particles = existing.filter((p) => p.life > 0);
  if (particles.length >= 36) {
    return particles;
  }

  const state = viewModel?.state ?? "INIT";
  const stage = viewModel?.effectiveStage ?? state;

  if (state === "COMPLETED") {
    const colors = ["#fbbf24", "#22c55e", "#38bdf8", "#c084fc", "#f472b6"];
    for (let i = 0; i < 3; i += 1) {
      particles.push({
        x: 60 + Math.random() * 520,
        y: 12 + Math.random() * 40,
        vx: (Math.random() - 0.5) * 1.2,
        vy: 1.2 + Math.random() * 1.4,
        size: 4,
        color: colors[Math.floor(Math.random() * colors.length)],
        life: 32,
      });
    }
    return particles;
  }

  if (state === "PAUSED_QUOTA") {
    particles.push({
      x: 300 + Math.random() * 40,
      y: 168,
      vx: (Math.random() - 0.5) * 0.4,
      vy: -0.9 - Math.random() * 0.6,
      size: 3,
      color: Math.random() > 0.5 ? "#fb923c" : "#facc15",
      life: 24,
    });
    return particles;
  }

  if (stage === "ANALYZING" || stage === "DESIGNING") {
    const color =
      stage === "DESIGNING"
        ? "#c084fc"
        : viewModel?.party?.goldfish?.status === "active"
          ? "#facc15"
          : "#38bdf8";
    particles.push({
      x: 80 + Math.random() * 140,
      y: 70 + Math.random() * 40,
      vx: 1.6 + Math.random() * 1.4,
      vy: (Math.random() - 0.5) * 0.8,
      size: 4,
      color,
      life: 24,
    });
  } else if (stage === "IMPLEMENTING") {
    particles.push({
      x: 92 + Math.random() * 20,
      y: 152,
      vx: 1.4 + Math.random() * 2.2,
      vy: -1.6 - Math.random() * 1.2,
      size: 3,
      color: Math.random() > 0.4 ? "#fb923c" : "#facc15",
      life: 18,
    });
  } else if (stage === "GAUNTLET") {
    const isFail = viewModel?.encounter?.posture === "counter";
    particles.push({
      x: isFail ? 460 : 320,
      y: 100 + Math.random() * 44,
      vx: isFail ? -4.2 : 4.5,
      vy: (Math.random() - 0.5) * 1.5,
      size: 5,
      color: isFail ? "#ef4444" : "#22c55e",
      life: 16,
    });
  } else if (stage === "PALADIN") {
    particles.push({
      x: 215 + Math.random() * 20,
      y: 145 + Math.random() * 20,
      vx: 2.2,
      vy: -0.4,
      size: 4,
      color: "#e2e8f0",
      life: 20,
    });
  }

  if (viewModel?.hasBardDraft && Math.random() < 0.25) {
    particles.push({
      x: PARTY_POSITIONS.bard.x + 28,
      y: PARTY_POSITIONS.bard.y,
      vx: 0.4,
      vy: -0.8,
      size: 4,
      color: "#34d399",
      life: 22,
    });
  }

  return particles;
}

/**
 * Renders the warm 16-bit Empty Tavern hearth canvas when no quests exist yet.
 */
export function renderEmptyTavernFrame(canvas, { reducedMotion = false, frame = 0 } = {}) {
  if (!canvas) {
    return;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return;
  }
  ctx.imageSmoothingEnabled = false;

  drawArenaBackdrop(ctx, { frame: reducedMotion ? 0 : frame });

  // Central stone hearth
  ctx.fillStyle = "#334155";
  ctx.fillRect(268, 76, 104, 64);
  ctx.fillStyle = "#0b0e14";
  ctx.fillRect(284, 92, 72, 48);

  // Hearth logs & crackling pixel fire
  ctx.fillStyle = "#78350f";
  ctx.fillRect(294, 128, 52, 8);
  const f = reducedMotion ? 0 : frame % 3;
  ctx.fillStyle = "#ef4444";
  ctx.fillRect(302, 108 - f * 2, 36, 22 + f * 2);
  ctx.fillStyle = "#fb923c";
  ctx.fillRect(308, 112 - f, 24, 18 + f);
  ctx.fillStyle = "#facc15";
  ctx.fillRect(314, 118, 12, 10);

  // Wooden quest board on the right
  ctx.fillStyle = "#78350f";
  ctx.fillRect(434, 62, 116, 68);
  ctx.fillStyle = "#451a03";
  ctx.fillRect(440, 68, 104, 56);
  ctx.fillStyle = "#f1f5f9";
  ctx.fillRect(454, 78, 22, 18);
  ctx.fillRect(492, 82, 26, 20);

  // Sage & Bard waiting quietly by the fire
  drawMatrix(ctx, PARTY_SPRITES.sage, 120, 118, 3);
  drawMatrix(ctx, PARTY_SPRITES.bard, 186, 122, 3);
  drawRoleLabel(ctx, "GUILD HALL HEARTH — AWAITING QUEST", CANVAS_W / 2, 198, "#fbbf24");
}

/**
 * Creates a throttled (12 FPS sprite / 30 FPS particle) battle arena renderer that
 * automatically pauses when `document.hidden === true` and honors `reducedMotion`.
 */
export function createBattleArenaRenderer(canvas) {
  let currentViewModel = null;
  let currentOptions = { isReplay: false, reducedMotion: false, isRemoved: false };
  let particles = [];
  let rafId = null;
  let lastParticleTs = 0;
  let lastSpriteTs = 0;
  let spriteFrame = 0;

  function drawScene() {
    if (!canvas) {
      return;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return;
    }
    ctx.imageSmoothingEnabled = false;

    const vm = currentViewModel;
    const { isReplay, reducedMotion, isRemoved } = currentOptions;
    const effectiveFrame = reducedMotion ? 0 : spriteFrame;
    const isBoss = vm?.encounter?.kind === "boss";

    drawArenaBackdrop(ctx, { isBoss, isReplay, isRemoved, frame: effectiveFrame });

    if (!vm) {
      return;
    }

    // Draw all 7 party members
    const party = vm.party ?? {};
    for (const [role, pos] of Object.entries(PARTY_POSITIONS)) {
      const member = party[role] ?? { status: "waiting", name: role };
      const matrix = PARTY_SPRITES[role];
      if (!matrix) {
        continue;
      }

      const isActive = member.status === "active" || member.status === "retrying";
      const isBenched = member.status === "benched";
      const bobY =
        reducedMotion || isBenched
          ? 0
          : isActive
            ? effectiveFrame % 2 === 0
              ? -3
              : 1
            : effectiveFrame % 4 === 0
              ? -1
              : 0;
      const forwardX = isActive && !reducedMotion ? 8 : 0;

      const drawX = pos.x + forwardX;
      const drawY = pos.y + bobY;

      // Ground shadow
      ctx.fillStyle = "rgba(7, 9, 14, 0.55)";
      ctx.fillRect(drawX + 6, pos.y + 44, 36, 6);

      drawMatrix(ctx, matrix, drawX, drawY, 3, {
        alpha: isBenched ? 0.35 : member.status === "blocked" ? 0.75 : 1,
        tint: member.status === "retrying" && effectiveFrame % 2 === 1 ? "#fbbf24" : null,
      });

      drawStatusHalo(ctx, drawX, drawY, 48, 48, member.status, effectiveFrame);

      const labelColor =
        isActive
          ? "#38bdf8"
          : member.status === "done"
            ? "#22c55e"
            : member.status === "blocked"
              ? "#f87171"
              : member.status === "paused"
                ? "#fbbf24"
                : "#94a3b8";
      drawRoleLabel(ctx, member.name.toUpperCase(), drawX + 24, pos.y + 60, labelColor);
    }

    // Draw Monster or Boss encounter on the right
    const enc = vm.encounter ?? { kind: "monster", posture: "idle", hpPercent: 100 };
    const encMatrix = enc.kind === "boss" ? ENCOUNTER_SPRITES.boss : ENCOUNTER_SPRITES.monster;
    const isDefeated = enc.posture === "defeated";
    const isEscaped = enc.posture === "escaped";
    const isHit = enc.posture === "hit";
    const isCounter = enc.posture === "counter";

    let encX = ENCOUNTER_POS.x;
    let encY = ENCOUNTER_POS.y;
    if (!reducedMotion && !isDefeated && !isEscaped) {
      if (isHit) {
        encX += effectiveFrame % 2 === 0 ? 4 : -2;
      } else if (isCounter) {
        encX -= effectiveFrame % 2 === 0 ? 6 : 0;
      } else {
        encY += effectiveFrame % 2 === 0 ? -2 : 1;
      }
    }
    if (isDefeated) {
      encY += 20;
    }

    // Boss purple aura
    if (enc.kind === "boss" && !isDefeated && !isEscaped) {
      ctx.save();
      ctx.strokeStyle = effectiveFrame % 2 === 0 ? "#c084fc" : "#fbbf24";
      ctx.lineWidth = 2;
      ctx.strokeRect(encX - 6, encY - 6, 84, 84);
      ctx.restore();
    }

    // Encounter ground shadow
    ctx.fillStyle = "rgba(7, 9, 14, 0.6)";
    ctx.fillRect(encX + 8, ENCOUNTER_POS.y + 68, 56, 8);

    drawMatrix(ctx, encMatrix, encX, encY, 3, {
      alpha: isDefeated ? 0.35 : isEscaped ? 0.25 : 1,
      tint: isHit && effectiveFrame % 2 === 1 ? "#f87171" : null,
    });

    const encLabel = enc.kind === "boss" ? "BOSS" : "MONSTER";
    const postureTag = `${encLabel} · ${String(enc.posture ?? "idle").toUpperCase()}`;
    drawRoleLabel(
      ctx,
      postureTag,
      encX + 36,
      ENCOUNTER_POS.y + 88,
      enc.kind === "boss" ? "#fbbf24" : "#cbd5e1"
    );

    // Draw particles (suppressed under reducedMotion)
    if (!reducedMotion) {
      for (const p of particles) {
        ctx.fillStyle = p.color;
        ctx.fillRect(Math.round(p.x), Math.round(p.y), p.size, p.size);
      }
    }

    // Quota pause campfire banner on arena center
    if (vm.state === "PAUSED_QUOTA") {
      drawRoleLabel(ctx, "CAMPFIRE PAUSE — QUOTA", 334, 46, "#fbbf24");
    } else if (vm.state === "BLOCKED_DM") {
      drawRoleLabel(ctx, "! DUNGEON MASTER NEEDED !", 334, 46, "#f87171");
    } else if (vm.state === "COMPLETED") {
      drawRoleLabel(ctx, "★ VICTORY! ENCOUNTER DEFEATED ★", 334, 46, "#22c55e");
    } else if (isRemoved) {
      drawRoleLabel(ctx, "QUEST REMOVED FROM DISK", 334, 46, "#94a3b8");
    }
  }

  function stepAnimation(ts) {
    rafId = null;
    if (typeof document !== "undefined" && document.hidden) {
      return;
    }
    if (currentOptions.reducedMotion) {
      drawScene();
      return;
    }

    // 30 FPS particle drift (~33ms)
    if (ts - lastParticleTs >= 33) {
      lastParticleTs = ts;
      for (const p of particles) {
        p.x += p.vx;
        p.y += p.vy;
        p.life -= 1;
      }
      particles = createParticleBatch(currentViewModel, particles);
    }

    // 12 FPS sprite animation step (~83ms)
    if (ts - lastSpriteTs >= 83) {
      lastSpriteTs = ts;
      spriteFrame = (spriteFrame + 1) % 24;
    }

    drawScene();
    rafId = requestAnimationFrame(stepAnimation);
  }

  function startLoop() {
    if (currentOptions.reducedMotion) {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      particles = [];
      drawScene();
      return;
    }
    if (rafId === null && (typeof document === "undefined" || !document.hidden)) {
      rafId = requestAnimationFrame(stepAnimation);
    }
  }

  function onVisibilityChange() {
    if (typeof document === "undefined") {
      return;
    }
    if (document.hidden) {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    } else if (currentViewModel) {
      startLoop();
    }
  }

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  return {
    render(viewModel, options = {}) {
      currentViewModel = viewModel;
      currentOptions = {
        isReplay: Boolean(options.isReplay),
        reducedMotion: Boolean(options.reducedMotion),
        isRemoved: Boolean(options.isRemoved),
      };
      drawScene();
      startLoop();
    },
    destroy() {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    },
  };
}
