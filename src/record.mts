/** Whether a value is a plain record: an object, not null, not an array. */
export function isPhiRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** The value as a plain record, or an empty one for anything else. */
export function toPhiRecord(value: unknown): Record<string, unknown> {
  return isPhiRecord(value) ? value : {};
}
