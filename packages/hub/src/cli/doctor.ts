import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { claudePluginDir, defaultExtensionPath } from "../assets.js";
import { loadHub, loadSecrets } from "../config/load.js";
import type { HubPaths } from "../config/paths.js";
import { PriceBook } from "../config/prices.js";
import type { HubConfig } from "../config/schema.js";
import { PINNED_PI_VERSION } from "../config/schema.js";
import { allowlistedEnv } from "../pi-rpc/launcher.js";
import { type PiModelInfo, PiRpcClient } from "../pi-rpc/pi-rpc-client.js";
import { providerKeyEnv } from "../pi-rpc/provider-env.js";
import { parseModelRef } from "../router/model-resolver.js";
import { CLIENT_PLUGINS, clientPluginChecks } from "./client-plugins.js";
import { inspectProfile, skillPath, skillState } from "./codex-profile.js";
import { remoteChecks } from "./remote.js";
import { FAILURES_WARN_AT, failuresInRow } from "./router.js";
import { findInPath } from "./which.js";

/**
 * `pi-hub doctor` (spec FR-031): config, provider key, pinned Pi version, worker extension,
 * Pi sees the default model (RPC `get_available_models`, no model call), price source of the
 * role models and the Stop hook (stage 2 FR-128), role and chain models Pi does not list
 * (stage 3 FR-201), smart router, Codex, git, worktrees left in the hub home (ADR-0016), shim,
 * daemon.
 * The same checks are the last step of `pi-hub init`.
 */
const run = promisify(execFile);

export type CheckLevel = "ok" | "warn" | "fail";
export interface Check {
  name: string;
  level: CheckLevel;
  detail: string;
}

export interface DoctorOptions {
  /** Timeout for the Pi RPC probe. */
  probeTimeoutMs?: number;
}

const ok = (name: string, detail: string): Check => ({ name, level: "ok", detail });
const warn = (name: string, detail: string): Check => ({ name, level: "warn", detail });
const fail = (name: string, detail: string): Check => ({ name, level: "fail", detail });

/**
 * The installed Pi against `pi.version`. The hub runs whatever Pi is installed: another MAJOR may
 * change the RPC format (fail), another MINOR or patch is a warning with the way to accept it.
 */
export function piVersionCheck(installed: string, pinned: string): Check {
  if (installed === pinned) return ok("Pi", `версия ${installed}`);
  const major = (v: string) => v.split(".")[0];
  if (major(installed) !== major(pinned)) {
    return fail(
      "Pi",
      `версия ${installed}, а хаб рассчитан на ${pinned}: другая старшая версия может изменить формат RPC; поставьте Pi ${major(pinned)}.x`,
    );
  }
  return warn(
    "Pi",
    `версия ${installed}, хаб проверен с ${pinned}: работает, при сбоях воркеров — сообщите; принять версию — pi.version: ${installed} в config.yaml`,
  );
}

