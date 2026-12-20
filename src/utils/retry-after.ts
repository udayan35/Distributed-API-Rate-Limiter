/** Retry-After / reset values are whole, positive seconds (RFC 9110 delay-seconds). */
export function toRetryAfterSeconds(seconds: number): number {
  if (!Number.isFinite(seconds)) return 1;
  return Math.max(1, Math.ceil(seconds));
}

export function toResetSeconds(seconds: number): number {
  if (!Number.isFinite(seconds)) return 0;
  return Math.max(0, Math.ceil(seconds));
}
