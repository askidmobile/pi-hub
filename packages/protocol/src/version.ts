/**
 * Protocol version for shim <-> hub handshake.
 * Bump MAJOR on breaking wire changes; the hub rejects a shim with another MAJOR
 * and replies with an explicit "update plugin" / "update hub" error.
 */
// 0.2: hook_query (additive, plan PD-108).
// 1.0: session token and resume, relay/origin/local_head in hello, hook_state notification,
// hook via the local shim (stage 4 plan PD-405).
// 1.1: clients antigravity and zcode, `status.repo` (spec 2026-12-02, additive).
export const PROTOCOL_VERSION = "1.1.0";

export function isCompatible(a: string, b: string): boolean {
  return a.split(".")[0] === b.split(".")[0];
}
