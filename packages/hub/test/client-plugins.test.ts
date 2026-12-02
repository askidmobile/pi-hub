import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BUILD_FILE,
  buildHash,
  clientPluginChecks,
  type Exec,
  installPlugin,
  parseZcodeList,
  render,
  testedVersionCheck,
  ZCODE,
} from "../src/cli/client-plugins.js";
import { tempDir } from "./helpers.js";

/** Plan 2026-12-02 phase 3: the ZCode plugin built per machine, installed and checked. */

/** `zcode plugins list --json` as ZCode 3.18 prints it (other plugins trimmed). */
const listWith = (rootPath: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify([
    {
      id: "visualize@zcode-plugins-official",
      enabled: false,
      name: "visualize",
      rootPath: "/x/cache/zcode-plugins-official/visualize/0.1.2",
      diagnostics: [],
      version: "0.1.2",
    },
    {
      id: "pi-hub@pi-hub-local",
      enabled: true,
      name: "pi-hub",
      rootPath,
      diagnostics: [],
      version: "0.1.0",
      ...extra,
    },
  ]);

describe("ZCode plugin", () => {
  let dir: ReturnType<typeof tempDir>;
  let home: string;
  let zcodeHome: string;
  let node: string;
  let shim: string;
  beforeEach(() => {
    dir = tempDir("pihub-zc-");
    home = join(dir.path, "pi hub"); // a space and a quote must survive JSON
    zcodeHome = join(dir.path, "zcode");
    node = join(dir.path, 'bin "x"', "node");
    shim = join(dir.path, "shim", "index.js");
    for (const f of [node, shim]) {
      mkdirSync(join(f, ".."), { recursive: true });
      writeFileSync(f, "");
    }
  });
  afterEach(() => dir.cleanup());
  const env = (exec?: Exec) => ({
    hubHome: home,
    zcodeHome,
    node,
    shim,
    ...(exec ? { exec } : {}),
  });

  it("render puts absolute paths into the MCP server and the hook and writes the build info", () => {
    const r = render(ZCODE, env());
    expect(r.dir).toBe(join(home, "plugins", "zcode"));
    const mcp = JSON.parse(readFileSync(join(r.dir, ".mcp.json"), "utf8"));
    expect(mcp.mcpServers["pi-hub"]).toMatchObject({
      command: node,
      args: [shim, "--client", "zcode"],
      timeoutMs: 900000,
    });
    const hook = JSON.parse(readFileSync(join(r.dir, "hooks", "hooks.json"), "utf8"));
    expect(hook.hooks.Stop[0].hooks[0]).toMatchObject({
      type: "process",
      command: node,
      args: [shim, "hook", "stop", "--client", "zcode"],
    });
    expect(readFileSync(join(r.dir, "skills", "architect", "SKILL.md"), "utf8")).toContain(
      "Do not write code yourself",
    );
    const build = JSON.parse(readFileSync(join(r.dir, BUILD_FILE), "utf8"));
    expect(build).toEqual({ version: "0.1.0", hash: buildHash(ZCODE, env()), node, shim });
    const market = JSON.parse(readFileSync(join(home, "plugins", "marketplace.json"), "utf8"));
    expect(market).toMatchObject({ name: "pi-hub-local", plugins: [{ source: "./zcode" }] });
    // another node gives another build
    expect(buildHash(ZCODE, { ...env(), node: "/other/node" })).not.toBe(build.hash);
  });

  it("installs from the local marketplace, turns the plugin on for the app; a second run keeps it", async () => {
    mkdirSync(zcodeHome, { recursive: true });
    const keys = { mcp: { servers: { x: { env: { API_KEY: "secret" } } } } };
    writeFileSync(
      join(zcodeHome, "config.json"),
      JSON.stringify({ ...keys, plugins: { enabledPlugins: { "a@b": true } } }),
    );
    writeFileSync(join(zcodeHome, "setting.json"), JSON.stringify({ plugins: {} }));
    const calls: string[] = [];
    const cache = join(dir.path, "cache", "pi-hub");
    let installed = false;
    const exec: Exec = async (_bin, args) => {
      calls.push(args.join(" "));
      if (args[1] === "list") {
        return { code: 0, out: installed ? listWith(cache) : "[]" };
      }
      if (args[1] === "install") {
        // ZCode copies the plugin into its cache
        rmSync(cache, { recursive: true, force: true });
        cpSync(join(home, "plugins", "zcode"), cache, { recursive: true });
        installed = true;
      }
      if (args[1] === "marketplace" && args[2] === "update") return { code: 1, out: "no change" };
      return { code: 0, out: "ok" };
    };
    const first = await installPlugin(ZCODE, env(exec));
    expect(first.action).toBe("created");
    expect(calls).toEqual([
      "plugins list --json",
      `plugins validate --source ${join(home, "plugins")}`,
      `plugins marketplace add ${join(home, "plugins")} --yes`,
      "plugins marketplace update pi-hub-local",
      "plugins install pi-hub@pi-hub-local --scope user --yes",
    ]);
    expect(first.enabled).toEqual([
      join(zcodeHome, "config.json"),
      join(zcodeHome, "setting.json"),
    ]);
    const cfg = JSON.parse(readFileSync(join(zcodeHome, "config.json"), "utf8"));
    expect(cfg.plugins.enabledPlugins).toEqual({ "a@b": true, "pi-hub@pi-hub-local": true });
    expect(cfg.mcp).toEqual(keys.mcp); // nothing else changes
    expect(existsSync(join(zcodeHome, "config.json.bak"))).toBe(true);

    calls.splice(0);
    const second = await installPlugin(ZCODE, env(exec));
    expect(second).toMatchObject({ action: "kept", enabled: [] });
    expect(calls).toEqual(["plugins list --json"]);

    // a moved node: a new build of the same version is reinstalled
    const moved = join(dir.path, "node2");
    writeFileSync(moved, "");
    calls.splice(0);
    const third = await installPlugin(ZCODE, { ...env(exec), node: moved });
    expect(third.action).toBe("updated");
    expect(calls).toContain("plugins uninstall pi-hub@pi-hub-local --force");
  });

  it("a failing step stops with the client's last line", async () => {
    const exec: Exec = async (_bin, args) =>
      args[1] === "validate"
        ? { code: 1, out: "checking\nplugin.json: missing name" }
        : { code: 0, out: "[]" };
    await expect(installPlugin(ZCODE, env(exec))).rejects.toThrow(/plugin.json: missing name/);
  });

  it("parses list --json; unreadable output is an error, not a crash", () => {
    const root = join(dir.path, "copy");
    mkdirSync(root);
    writeFileSync(
      join(root, BUILD_FILE),
      JSON.stringify({ version: "0.1.0", hash: "h", node, shim }),
    );
    expect(parseZcodeList(ZCODE, `warning: x\n${listWith(root)}`)).toMatchObject({
      present: true,
      version: "0.1.0",
      enabled: true,
      build: { hash: "h" },
    });
    expect(parseZcodeList(ZCODE, "[]")).toEqual({ present: false });
    expect(parseZcodeList(ZCODE, "Error: runtime not ready").error).toMatch(/не разобран/);
  });

  it("doctor: missing client, unreadable list, moved node, stale build, app not enabled, newer version", async () => {
    expect(await clientPluginChecks(ZCODE, env(), null)).toEqual([
      { name: "ZCode", level: "ok", detail: "не установлен" },
    ]);
    const detected = { bin: "/bin/zcode", app: "/Applications/ZCode.app" };
    const tested = join(dir.path, "tested.json");
    writeFileSync(
      tested,
      JSON.stringify([{ client: "zcode", version: "zcode-app-cli 3.18.2-47" }]),
    );
    const exec =
      (list: string, version = "zcode-app-cli 3.18.9-1"): Exec =>
      async (_bin, args) =>
        args[0] === "version" ? { code: 0, out: version } : { code: 0, out: list };
    const check = (list: string, version?: string, extra = {}) =>
      clientPluginChecks(
        ZCODE,
        { ...env(exec(list, version)), testedFile: tested, ...extra },
        detected,
      );

    expect((await check("garbage"))[0]).toMatchObject({ level: "warn" });
    expect(await check("[]")).toEqual([
      { name: "ZCode", level: "warn", detail: "плагин pi-hub не установлен: pi-hub init" },
    ]);

    const built = render(ZCODE, env());
    const fresh = await check(listWith(built.dir));
    expect(fresh[0]).toMatchObject({ level: "ok", detail: "плагин 0.1.0" });
    expect(fresh).toContainEqual(expect.objectContaining({ name: "ZCode.app", level: "warn" }));

    mkdirSync(zcodeHome, { recursive: true });
    writeFileSync(
      join(zcodeHome, "config.json"),
      JSON.stringify({ plugins: { enabledPlugins: { "pi-hub@pi-hub-local": true } } }),
    );
    expect(await check(listWith(built.dir))).toEqual([
      { name: "ZCode", level: "ok", detail: "плагин 0.1.0" },
    ]);
    expect(await check(listWith(built.dir), "zcode-app-cli 3.19.0-1")).toContainEqual(
      expect.objectContaining({ level: "warn", detail: expect.stringContaining("не проверена") }),
    );
    expect((await check(listWith(built.dir), undefined, { node: "/other/node" }))[0]).toMatchObject(
      { level: "warn", detail: expect.stringContaining("устарел") },
    );
    writeFileSync(
      join(built.dir, BUILD_FILE),
      JSON.stringify({ version: "0.1.0", hash: "x", node: "/gone/node", shim }),
    );
    expect((await check(listWith(built.dir)))[0]).toMatchObject({
      level: "fail",
      detail: expect.stringContaining("/gone/node"),
    });
  });

  it("tested versions compare by major.minor", () => {
    const tested = join(dir.path, "t.json");
    writeFileSync(
      tested,
      JSON.stringify([{ client: "zcode", version: "zcode-app-cli 3.18.2-47" }]),
    );
    expect(testedVersionCheck(ZCODE, "zcode-app-cli 3.18.7", tested)).toBe(null);
    expect(testedVersionCheck(ZCODE, "zcode-app-cli 3.17.0", tested)).toBe(null);
    expect(testedVersionCheck(ZCODE, "zcode-app-cli 4.0.0", tested)?.level).toBe("warn");
    expect(testedVersionCheck(ZCODE, "x", join(dir.path, "missing.json"))).toBe(null);
  });
});
