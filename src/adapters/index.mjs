import { createAgyAdapter } from "./agy.mjs";
import { createMockAdapter } from "./mock.mjs";

const ADAPTER_FACTORIES = {
  agy: createAgyAdapter,
  mock: createMockAdapter,
};

/**
 * Returns an initialized AgentAdapter bound to `localConfig`.
 */
export function getAdapter(name, localConfig = {}) {
  if (typeof name !== "string" || name.trim().length === 0) {
    throw new Error(`Adapter name must be a non-empty string. Supported adapters: ${Object.keys(ADAPTER_FACTORIES).join(", ")}.`);
  }
  const normalized = name.trim();
  const factory = ADAPTER_FACTORIES[normalized];
  if (!factory) {
    throw new Error(`Unknown adapter "${normalized}". Supported adapters: ${Object.keys(ADAPTER_FACTORIES).join(", ")}.`);
  }
  return factory(localConfig);
}