export async function runDoctor(
  env: NodeJS.ProcessEnv = process.env,
  opts: DoctorOptions = {},
): Promise<Check[]> {
  const checks: Check[] = [];
  let paths: HubPaths;
  let config: HubConfig;
  try {
    ({ paths, config } = loadHub(env));
  } catch (e) {
    return [fail("конфиг", (e as Error).message)];
  }

  if (!existsSync(paths.config)) {
    checks.push(fail("конфиг", `${paths.config} не найден: запустите pi-hub init`));
  } else {
    checks.push(ok("конфиг", paths.config));
  }

  // Stage 4 FR-324: the hub, keys and workers live on the build-box; check them there.
  if (config.transport.remote) {
    const { remote, remote_command } = config.transport;
    return [...checks, ...(await remoteChecks({ remote, remote_command }, env))];
  }

  const defaultModel = config.roles[config.default_role]?.model;
  const ref = defaultModel ? parseModelRef(defaultModel) : undefined;
  if (!ref) {
    checks.push(fail("модель по умолчанию", `роль "${config.default_role}" не задана в roles`));
  } else {
    checks.push(ok("модель по умолчанию", `${config.default_role}: ${defaultModel}`));
  }

  const secrets = loadSecrets(paths.env);
  let keyVar: string | undefined;
  let keyValue: string | undefined;
  if (ref) {
    keyVar = providerKeyEnv(ref.provider);
    keyValue = keyVar ? secrets.values[keyVar] : undefined;
    if (!keyVar) checks.push(ok("ключ провайдера", `провайдеру ${ref.provider} ключ не нужен`));
    else if (!keyValue) checks.push(fail("ключ провайдера", `${keyVar} не задан в ${paths.env}`));
    else checks.push(ok("ключ провайдера", `${keyVar} задан`));
  }
  if (existsSync(paths.env) && statSync(paths.env).mode & 0o077) {
    checks.push(warn("права .env", `${paths.env} доступен группе или всем: chmod 600`));
  }

  const piVersion = await piVersionOf(config);
  if (piVersion.version) {
    checks.push(piVersionCheck(piVersion.version, config.pi.version));
  } else {
    checks.push(fail("Pi", `${config.pi.bin} не запускается: ${piVersion.error}`));
  }
  if (config.pi.version !== PINNED_PI_VERSION && config.pi.version !== piVersion.version) {
    checks.push(
      warn("Pi", `pi.version = ${config.pi.version}, хаб проверен с ${PINNED_PI_VERSION}`),
    );
  }

  for (const extension of [
    config.pi.extension_path ?? defaultExtensionPath(),
    ...config.pi.extensions,
  ]) {
    checks.push(
      existsSync(extension)
        ? ok("расширение воркера", extension)
        : fail("расширение воркера", `${extension} не найден`),
    );
  }

  if (ref && !piVersion.error && (!keyVar || keyValue)) {
    const probe = await probeModel(config, paths, ref, secrets.values, opts.probeTimeoutMs);
    checks.push(probe.check);
    if (probe.models) {
      checks.push(...roleModelChecks(config, probe.models, defaultModel));
      checks.push(...priceSourceChecks(config, probe.models, paths.prices));
    }
  }

  checks.push(...routerChecks(config, secrets.values, join(paths.logsDir, "router.log")));
  checks.push(...codexChecks(env));
  for (const spec of CLIENT_PLUGINS) {
    const pathEnv = env.PATH ? { path: env.PATH } : {};
    checks.push(...(await clientPluginChecks(spec, { hubHome: paths.home, ...pathEnv })));
  }

  try {
    const { stdout } = await run("git", ["--version"], { timeout: 5_000 });
    checks.push(ok("git", stdout.trim()));
  } catch (e) {
    checks.push(fail("git", (e as Error).message));
  }
  checks.push(...legacyWorktreesChecks(paths.legacyWorktreesDir));

  const shim = findInPath("pi-hub-shim", env.PATH);
  checks.push(
    shim
      ? ok("pi-hub-shim", shim)
      : warn(
          "pi-hub-shim",
          "нет в PATH: выполните pnpm build && pnpm link:bins в репозитории pi-hub",
        ),
  );
  checks.push(await hookCheck(env, shim));

  checks.push(
    (await socketAlive(paths.socket))
      ? ok("демон", `слушает ${paths.socket}`)
      : warn("демон", `не запущен (shim запустит его сам); лог: ${paths.hubLog}`),
  );
  return checks;
}

async function piVersionOf(config: HubConfig): Promise<{ version?: string; error?: string }> {
  try {
    const { stdout, stderr } = await run(config.pi.bin, [...config.pi.bin_args, "--version"], {
      timeout: 15_000,
      env: allowlistedEnv(),
    });
    const m = /\d+\.\d+\.\d+(?:-[\w.]+)?/.exec(`${stdout}\n${stderr}`);
    return m ? { version: m[0] } : { error: `не удалось разобрать версию: ${stdout.trim()}` };
  } catch (e) {
    return { error: (e as Error).message.split("\n")[0] ?? "error" };
  }
}

