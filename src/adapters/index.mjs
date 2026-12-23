// @ts-check
import { SUPPORTED_ADAPTERS } from "../core/validators.mjs";
import { createAgyAdapter } from "./agy.mjs";
import { createClaudeAdapter } from "./claude.mjs";
import { createCodexAdapter } from "./codex.mjs";
import { createGeminiAdapter } from "./gemini.mjs";
import { createMockAdapter } from "./mock.mjs";

export { SUPPORTED_ADAPTERS };

/** @type {Record<string, (localConfig?: Record<string, any>) => import("../core/types.mjs").AgentAdapter>} */
const ADAPTER_FACTORIES = {
  agy: /** @type {any} */ (createAgyAdapter),
  claude: createClaudeAdapter,
  codex: createCodexAdapter,
  gemini: createGeminiAdapter,
  mock: /** @type {any} */ (createMockAdapter),
};

/**
 * Returns an initialized AgentAdapter bound to `localConfig`.
 * @param {string} name
 * @param {Record<string, any>} [localConfig]
 * @returns {import("../core/types.mjs").AgentAdapter}
 */
export function getAdapter(name, localConfig = {}) {
  if (typeof name !== "string" || name.trim().length === 0) {
    throw new Error(
      `Adapter name must be a non-empty string. Supported adapters: ${SUPPORTED_ADAPTERS.join(", ")}.`
    );
  }
  const normalized = name.trim();
  const factory = Object.hasOwn(ADAPTER_FACTORIES, normalized)
    ? ADAPTER_FACTORIES[normalized]
    : undefined;
  if (!factory) {
    throw new Error(
      `Unknown adapter "${normalized}". Supported adapters: ${SUPPORTED_ADAPTERS.join(", ")}.`
    );
  }
  return factory(localConfig);
}
