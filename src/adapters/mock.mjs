import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { normalizeUsage } from "../core/usage.mjs";

let scenarioQueue = [];
let loadedScenarioFile = false;

/**
 * Replaces the in-memory mock scenario queue for deterministic adapter tests.
 */
export function setMockScenario(steps) {
  if (!Array.isArray(steps)) {
    throw new TypeError("setMockScenario(steps) expects an array of scenario steps.");
  }
  scenarioQueue = steps.map((step) => (typeof step === "function" ? step : { ...step }));
  loadedScenarioFile = true;
}

/**
 * Clears the in-memory mock scenario queue and resets scenario-file loading state.
 */
export function resetMockScenario() {
  scenarioQueue = [];
  loadedScenarioFile = false;
}

function loadScenarioFromFileIfNeeded() {
  if (scenarioQueue.length > 0 || loadedScenarioFile) {
    return;
  }
  const scenarioFile = process.env.GUILD_MOCK_SCENARIO_FILE;
  if (!scenarioFile || typeof scenarioFile !== "string") {
    return;
  }
  loadedScenarioFile = true;
  const raw = fs.readFileSync(scenarioFile, "utf8");
  const parsed = JSON.parse(raw);
  const steps = Array.isArray(parsed) ? parsed : parsed?.steps;
  if (!Array.isArray(steps)) {
    throw new Error(`Invalid GUILD_MOCK_SCENARIO_FILE "${scenarioFile}": expected JSON array or { steps: [] }.`);
  }
  scenarioQueue = steps.map((step) => ({ ...step }));
}

function resolveInsideCwd(cwd, relPath) {
  if (!cwd || typeof cwd !== "string") {
    throw new Error("Mock adapter requires request.cwd to apply file mutations.");
  }
  if (typeof relPath !== "string" || relPath.length === 0) {
    throw new Error("Mock file mutation path must be a non-empty string.");
  }
  return path.resolve(cwd, relPath);
}

function applyFileMutations(cwd, mutateFiles) {
  if (!mutateFiles) {
    return;
  }

  const entries = Array.isArray(mutateFiles)
    ? mutateFiles.map((item) => [item.path, item.delete ? null : item.content ?? ""])
    : Object.entries(mutateFiles);

  for (const [relPath, content] of entries) {
    const targetPath = resolveInsideCwd(cwd, relPath);
    if (content === null || content === undefined) {
      fs.rmSync(targetPath, { force: true });
      continue;
    }
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, String(content), "utf8");
  }
}

function applyEnvFileCreation(cwd, createEnvFile) {
  if (!createEnvFile) {
    return;
  }
  if (createEnvFile === true) {
    const targetPath = resolveInsideCwd(cwd, ".env");
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, "MOCK_SECRET=super-secret-value\n", "utf8");
    return;
  }
  if (typeof createEnvFile === "string") {
    const targetPath = resolveInsideCwd(cwd, createEnvFile);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, "MOCK_SECRET=super-secret-value\n", "utf8");
    return;
  }
  if (typeof createEnvFile === "object") {
    const relPath = createEnvFile.path || ".env";
    const content = createEnvFile.content ?? "MOCK_SECRET=super-secret-value\n";
    const targetPath = resolveInsideCwd(cwd, relPath);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, String(content), "utf8");
  }
}

function applyUnauthorizedGitCommit(cwd, createGitCommit) {
  if (!createGitCommit) {
    return;
  }
  if (!cwd || typeof cwd !== "string") {
    throw new Error("Mock adapter requires request.cwd for createGitCommit.");
  }
  const message =
    typeof createGitCommit === "string" && createGitCommit.trim().length > 0
      ? createGitCommit.trim()
      : "chore(mock): unauthorized agent commit";

  const addRes = spawnSync("git", ["add", "-A"], {
    cwd,
    shell: false,
    windowsHide: true,
    encoding: "utf8",
  });
  if (addRes.status !== 0) {
    throw new Error(`Mock createGitCommit git add failed: ${addRes.stderr || addRes.stdout}`);
  }

  const commitRes = spawnSync(
    "git",
    [
      "-c",
      "user.name=Mock Agent",
      "-c",
      "user.email=mock@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--no-verify",
      "--allow-empty",
      "-m",
      message,
    ],
    {
      cwd,
      shell: false,
      windowsHide: true,
      encoding: "utf8",
    }
  );
  if (commitRes.status !== 0) {
    throw new Error(`Mock createGitCommit git commit failed: ${commitRes.stderr || commitRes.stdout}`);
  }
}