/** Starts Pi with the hub's isolated config (ADR-0011) and asks which models it can use. */
async function probeModel(
  config: HubConfig,
  paths: HubPaths,
  ref: { provider: string; modelId: string },
  secrets: Readonly<Record<string, string>>,
  timeoutMs = 30_000,
): Promise<{ check: Check; models?: PiModelInfo[] }> {
  const name = "Pi видит модель";
  const env = allowlistedEnv();
  env.PI_CODING_AGENT_DIR = paths.piAgentDir;
  env.PI_OFFLINE = "1";
  // Keys of every role and chain provider, so the role and price checks see all models.
  for (const model of roleModelRefs(config)) {
    const keyVar = providerKeyEnv(parseModelRef(model).provider);
    const value = keyVar ? secrets[keyVar] : undefined;
    if (keyVar && value) env[keyVar] = value;
  }
  const client = new PiRpcClient({
    command: config.pi.bin,
    args: [
      ...config.pi.bin_args,
      "--mode",
      "rpc",
      "--no-session",
      "-ne",
      ...config.pi.extensions.flatMap((e) => ["-e", e]),
      "-ns",
      "-np",
      "--no-mcp",
      "-na",
    ],
    cwd: paths.home,
    env,
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    client.start();
    const models = await Promise.race([
      client.getAvailableModels(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`нет ответа за ${timeoutMs} мс`)), timeoutMs);
      }),
    ]);
    const found = models.some((m) => m.provider === ref.provider && m.id === ref.modelId);
    return {
      check: found
        ? ok(name, `${ref.provider}/${ref.modelId}`)
        : fail(
            name,
            `${ref.provider}/${ref.modelId} нет среди доступных (${models.length} моделей); ` +
              "проверьте имя модели и ключ",
          ),
      models,
    };
  } catch (e) {
    return { check: fail(name, (e as Error).message) };
  } finally {
    clearTimeout(timer);
    if (client.pid !== undefined && !client.hasExited) await client.stop(4_000).catch(() => {});
  }
}

/** Role models and their escalation chains, each once, in table order. */
export function roleModelRefs(config: Pick<HubConfig, "roles">): string[] {
  return [...new Set(Object.values(config.roles).flatMap((r) => [r.model, ...(r.escalate ?? [])]))];
}

/**
 * Stage 3 FR-201: every role model and chain model Pi does not list is a warning (the default
 * model is already checked by the probe). A missing chain model would fail only at escalation.
 */
export function roleModelChecks(
  config: Pick<HubConfig, "roles">,
  models: PiModelInfo[],
  checked?: string,
): Check[] {
  const name = "модели ролей";
  const refs = roleModelRefs(config).filter((m) => m !== checked);
  if (!refs.length) return [];
  const missing = refs.filter((model) => {
    const { provider, modelId } = parseModelRef(model);
    return !models.some((m) => m.provider === provider && m.id === modelId);
  });
  if (!missing.length) return [ok(name, `Pi видит все: ${refs.join(", ")}`)];
  return missing.map((model) => {
    const roles = Object.entries(config.roles)
      .filter(([, r]) => r.model === model || r.escalate?.includes(model))
      .map(([n, r]) => (r.model === model ? n : `${n} (эскалация)`));
    return warn(
      name,
      `${model} нет среди моделей Pi: роль ${roles.join(", ")}; проверьте имя и ключ`,
    );
  });
}

/**
 * Where the cost of each role model will come from (stage 2 FR-128, FR-116). Whether the
 * provider reports cost is known only per response, so a catalog price covers both.
 */
