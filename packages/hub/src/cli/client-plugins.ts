import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { repoPath, shimEntry } from "../assets.js";
import type { Check } from "./doctor.js";
import { findInPath } from "./which.js";

/**
 * Native plugins of senior clients that are built per machine (plan 2026-12-02 PD-C01, PD-C07,
 * PD-C11; ADR-0015): the template in `plugins/<client>` gets absolute paths to `node` and the
 * shim, because apps started from the Dock have no shell `PATH`. `init` installs the result,
 * `doctor` compares what the client has with what `init` would build now.
 */

export const BUILD_FILE = ".pi-hub-build";
export const MARKETPLACE = "pi-hub-local";

export interface ClientPluginSpec {
  client: "zcode";
  /** For messages: «ZCode». */
  title: string;
  bin: string;
  apps: string[];
  /** Plugin id in the client. */
  id: string;
  /** Manifest with `version`, relative to the plugin root. */
  manifest: string;
}

export const ZCODE: ClientPluginSpec = {
  client: "zcode",
  title: "ZCode",
  bin: "zcode",
  apps: ["/Applications/ZCode.app"],
  id: `pi-hub@${MARKETPLACE}`,
  manifest: ".zcode-plugin/plugin.json",
};

export interface BuildInfo {
  version: string;
  hash: string;
  node: string;
  shim: string;
}

export interface PluginEnv {
  /** `~/.pi-hub`: the local marketplace is `<home>/plugins`. */
  hubHome: string;
  /** Template folder, default `plugins/<client>` of this repository. */
  templateDir?: string;
  node?: string;
  shim?: string;
  /** `~/.zcode/cli`. */
  zcodeHome?: string;
  exec?: Exec;
  path?: string;
}

export type Exec = (bin: string, args: string[]) => Promise<{ code: number; out: string }>;

export const defaultExec: Exec = (bin, args) =>
  new Promise((resolve) => {
    execFile(bin, args, { timeout: 60_000, maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
      resolve({ code, out: `${stdout}${stderr}` });
    });
  });

const templateOf = (spec: ClientPluginSpec, env: PluginEnv) =>
  env.templateDir ?? repoPath("plugins", spec.client);
const nodeOf = (env: PluginEnv) => env.node ?? process.execPath;
const shimOf = (env: PluginEnv) => env.shim ?? shimEntry();
export const marketplaceDir = (env: PluginEnv) => join(env.hubHome, "plugins");
export const renderedDir = (spec: ClientPluginSpec, env: PluginEnv) =>
  join(marketplaceDir(env), spec.client);
const zcodeHome = (env: PluginEnv) => env.zcodeHome ?? join(homedir(), ".zcode", "cli");

function filesOf(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(relative(dir, p));
    }
  };
  walk(dir);
  return out;
}

/** Hash of what `render` would write: template files plus the two paths. */
export function buildHash(spec: ClientPluginSpec, env: PluginEnv): string {
  const dir = templateOf(spec, env);
  const h = createHash("sha256");
  for (const f of filesOf(dir))
    h.update(`${f}\0`)
      .update(readFileSync(join(dir, f)))
      .update("\0");
  h.update(`node=${nodeOf(env)}\0shim=${shimOf(env)}`);
  return h.digest("hex").slice(0, 16);
}

function substitute(text: string, file: string, vars: Record<string, string>): string {
  // inside JSON a path goes in as a JSON string body (quotes and backslashes escaped)
  const enc = file.endsWith(".json") ? (v: string) => JSON.stringify(v).slice(1, -1) : String;
  return text.replace(/\{\{(NODE|SHIM)\}\}/g, (_, k: string) => enc(vars[k] as string));
}

/** Builds the plugin into `~/.pi-hub/plugins/<client>` (and the marketplace manifest for ZCode). */
export function render(spec: ClientPluginSpec, env: PluginEnv): { dir: string } & BuildInfo {
  const src = templateOf(spec, env);
  const dir = renderedDir(spec, env);
  const vars = { NODE: nodeOf(env), SHIM: shimOf(env) };
  rmSync(dir, { recursive: true, force: true });
  for (const f of filesOf(src)) {
    const out = join(dir, f);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, substitute(readFileSync(join(src, f), "utf8"), f, vars));
  }
  const version = String(
    (JSON.parse(readFileSync(join(src, spec.manifest), "utf8")) as { version?: unknown }).version,
  );
  const info: BuildInfo = { version, hash: buildHash(spec, env), node: vars.NODE, shim: vars.SHIM };
  writeFileSync(join(dir, BUILD_FILE), `${JSON.stringify(info, null, 2)}\n`);
  if (spec.client === "zcode") {
    const market = {
      name: MARKETPLACE,
      owner: { name: "pi-hub" },
      plugins: [{ name: "pi-hub", source: `./${spec.client}`, description: "pi-hub architect" }],
    };
    const text = `${JSON.stringify(market, null, 2)}\n`;
    mkdirSync(join(marketplaceDir(env), ".claude-plugin"), { recursive: true });
    writeFileSync(join(marketplaceDir(env), "marketplace.json"), text);
    writeFileSync(join(marketplaceDir(env), ".claude-plugin", "marketplace.json"), text);
  }
  return { dir, ...info };
}

