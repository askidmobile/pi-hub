import { describe, expect, it } from "vitest";
import { remoteError } from "../src/remote.js";

// Stage 4 phase 7: what a real `ssh localhost` printed for each failure.
describe("remoteError", () => {
  const cfg = { remote: "ssh://user@bb" };
  it("node missing behind the shim (nvm, `#!/usr/bin/env node`): full paths of node and shim", () => {
    for (const stderr of [
      "/Users/u/.local/bin/pi-hub-shim: line 3: exec: node: not found",
      "env: node: No such file or directory",
    ]) {
      const m = remoteError(cfg, "", stderr, 127);
      expect(m).toContain("не нашёл node");
      expect(m).toContain("/путь/к/node /путь/к/shim/dist/index.js");
    }
  });
  it("the shim itself missing: remote_command", () => {
    const m = remoteError(cfg, "", "zsh:1: no such file or directory: /nope/pi-hub-shim", 127);
    expect(m).toContain("pi-hub-shim не найден на user@bb");
  });
  it("host key or password: key-based login", () => {
    const m = remoteError(cfg, "", "Host key verification failed.", 255);
    expect(m).toContain("настройте вход по ключу");
  });
});