export function priceSourceChecks(
  config: Pick<HubConfig, "roles">,
  models: PiModelInfo[],
  pricesFile: string,
): Check[] {
  const book = new PriceBook(pricesFile);
  const name = "цена модели";
  return roleModelRefs(config).map((model) => {
    const { provider, modelId } = parseModelRef(model);
    if (book.lookup(provider, modelId)) return ok(name, `${model}: ручная цена (prices.yaml)`);
    const info = models.find((m) => m.provider === provider && m.id === modelId);
    if (info && ((info.cost?.input ?? 0) > 0 || (info.cost?.output ?? 0) > 0)) {
      return ok(name, `${model}: каталог Pi или стоимость от провайдера`);
    }
    return warn(
      name,
      `${model}: цена неизвестна, если провайдер не сообщит стоимость; ` +
        `задайте цену в ${pricesFile}`,
    );
  });
}

/**
 * Smart router (stage 3 FR-224): off / on; warns about a missing key, fewer than two roles,
 * roles without descriptions and 3+ System One failures in a row.
 */
export function routerChecks(
  config: HubConfig,
  secrets: Readonly<Record<string, string>>,
  routerLog: string,
): Check[] {
  const s1 = config.router.system_one;
  if (!s1) return [ok("умный роутер", "не настроен (роль — от старшего или default_role)")];
  if (!config.router.smart) return [ok("умный роутер", `выключен (${s1.preset} · ${s1.model})`)];
  const out: Check[] = [];
  if (s1.api_key_env && !secrets[s1.api_key_env]) {
    out.push(
      warn("умный роутер", `${s1.api_key_env} не задан в ~/.pi-hub/.env: роль — по правилам`),
    );
  } else {
    out.push(ok("умный роутер", `${s1.preset} · ${s1.model}`));
  }
  const roles = Object.entries(config.roles);
  if (roles.length < 2) {
    out.push(warn("умный роутер", "в таблице одна роль: System One не вызывается"));
  }
  const bare = roles.filter(([, r]) => !r.description).map(([n]) => n);
  if (roles.length >= 2 && bare.length) {
    out.push(warn("умный роутер", `роли без описания (description): ${bare.join(", ")}`));
  }
  const failures = failuresInRow(routerLog);
  if (failures >= FAILURES_WARN_AT) {
    out.push(warn("умный роутер", `${failures} сбоев System One подряд: ${routerLog}`));
  }
  return out;
}

export const CODEX_TRUST_STEP =
  "откройте codex --profile pi-hub, наберите /hooks и доверьте хук pi-hub (Stop)";

/**
 * Codex (stage 3 FR-210): no Codex — one line, no error; otherwise the profile, the MCP
 * server and hook commands, and whether Codex trusted the pi-hub hook (`trusted_hash`).
 */
export function codexChecks(
  env: NodeJS.ProcessEnv,
  codexBin = findInPath("codex", env.PATH),
): Check[] {
  const p = inspectProfile(env);
  if (!codexBin && !p.exists) return [ok("Codex", "не установлен")];
  if (!p.exists) return [warn("Codex", `нет профиля ${p.path}: запустите pi-hub init`)];
  if (p.error) return [fail("Codex", `${p.path}: ${p.error}`)];
  const out: Check[] = [];
  out.push(
    p.mcpOk
      ? ok("Codex", `профиль ${p.path}`)
      : fail(
          "Codex",
          `в профиле нет [mcp_servers.pi-hub] с pi-hub-shim --client codex: pi-hub init`,
        ),
  );
  if (!p.hook) out.push(fail("хук Codex", "в профиле нет хука Stop pi-hub: pi-hub init"));
  else if (!p.hook.command.includes("--client codex")) {
    out.push(fail("хук Codex", `команда без --client codex: ${p.hook.command}`));
  } else if (!p.trusted) out.push(warn("хук Codex", `не доверен: ${CODEX_TRUST_STEP}`));
  else out.push(ok("хук Codex", "доверен"));
  const skill = skillState(env);
  out.push(
    skill === "ok"
      ? ok("скил Codex", skillPath(env))
      : warn(
          "скил Codex",
          `${skill === "missing" ? "не установлен" : "устарел"}: pi-hub init (${skillPath(env)})`,
        ),
  );
  return out;
}