export interface Detected {
  bin?: string;
  app?: string;
}

/** The client's CLI in PATH and/or its app; null when neither is there. */
export function detect(spec: ClientPluginSpec, env: Pick<PluginEnv, "path"> = {}): Detected | null {
  const bin = findInPath(spec.bin, env.path ?? process.env.PATH ?? "");
  const app = spec.apps.find((a) => existsSync(a));
  if (!bin && !app) return null;
  return { ...(bin ? { bin } : {}), ...(app ? { app } : {}) };
}

export interface InstalledState {
  present: boolean;
  version?: string;
  enabled?: boolean;
  build?: BuildInfo | null;
  diagnostics?: string[];
  /** `list --json` could not be read. */
  error?: string;
}

interface ZcodeListEntry {
  id?: unknown;
  version?: unknown;
  enabled?: unknown;
  rootPath?: unknown;
  diagnostics?: unknown;
}

/** Parses `zcode plugins list --json` for our plugin; the build info comes from its copy. */
export function parseZcodeList(spec: ClientPluginSpec, out: string): InstalledState {
  let list: unknown;
  try {
    list = JSON.parse(out.slice(out.indexOf("[")));
  } catch {
    return { present: false, error: "вывод zcode plugins list --json не разобран" };
  }
  if (!Array.isArray(list))
    return { present: false, error: "zcode plugins list --json: не список" };
  const e = (list as ZcodeListEntry[]).find((x) => x?.id === spec.id);
  if (!e) return { present: false };
  const root = typeof e.rootPath === "string" ? e.rootPath : null;
  return {
    present: true,
    ...(typeof e.version === "string" ? { version: e.version } : {}),
    ...(typeof e.enabled === "boolean" ? { enabled: e.enabled } : {}),
    build: root ? readBuild(root) : null,
    diagnostics: Array.isArray(e.diagnostics) ? e.diagnostics.map((d) => JSON.stringify(d)) : [],
  };
}

export function readBuild(dir: string): BuildInfo | null {
  try {
    const b = JSON.parse(readFileSync(join(dir, BUILD_FILE), "utf8")) as Partial<BuildInfo>;
    return typeof b.hash === "string" && typeof b.node === "string" && typeof b.shim === "string"
      ? (b as BuildInfo)
      : null;
  } catch {
    return null;
  }
}

export async function installedState(
  spec: ClientPluginSpec,
  env: PluginEnv,
  bin = spec.bin,
): Promise<InstalledState> {
  const r = await (env.exec ?? defaultExec)(bin, ["plugins", "list", "--json"]);
  if (r.code !== 0) return { present: false, error: `zcode plugins list: код ${r.code}` };
  return parseZcodeList(spec, r.out);
}

/**
 * ZCode.app reads enabled plugins from `config.json`, the CLI writes `setting.json`
 * (ADR-0015): our key goes into both, nothing else changes, `.bak` before a change.
 * Returns the files it changed.
 */
export function enableZcode(spec: ClientPluginSpec, env: PluginEnv): string[] {
  const changed: string[] = [];
  for (const name of ["config.json", "setting.json"]) {
    const path = join(zcodeHome(env), name);
    if (!existsSync(path)) {
      if (name === "setting.json") continue; // the CLI creates it itself
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(
        path,
        `${JSON.stringify({ plugins: { enabledPlugins: { [spec.id]: true } } }, null, 2)}\n`,
        {
          mode: 0o600,
        },
      );
      changed.push(path);
      continue;
    }
    const text = readFileSync(path, "utf8");
    const cfg = JSON.parse(text) as { plugins?: { enabledPlugins?: Record<string, unknown> } };
    if (cfg.plugins?.enabledPlugins?.[spec.id] === true) continue;
    cfg.plugins = {
      ...cfg.plugins,
      enabledPlugins: { ...cfg.plugins?.enabledPlugins, [spec.id]: true },
    };
    copyFileSync(path, `${path}.bak`);
    const tmp = `${path}.pi-hub-tmp`;
    writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, { mode: statSync(path).mode & 0o777 });
    renameSync(tmp, path);
    changed.push(path);
  }
  return changed;
}

/** True when ZCode.app sees the plugin turned on (`config.json`). */
export function zcodeAppEnabled(spec: ClientPluginSpec, env: PluginEnv): boolean {
  try {
    const cfg = JSON.parse(readFileSync(join(zcodeHome(env), "config.json"), "utf8")) as {
      plugins?: { enabledPlugins?: Record<string, unknown> };
    };
    return cfg.plugins?.enabledPlugins?.[spec.id] === true;
  } catch {
    return false;
  }
}

export interface InstallResult {
  action: "created" | "updated" | "kept";
  dir: string;
  version: string;
  /** Client config files the enable step changed (each has a `.bak`). */
  enabled: string[];
}

/**
 * `pi-hub init`: builds the plugin and installs it into the client unless the client already
 * has this very build. Throws with the client's output when a step fails.
 */
