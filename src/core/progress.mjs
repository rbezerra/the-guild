import { redact } from "./redactor.mjs";

export const KNOWN_PERSONAS = Object.freeze(
  new Set([
    "guild",
    "sage",
    "goldfish",
    "illusionist",
    "artificer",
    "gauntlet",
    "paladin",
    "bard",
  ])
);

/**
 * Normalizes an adapter/role name into one of the canonical CLI persona IDs,
 * falling back to "guild" for unknown roles (such as "agent").
 */
export function normalizePersona(role) {
  if (typeof role === "string") {
    const normalized = role.trim().toLowerCase();
    if (KNOWN_PERSONAS.has(normalized)) {
      return normalized;
    }
  }
  return "guild";
}

function redactRecursive(value, secretValues, seen) {
  if (typeof value === "string") {
    return redact(value, secretValues);
  }
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactRecursive(item, secretValues, seen));
  }

  const out = {};
  for (const [key, val] of Object.entries(value)) {
    out[key] = redactRecursive(val, secretValues, seen);
  }
  return out;
}

/**
 * Recursively clones plain objects and arrays while passing every string value
 * through the control-plane secret redactor.
 */
export function redactEventDeep(value, secretValues = []) {
  return redactRecursive(value, secretValues, new WeakSet());
}

/**
 * Safely delivers a redacted, persona-normalized progress event to an optional
 * presentation callback without ever allowing UI errors to disrupt control-plane execution.
 */
export function safeNotify(onProgress, event, secretValues = []) {
  if (typeof onProgress !== "function" || !event || typeof event !== "object") {
    return;
  }

  try {
    const sanitized = redactEventDeep(event, secretValues);
    sanitized.persona = normalizePersona(sanitized.persona);
    onProgress(sanitized);
  } catch {
    // Presentation errors must never disrupt deterministic control-plane execution.
  }
}