export const HOOK_BUDGET_MS = 100;

/**
 * The Stop hook of the plugin (stage 2 FR-128): its command is the shim, and the shim answers
 * an empty hook input within 100 ms with exit 0 and no output (best of 3 runs, cold start).
 */
export async function hookCheck(
  env: NodeJS.ProcessEnv,
  shim: string | undefined,
  hooksFile = join(claudePluginDir(), "hooks", "hooks.json"),
): Promise<Check> {
  const name = "хук Stop";
  let command: string | undefined;
  try {
    const cfg = JSON.parse(readFileSync(hooksFile, "utf8")) as {
      hooks?: { Stop?: { hooks?: { command?: string }[] }[] };
    };
    command = cfg.hooks?.Stop?.[0]?.hooks?.[0]?.command;
  } catch (e) {
    return fail(name, `${hooksFile}: ${(e as Error).message}`);
  }
  if (command !== "pi-hub-shim hook stop") {
    return fail(
      name,
      `в ${hooksFile} команда ${command ?? "не задана"}, нужна pi-hub-shim hook stop`,
    );
  }
  if (!shim) return warn(name, "pi-hub-shim нет в PATH: хук не сработает");
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 3; i++) {
    const started = Date.now();
    // A linked bin is a wrapper script; a bare dist/index.js may lack the exec bit.
    const real = realpathSync(shim);
    const r = real.endsWith(".js")
      ? await runWithInput(process.execPath, [real, "hook", "stop"], "{}", env)
      : await runWithInput(shim, ["hook", "stop"], "{}", env);
    const ms = Date.now() - started;
    if (r.code !== 0 || r.stdout.trim()) {
      return fail(name, `pi-hub-shim hook stop: код ${r.code}, вывод ${r.stdout.trim() || "—"}`);
    }
    best = Math.min(best, ms);
  }
  return best <= HOOK_BUDGET_MS
    ? ok(name, `отвечает за ${best} мс`)
    : warn(name, `отвечает за ${best} мс, дольше ${HOOK_BUDGET_MS} мс`);
}

function runWithInput(
  bin: string,
  args: string[],
  input: string,
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { env, stdio: ["pipe", "pipe", "ignore"] });
    let stdout = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
    child.stdout.on("data", (b: Buffer) => {
      stdout += b.toString("utf8");
    });
    child.on("error", () => resolve({ code: null, stdout }));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout });
    });
    child.stdin.end(input);
  });
}

function socketAlive(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect(path);
    const done = (alive: boolean) => {
      s.destroy();
      resolve(alive);
    };
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
    s.setTimeout(1_000, () => done(false));
  });
}

const MARK: Record<CheckLevel, string> = { ok: "✓", warn: "!", fail: "✗" };

/**
 * Worktrees of tasks created before ADR-0016 stay in `~/.pi-hub/worktrees` and keep working;
 * new ones go to `<repo>/.pi-hub/worktrees`. Reports what is left so the user can clean it up.
 */
export function legacyWorktreesChecks(dir: string): Check[] {
  let count = 0;
  try {
    for (const project of readdirSync(dir, { withFileTypes: true })) {
      if (project.isDirectory()) count += readdirSync(join(dir, project.name)).length;
    }
  } catch {
    return [];
  }
  if (!count) return [];
  return [
    ok(
      "worktree",
      `новые — в <репозиторий>/.pi-hub/worktrees; в ${dir} осталось ${count} от прежних задач: ` +
        "они работают, после слияния удалите (git worktree remove <путь>)",
    ),
  ];
}

export function formatChecks(checks: Check[]): string {
  return checks.map((c) => `${MARK[c.level]} ${c.name}: ${c.detail}`).join("\n");
}

export function hasFailures(checks: Check[]): boolean {
  return checks.some((c) => c.level === "fail");
}

export { findInPath };