export async function installPlugin(
  spec: ClientPluginSpec,
  env: PluginEnv,
  bin = spec.bin,
): Promise<InstallResult> {
  const exec = env.exec ?? defaultExec;
  const built = render(spec, env);
  const before = await installedState(spec, env, bin);
  let action: InstallResult["action"] = "kept";
  if (!before.present || before.build?.hash !== built.hash) {
    const market = marketplaceDir(env);
    const step = async (args: string[], okIf?: RegExp) => {
      const r = await exec(bin, args);
      if (r.code !== 0 && !okIf?.test(r.out)) {
        const line = r.out.trim().split("\n").slice(-1)[0] ?? "";
        throw new Error(`${bin} ${args.slice(0, 3).join(" ")}: ${line || `код ${r.code}`}`);
      }
    };
    await step(["plugins", "validate", "--source", market]);
    await step(["plugins", "marketplace", "add", market, "--yes"], /already/i);
    await step(["plugins", "marketplace", "update", MARKETPLACE], /./);
    // a new build of the same version: the client caches plugins by version, reinstall
    if (before.present) await step(["plugins", "uninstall", spec.id, "--force"]);
    await step(["plugins", "install", spec.id, "--scope", "user", "--yes"]);
    action = before.present ? "updated" : "created";
  }
  return { action, dir: built.dir, version: built.version, enabled: enableZcode(spec, env) };
}

// --- doctor -------------------------------------------------------------------------------

const ok = (name: string, detail: string): Check => ({ name, level: "ok", detail });
const warn = (name: string, detail: string): Check => ({ name, level: "warn", detail });
const fail = (name: string, detail: string): Check => ({ name, level: "fail", detail });

const majorMinor = (v: string): [number, number] | null => {
  const m = v.match(/(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2])] : null;
};

/**
 * Warns when the client is newer (by major.minor) than every version in
 * `config/clients-tested.json` (FR-C18, PD-C13): patch updates do not count.
 */
export function testedVersionCheck(
  spec: ClientPluginSpec,
  version: string,
  testedFile = repoPath("config", "clients-tested.json"),
): Check | null {
  let tested: { client?: unknown; version?: unknown }[];
  try {
    tested = JSON.parse(readFileSync(testedFile, "utf8"));
  } catch {
    return null;
  }
  const now = majorMinor(version);
  const known = tested
    .filter((t) => t.client === spec.client && typeof t.version === "string")
    .map((t) => majorMinor(t.version as string))
    .filter((v): v is [number, number] => v !== null);
  if (!now || !known.length) return null;
  const newer = known.every(([a, b]) => now[0] > a || (now[0] === a && now[1] > b));
  return newer
    ? warn(
        `${spec.title}`,
        `версия ${version} не проверена с pi-hub: pnpm probe:client ${spec.client}`,
      )
    : null;
}

/** `pi-hub doctor` (FR-C10, FR-C14…FR-C16, FR-C18). No client — one line, no error. */
export async function clientPluginChecks(
  spec: ClientPluginSpec,
  env: PluginEnv & { testedFile?: string },
  detected: Detected | null = detect(spec, env),
): Promise<Check[]> {
  const name = spec.title;
  if (!detected) return [ok(name, "не установлен")];
  if (!detected.bin) {
    return [
      warn(
        name,
        `нет команды ${spec.bin} в PATH: без неё плагин не ставится; установите CLI ${name} и запустите pi-hub init`,
      ),
    ];
  }
  const st = await installedState(spec, env, detected.bin);
  if (st.error) return [warn(name, st.error)];
  if (!st.present) return [warn(name, "плагин pi-hub не установлен: pi-hub init")];
  const out: Check[] = [];
  const b = st.build;
  if (!b) out.push(warn(name, `в установленном плагине нет ${BUILD_FILE}: pi-hub init`));
  else {
    const missing = [b.node, b.shim].filter((p) => !existsSync(p));
    if (missing.length)
      out.push(fail(name, `плагин запускает ${missing.join(", ")} — их нет: pi-hub init`));
    else if (b.hash !== buildHash(spec, env))
      out.push(warn(name, `плагин ${st.version ?? b.version} устарел: pi-hub init`));
    else out.push(ok(name, `плагин ${st.version ?? b.version}`));
  }
  if (st.enabled === false) out.push(warn(name, "плагин выключен в CLI: pi-hub init"));
  if (detected.app && !zcodeAppEnabled(spec, env)) {
    out.push(
      warn(
        `${name}.app`,
        "плагин не включён для приложения (~/.zcode/cli/config.json): pi-hub init",
      ),
    );
  }
  if (st.diagnostics?.length) out.push(warn(name, `диагностика клиента: ${st.diagnostics[0]}`));
  const v = await (env.exec ?? defaultExec)(detected.bin, ["version"]);
  const line = v.code === 0 ? (v.out.trim().split("\n")[0] ?? "") : "";
  const tested = line ? testedVersionCheck(spec, line, env.testedFile) : null;
  if (tested) out.push(tested);
  return out;
}