function stripJsonFence(text) {
  const trimmed = String(text).trim();
  const match = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(trimmed);
  return match ? match[1].trim() : trimmed;
}

/**
 * Creates a deterministic mock adapter driven by `setMockScenario` or `GUILD_MOCK_SCENARIO_FILE`.
 */
export function createMockAdapter(localConfig = {}) {
  return {
    name: "mock",
    supportsContainerSandbox: false,

    requiredEnvVars() {
      return { passthrough: ["GUILD_MOCK_SCENARIO_FILE"], secret: [] };
    },

    async probe() {
      const override = localConfig?.adapters?.mock?.probeResult;
      if (override && typeof override === "object") {
        return { ...override };
      }
      return {
        ok: true,
        version: "mock-1.0.0",
        binaryPath: "mock",
        details: "Mock adapter ready.",
      };
    },

    async run(request = {}) {
      if (request.signal?.aborted) {
        return {
          status: "aborted",
          exitCode: null,
          durationMs: 0,
          resultText: "",
          error: "Invocation aborted by control plane",
        };
      }

      loadScenarioFromFileIfNeeded();

      const nextRaw = scenarioQueue.length > 0 ? scenarioQueue.shift() : null;
      const step = typeof nextRaw === "function" ? await nextRaw(request) : nextRaw;

      if (request.signal?.aborted) {
        return {
          status: "aborted",
          exitCode: null,
          durationMs: step?.durationMs ?? 0,
          resultText: "",
          error: "Invocation aborted by control plane",
        };
      }

      if (!step) {
        const defaultStructured = request.outputSchemaPath
          ? { verdict: "APPROVE", summary: "Mock review approved.", findings: [] }
          : undefined;
        const defaultText = defaultStructured
          ? JSON.stringify(defaultStructured)
          : "# Mock Spec\n\nDefault mock adapter response with sufficient length for validation.";
        return {
          status: "ok",
          exitCode: 0,
          durationMs: 1,
          resultText: defaultText,
          ...(defaultStructured !== undefined ? { structuredOutput: defaultStructured } : {}),
          usage: normalizeUsage({ inputTokens: 100, outputTokens: 50 }, { defaultEstimated: true }),
        };
      }

      if (step.status === "aborted") {
        const abortedUsage =
          Object.hasOwn(step, "usage") && step.usage !== null && step.usage !== undefined
            ? normalizeUsage(step.usage, { defaultEstimated: true }) ?? undefined
            : undefined;
        return {
          status: "aborted",
          exitCode: null,
          durationMs: step.durationMs ?? 0,
          resultText: "",
          error: step.error ?? "Invocation aborted by control plane",
          ...(abortedUsage !== undefined ? { usage: abortedUsage } : {}),
        };
      }

      applyFileMutations(request.cwd, step.mutateFiles);
      applyEnvFileCreation(request.cwd, step.createEnvFile);
      applyUnauthorizedGitCommit(request.cwd, step.createGitCommit);

      const status = step.status ?? "ok";
      const exitCode = step.exitCode ?? (status === "ok" ? 0 : 1);
      const durationMs = step.durationMs ?? 5;

      let resultText = step.resultText;
      if (resultText === undefined) {
        if (step.structuredOutput !== undefined) {
          resultText = JSON.stringify(step.structuredOutput);
        } else {
          resultText = status === "ok" ? "" : "";
        }
      }

      let structuredOutput;
      if (Object.prototype.hasOwnProperty.call(step, "structuredOutput")) {
        structuredOutput = step.structuredOutput;
      } else if (request.outputSchemaPath && typeof resultText === "string" && resultText.trim().length > 0) {
        try {
          structuredOutput = JSON.parse(stripJsonFence(resultText));
        } catch {
          structuredOutput = undefined;
        }
      }

      let usage;
      if (Object.hasOwn(step, "usage")) {
        if (step.usage !== null && step.usage !== undefined) {
          usage = normalizeUsage(step.usage, { defaultEstimated: true }) ?? undefined;
        }
      } else if (status === "ok") {
        usage = normalizeUsage({ inputTokens: 100, outputTokens: 50 }, { defaultEstimated: true });
      }

      return {
        status,
        exitCode,
        durationMs,
        resultText,
        ...(step.error !== undefined ? { error: step.error } : {}),
        ...(structuredOutput !== undefined ? { structuredOutput } : {}),
        ...(usage !== undefined ? { usage } : {}),
      };
    },
  };
}
