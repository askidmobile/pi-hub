# Plan: Клиенты Antigravity и ZCode (мини-этап 4а)

**Date:** 2026-12-02
**Status:** 🔄 Фазы 0–4 из 5 выполнены
**Priority:** P1
**Specification:** [docs/specs/2026-12-02-clients-antigravity-zcode.md](../specs/2026-12-02-clients-antigravity-zcode.md)

## Goal

Antigravity (IDE и `agy`) и ZCode (ZCode.app и `zcode`) становятся старшими клиентами pi-hub наравне с Claude Code: ставятся через `pi-hub init`, проверяются в `pi-hub doctor`, вопросы воркера доходят всеми тремя путями в CLI и в приложении. Каждый клиент выпускается отдельно.

## Current state

- **Протокол** `packages/protocol/src`: `ClientKind` (`status.ts:42`), `z.enum` клиента в `HelloSchema` и `hook_query` (`hub-wire.ts:72`, `:91`), `StatusInput = { scope }` (`tools.ts:17`), `PROTOCOL_VERSION = "1.0.0"` (`version.ts`). `isCompatible` сравнивает только MAJOR.
- **Приём `hello`** `packages/hub/src/transport/unix-server.ts:106-135`: при ошибке схемы — `hello_reject` / `bad_hello` с текстом zod. Неизвестный клиент сейчас даёт непонятную ошибку разбора.
- **Умолчания клиентов** `packages/hub/src/config/schema.ts:125` (`clients`), `:151` (`CLIENT_DEFAULTS`).
- **Сессия и проект** `packages/hub/src/sessions/session-registry.ts`: проект ставится из `hello` (папка в git), иначе `project_id = null`. Доска проекта — `service.board(sessionId)` по проекту сессии (`facade/mcp-facade.ts:195`).
- **Хук** `packages/shim/src/hook.ts`: `--client`, поиск сокета shim по предкам, бюджет 100 мс. `sessions/hook-resolver.ts` — PID-цепочка, затем запасной путь по проекту и клиенту.
- **Shim** `packages/shim/src/mcp.ts:189` (`--client`), `paths.ts` (`projectDir`). Шебанг `#!/usr/bin/env node`; бинарник ставится `scripts/link-bins.mjs` в `~/.local/bin` как обёртка `exec node …`. Без PATH из shell не находится ни обёртка, ни `node`.
- **Плагины** `plugins/claude-code`, `plugins/codex`: тексты команд и скила архитектора дублируются вручную. Пути — `packages/hub/src/assets.ts`.
- **init/doctor** `packages/hub/src/cli/main.ts:157-235` (флаги `--no-plugin`, `--no-codex`), `init.ts` (`connectPlugin`, `findAppClaude`), `codex-profile.ts`, `doctor.ts` (`codexChecks`).
- **CI** `.github/workflows/ci.yml`: атрибуция, lint, typecheck, test.
- **Клиенты на машине автора:** `agy` 1.5.21 (`agy plugin install|validate|list --json`, `agy mcp`), `zcode` 3.18.2 (`zcode plugins install|validate|list`, `-p`, `--json`), Antigravity.app и ZCode.app в `/Applications`.

## Solution architecture

```mermaid
graph TD
    subgraph repo["Репозиторий pi-hub"]
        SH[plugins/_shared: скил, команды, правило] --> BP[scripts/build-plugins.mjs]
        BP --> TZ[plugins/zcode — шаблон]
        BP --> TA[plugins/antigravity — шаблон]
        BP --> TC[plugins/claude-code, plugins/codex]
    end
    INIT[pi-hub init] -->|render: абсолютные пути node и shim| RZ[~/.pi-hub/plugins/zcode]
    INIT --> RA[~/.pi-hub/plugins/antigravity]
    TZ --> INIT
    TA --> INIT
    RZ -->|zcode plugins install| ZC[ZCode app / CLI]
    RA -->|agy plugin install| AG[Antigravity IDE / agy]
    ZC -->|stdio: node shim --client zcode| HUB[хаб]
    AG -->|stdio: node shim --client antigravity| HUB
    ZC -->|Stop: node shim hook stop --client zcode| SHIM[сокет shim run/pid.sock]
    AG -->|хук конца хода| SHIM
    SHIM --> HUB
    DOC[pi-hub doctor] -.->|list --json, версии, пути| ZC
    DOC -.-> AG
    PROBE[scripts/probe-client.ts] -.->|фаза 0 и повтор после обновлений| ZC
    PROBE -.-> AG
```

## Solution

### Протокол (`packages/protocol/src`)

#### Files:
- [x] `status.ts` — `ClientKind` + `"antigravity" | "zcode"`; экспорт массива `CLIENT_KINDS` (единый источник для всех `z.enum`).
- [x] `hub-wire.ts` — `z.enum(CLIENT_KINDS)` в `HelloSchema` и `HookQuery`.
- [x] `tools.ts` — `StatusInput` + `repo?: string` (абсолютный путь); описание `status` упоминает `repo` одной фразой.
- [x] `version.ts` — `PROTOCOL_VERSION = "1.1.0"`, строка истории: «1.1: клиенты antigravity и zcode, `status.repo`».

### Хаб (`packages/hub/src`)

#### Files:
- [x] `transport/unix-server.ts` — до `HelloSchema.safeParse`: если `client` — строка не из `CLIENT_KINDS`, ответить `hello_reject` / `incompatible_protocol` с текстом «клиент <x> неизвестен хабу <версия>: update the hub» (FR-C02). То же для `hook_query` (хук пропускает ход).
- [x] `config/schema.ts` — `clients` по `CLIENT_KINDS`; `CLIENT_DEFAULTS.antigravity` и `.zcode`: `tool_list: "static"`, `delegation_on_connect: false`, `max_wait_sec` = таймаут плагина − 30 с (стартовое 870 при таймауте 900 с; уточняется фазой 0).
- [x] `facade/mcp-facade.ts`, `tasks/task-service.ts` — `status({ repo })`: доска проекта по `repo` (тот же поиск проекта, что в `start`), без `repo` — проект сессии; задачи сессии всегда с полем проекта (FR-C08, FR-C17).
- [x] `assets.ts` — `pluginTemplateDir(client)` для `zcode`, `antigravity`.
- [x] `cli/client-plugins.ts` (новый) — общий модуль для двух клиентов:

```pseudo
ClientPluginSpec {
  client: "zcode" | "antigravity",
  bin: "zcode" | "agy",
  app: "/Applications/ZCode.app" | "/Applications/Antigravity.app",
  templateDir, renderedDir: ~/.pi-hub/plugins/<client>,
  install(dir) -> argv,      // zcode plugins install <dir> | agy plugin install <dir>
  list() -> argv,            // ... list --json
  validate(dir) -> argv,
}

render(spec) -> { dir, version, hash }
  // копирует шаблон, подставляет {{NODE}} = process.execPath,
  // {{SHIM}} = абсолютный путь packages/shim/dist/index.js, {{CLIENT}};
  // пишет .pi-hub-build { version, hash шаблона, node, shim }
detect(spec) -> bin в PATH | приложение в /Applications | нет
installPlugin(spec) -> created | updated | kept | error  // kept: hash совпал и клиент видит плагин
installedState(spec) -> { present, version, hash, nodeOk, shimOk } // из list --json и .pi-hub-build
```

- [ ] `cli/main.ts` — `init`: после Codex для каждого `ClientPluginSpec` — `detect` → `installPlugin`, вывод одной строкой; флаги `--no-antigravity`, `--no-zcode` (FR-C09).
- [ ] `cli/doctor.ts` — `clientPluginChecks(spec)` (FR-C10, FR-C14…FR-C16, FR-C18):
  - клиента нет → `✓ <клиент>: не установлен`;
  - плагина нет / hash или версия устарели → `⚠ … pi-hub init`;
  - `node` или `shim` из `.pi-hub-build` не существуют → `✗ … pi-hub init` (переезд node);
  - разовые шаги клиента (по итогам фазы 0: доверие хукам, `hooks.enabled`, разрешение инструментов) → `⚠` с текстом шага;
  - версия клиента новее `tested_version` из `config/clients-tested.json` → `⚠ версия не проверена: pnpm probe:client <клиент>`;
  - вывод `list --json` не разобран → `⚠`, не `✗`.

### Shim (`packages/shim/src`)

- [x] `mcp.ts`, `hook.ts` — тип `--client` из `CLIENT_KINDS`; неизвестное значение → `mcp` для сервера и пропуск хода для хука с записью в `hooks.log`.
- [x] `hook.ts` — если фаза 0 покажет другой формат ответа хука конца хода у Antigravity: вывод по клиенту (`formatHookReply(client, reason)`), логика решения не меняется.

### Плагины (`plugins/`)

- [x] `plugins/_shared/` — источник текстов: `architect-skill.md`, `commands/{architect,workers,connect}.md`, `rule.md` с подстановками `{{QUESTION_TOOL}}`, `{{CLIENT_NAME}}`, `{{SHELL_NOTE}}` и блоками по клиенту.
- [x] `scripts/build-plugins.mjs` — собирает тексты в `plugins/{claude-code,codex,zcode,antigravity}`; `--check` — сравнивает и падает при расхождении (CI) (FR-C20).
- [x] `plugins/zcode/` — `.zcode-plugin/plugin.json` (`name: pi-hub`, `version`), `.mcp.json` (`command: {{NODE}}`, `args: [{{SHIM}}, --client, zcode]`, `env.PI_HUB_PROJECT_DIR: ${CLAUDE_PROJECT_DIR}`, `timeoutMs`, разрешение инструментов, если ZCode его читает из плагина), `hooks/hooks.json` (Stop: `{{NODE}} {{SHIM}} hook stop --client zcode`, `timeoutMs: 2000`), `commands/`, `skills/architect/SKILL.md`, `README.md` (ограничение 3 продолжений подряд) (FR-C04).
- [ ] `plugins/antigravity/` — `plugin.json`, `mcp_config.json` (`pi-hub`: `command`, `args`, `timeoutSeconds`), `hooks.json` (событие конца хода по итогам фазы 0), `rules/pi-hub.md` (`trigger: model_decision`), `skills/{architect,workers,connect}/SKILL.md` (команды Antigravity — скилы, вызываемые `/<имя>`), разрешение `mcp(pi-hub/*)`, `README.md` (FR-C05).
- [x] Версии манифестов: `scripts/check-plugin-versions.mjs` — если в PR изменены файлы `plugins/<клиент>/`, а `version` манифеста нет → ошибка (FR-C16). Шаг в CI.

### Скрипт проверок клиентов (FR-C18)

- [ ] `scripts/probe-client.ts` (`pnpm probe:client <zcode|antigravity> [--app]`):
  - временная папка-репозиторий, тестовый MCP-сервер `probe` (инструменты `unlock` → включает `secret` и шлёт `list_changed`; `sleep(n)` для таймаута; `env` — возвращает `cwd`, `PATH`, `ppid`-цепочку и переменные клиента), тестовый хук на все события, пишущий вход в JSONL и на Stop отвечающий `block` один раз;
  - CLI: временная установка плагина-пробы, headless-прогон (`zcode -p`, `agy -p`) с промптом из шагов; разбор JSONL → таблица из 7 пунктов фазы 0 спеки;
  - `--app`: печатает инструкцию для приложения (открыть папку, набрать промпт), ждёт JSONL, разбирает так же;
  - при успехе записывает `config/clients-tested.json` (`{ client, surface, version, date, results }`), удаляет плагин-пробу.

### Документация

- [ ] `docs/adr/0015-clients-antigravity-zcode.md` — итоги фазы 0, формат хука, таймауты, PID-цепочки, одна MCP-сессия на окно или на приложение, разовые шаги.
- [ ] `docs/adr/0010-tool-list-per-client.md` — дополнение по двум клиентам.
- [ ] `docs/architecture/` — строка о клиентах, если там есть таблица клиентов.
- [ ] README (ru/en) — раздел «Клиенты».

## Implementation phases

### Phase 0: Проверки клиентов и скрипт проб (estimate: 6 h)
- [x] `scripts/probe-client.ts`, тестовый MCP-сервер и хук → `scripts/probe/*`, `package.json` (`probe:client`)
- [x] Прогон: `zcode` CLI, ZCode.app, `agy`, Antigravity.app, Antigravity IDE — 7 пунктов фазы 0 спеки
- [x] `config/clients-tested.json` с версиями и результатами
- [x] ADR-0015; решения по формату хука, таймаутам, разовым шагам → PD-C07…PD-C13
- [x] Хук конца хода продолжает ход в обоих клиентах — оба выпускаемы, отложенный вопрос закрыт
- **Independent check:** `pnpm probe:client zcode` и `pnpm probe:client antigravity` печатают таблицу из 7 пунктов; ADR-0015 записан.
- deviated: тестовый MCP-сервер написан без SDK (`scripts/probe/server.mjs`, свой JSON-RPC по stdio): корневой пакет не видит `@modelcontextprotocol/sdk`, а пробе нужны только 4 метода.
- deviated: ZCode ставит плагины только из маркетплейса (`<плагин>@<маркетплейс>`), поэтому проба собирает локальный маркетплейс; удаление требует `--force`.
- deviated: в `clients-tested.json` пишутся только имена процессов и вид папки (проект / папка плагина), без pid и домашних путей; полный журнал остаётся в `~/.pi-hub/probe/<клиент>/`.
- deviated: Stop в Antigravity IDE не зафиксирован: проба закончилась по двум Stop в Antigravity.app, пока в IDE шёл `probe_sleep`. Подтверждается ручной приёмкой фазы 5; IDE запускает тот же `agy --hub`, где Stop проверен.
- deviated: проверен и третий вариант Antigravity — Antigravity.app (2.0): поведение как у IDE (общий родитель, сервер в папке плагина).

### Phase 1: Протокол и хаб (estimate: 5 h)
- [x] [P] `CLIENT_KINDS`, `ClientKind`, `z.enum`, `StatusInput.repo`, `PROTOCOL_VERSION 1.1.0` → `packages/protocol/src/*`
- [x] [P] `CLIENT_DEFAULTS` и `clients` → `packages/hub/src/config/schema.ts`
- [x] Отказ «update the hub» для неизвестного клиента → `transport/unix-server.ts`
- [x] `status({ repo })` и доска по `repo` → `facade/mcp-facade.ts`, `tasks/task-service.ts`
- [x] Shim: неизвестный `--client` → `packages/shim/src/mcp.ts`, `hook.ts`
- [x] `formatHookReply(client)`: `continue` для Antigravity, `block` для остальных; разбор входа хука в camelCase (`conversationId`, `workspacePaths`, `continuationActive`) → `packages/shim/src/hook.ts` (PD-C08)
- [x] Ключ проекта в имени сокета shim (`run/<pid>-<hash>.sock`), хук ищет с ключом из своего `cwd` и без него; хаб при нескольких сессиях одного родителя выбирает по проекту `cwd` и открытому вопросу → `packages/shim/src/*`, `sessions/hook-resolver.ts` (PD-C09)
- [x] Shim не регистрирует сессию до `initialize` (ZCode запускает и бросает лишние процессы) — проверить и при необходимости исправить → `packages/shim/src/mcp.ts` (PD-C12)
- [x] `tool_list: "dynamic"` для обоих клиентов → `config/schema.ts` (PD-C10)
- [x] Тесты: умолчания новых клиентов; `hello` с `zcode`/`antigravity` принят; неизвестный клиент → `incompatible_protocol` с «update the hub»; `status` с `repo` чужого проекта и без `repo` у сессии без проекта; интеграционный тест на fake-worker: сессия `client = zcode` и `client = antigravity`, `start` до `/architect on` отклонён, после — `done`, вопрос доходит через `wait` и подвал
- **Independent check:** `pnpm test && pnpm typecheck && pnpm lint` зелёные (280 тестов, 2026-12-02).
- deviated: при общем имени сокета второй shim не перехватывает его, а держит связь с владельцем (`hook_share`); пока оба живы, владелец отвечает хуку `ask_hub`, и хук спрашивает хаб. Когда владелец уходит, второй забирает имя. Файл-метка «общий» отвергнут: он никогда не снимается, и хук всё время шёл бы через хаб.
- deviated: хук ищет `<pid>-<ключ>.sock`, затем `<pid>.sock`, затем единственный `<pid>-*.sock` (хук запущен вне проекта).
- deviated: ключ проекта считается от реального пути (`realpath`): `cwd` хука и shim различаются по символьной ссылке (`/var` ↔ `/private/var`).
- deviated: `StatusInput.scope` удалён — нигде не использовался и только тратил токены описания.
- deviated: `@pi-hub/protocol/status` — отдельный экспорт для хука (без zod, как `/version`); в `vitest.config.ts` алиасы подпутей протокола.
- deviated: shim ждёт первых байтов клиента до подключения к хабу (`initialize`), поэтому брошенные процессы ZCode не создают сессий; в заглушку байты возвращаются через `unshift`.

### Phase 2: Общие тексты плагинов (estimate: 4 h)
- [x] `plugins/_shared/*` из текущих текстов Claude Code и Codex (разница — блоками по клиенту)
- [x] `scripts/build-plugins.mjs` и `pnpm build:plugins`, `--check` в CI → `.github/workflows/ci.yml`
- [x] Пересобранные `plugins/claude-code`, `plugins/codex` совпадают по смыслу с текущими (дифф — только форматирование); версия плагина Claude Code повышается, если файлы изменились
- [x] `scripts/check-plugin-versions.mjs` в CI
- **Independent check:** `node scripts/build-plugins.mjs --check` зелёный; ручная правка собранного файла роняет проверку (проверено 2026-12-02).
- deviated: переменные — `SKILL_NAME`, `SKILL_DESCRIPTION`, `QUESTION_TOOL` в `plugins/_shared/targets.json`; остальные различия — блоки `{{#client …}}`. `rule.md` и `{{CLIENT_NAME}}`/`{{SHELL_NOTE}}` появятся с плагином Antigravity (фаза 4), когда будет что подставлять.
- deviated: сборка совпала с текущими файлами байт в байт, кроме лишней пустой строки после `---` в `plugins/codex/prompts/architect.md` (убрана). Версия плагина Claude Code не менялась — его файлы не изменились.
- deviated: манифест для проверки версий указан в `targets.json`; Codex манифеста не имеет и пропускается. Проверка сравнивает базу с рабочим деревом, поэтому работает и локально (`pnpm check:plugins`). В CI — отдельная задача `plugins`.

### Phase 3: Плагин ZCode (estimate: 6 h)
- [x] Шаблон `plugins/zcode/*` (собирается из `_shared`)
- [x] `cli/client-plugins.ts`: `render`, `detect`, `installPlugin`, `installedState` для `zcode` → `packages/hub/src/cli/client-plugins.ts`, `assets.ts`. Установка — локальный маркетплейс `~/.pi-hub/plugins` (`pi-hub-local`) → `zcode plugins marketplace add`, `install pi-hub@pi-hub-local --scope user --yes` (PD-C07)
- [x] Ключ включения `plugins.enabledPlugins["pi-hub@pi-hub-local"]` в `~/.zcode/cli/config.json` (и `setting.json`), копия `.bak` (PD-C11)
- [x] `init`: установка, `--no-zcode` → `cli/main.ts`
- [x] `doctor`: `clientPluginChecks(zcode)` → `cli/doctor.ts`
- [x] Тесты: `render` подставляет пути и пишет `.pi-hub-build`; повторный `installPlugin` — `kept`; разбор `list --json` (фикстура) и неразборчивый вывод → `⚠`; отсутствующий `node` → `✗`; версия новее проверенной → `⚠`
- **Independent check:** на машине автора `pi-hub init --yes` ставит плагин, `zcode plugins list` показывает `pi-hub`, `zcode plugins validate ~/.pi-hub/plugins/zcode` проходит, `pi-hub doctor` — `✓ ZCode`. Сделано без установки: собранный во временную папку плагин проходит `zcode plugins validate --source`; установка на машине автора — по его согласию (меняет `~/.zcode/cli`).
- deviated: в `.mcp.json` нет `env.PI_HUB_PROJECT_DIR`: ZCode запускает сервер с `cwd` = проект (ADR-0015), а неподставленная `${CLAUDE_PROJECT_DIR}` только мешала бы.
- deviated: ZCode кэширует плагин по версии, поэтому новая сборка той же версии (другой `node`, правка шаблона) ставится через `uninstall --force` + `install`, а не `update`.
- deviated: `findInPath` вынесен в `cli/which.ts` (без цикла импортов `doctor` ↔ `client-plugins`); `assets.ts` получил `repoPath` и `shimEntry`.
- deviated: `QUESTION_TOOL` для ZCode — нейтральная формулировка («your tool for asking the user (or ask in your reply and stop)»): имя инструмента вопросов ZCode не проверено, уточняется в фазе 5.
- инцидент: первый прогон тестов вызвал настоящий `zcode` из `pi-hub init` в `cli.test.ts` и поставил плагин из временной папки на машине автора. Откатано (плагин и маркетплейс удалены, `config.json` восстановлен из `.bak`, совпадавшего с ним без ключа pi-hub); тесты `init` теперь передают `--no-zcode` (TD-002).

### Phase 4: Плагин Antigravity (estimate: 6 h)
- [x] Шаблон `plugins/antigravity/*` по итогам ADR-0015 (событие хука, формат ответа, `timeoutSeconds`, разрешение)
- [x] `ClientPluginSpec` для `antigravity`, `--no-antigravity` → `cli/client-plugins.ts`, `cli/main.ts`
- [x] Правило `mcp(pi-hub_pi-hub/*)` в `permissions.allow` файла `~/.gemini/antigravity-cli/settings.json`, копия `.bak` (PD-C11); в плагине нет PreToolUse-хука (ответ `{}` — отказ)
- [x] `doctor`: `clientPluginChecks(antigravity)`
- [x] Тесты как в фазе 3 на фикстурах `agy plugin list --json`
- **Independent check:** `pi-hub init --yes` ставит плагин, `agy plugin validate --strict ~/.pi-hub/plugins/antigravity` проходит, `pi-hub doctor` — `✓ Antigravity`.
- deviated: правило агента лежит в `rules/pi-hub.md` (`trigger: model_decision`), а команды `/architect`, `/workers`, `/connect` — скилы `skills/<имя>/SKILL.md` с описанием «Only when the user types /…»: команд у плагинов Antigravity нет. Всё собирается из `plugins/_shared` (цель `antigravity` в `targets.json`).
- deviated: в `targets.json` добавлена переменная `MCP_SERVER` (`pi-hub` / `pi-hub_pi-hub`); блоки `{{#client …}}` могут быть вложенными (сборщик раскрывает сначала внутренние).
- deviated: в `hooks.json` команда — строка оболочки, поэтому шаблон использует `{{NODE_SH}}`/`{{SHIM_SH}}` (пути в одинарных кавычках); в `.json` подстановки экранируются для JSON.
- deviated: `agy plugin validate --strict` советует логотип (`assets/logo.svg`) — это замечание, не ошибка; логотип не добавлен.
- deviated: `doctor` для Antigravity пишет «сессия без проекта: repo в start и status» в строке ✓ (ADR-0015 решение 6), а без правила `mcp(pi-hub_pi-hub/*)` — предупреждение.
- deviated: `cli.test.ts` запускает CLI с PATH без клиентских CLI машины (`node` — ссылкой во временной папке): финальный `doctor` больше не вызывает настоящие `agy`/`zcode` (было ≈5 с и тайм-аут теста). Шаг к TD-002.
- проверено: собранный во временную папку плагин проходит `agy plugin validate --strict` (skills 3, rules 1, hooks 1, mcpServers 1). Установка на машину автора — с его согласия.
- замечание: `mcp-e2e.test.ts` «hook … stays fast (FR-110)» падает при загрузке машины (load ≈30, сторонний `rustc`) — 104–206 мс против 100; падает так же на HEAD, к фазе не относится.

### Phase 5: Приёмка, модели клиентов, документы (estimate: 8 h)
- [ ] Ручной сценарий спеки 1 в `zcode` и ZCode.app (из Dock), сценарий 2 в `agy` и Antigravity IDE (из Dock, два окна с разными проектами), сценарий 3 (`doctor` при отсутствующем плагине, старой версии, остановленном хабе)
- [ ] Stop в Antigravity IDE и тексты запросов разрешений в приложениях (ADR-0015, сноски 1–2)
- [ ] Сценарий «вопрос воркера → `send` → `done` → слияние» 3 раза из 3 на модели клиента по умолчанию; правки `plugins/_shared` под Gemini и GLM, пересборка (FR-C19)
- [ ] Удалённый хаб: один прогон каждого клиента с `transport.remote: ssh://build-box` (FR-C11)
- [ ] README плагинов (FR-C12), ADR-0010 дополнение, README проекта, бриф: этап 4а ✅ (бриф — после ручной приёмки в приложениях)
- [x] `pnpm probe:client` повторно на итоговых версиях → `config/clients-tested.json` (версии не менялись с фазы 0: `agy` 1.5.22, `zcode` 3.18.2-47 — повтор не нужен)
- **Independent check:** чек-лист сценариев спеки пройден, результаты записаны в ретроспективу плана.
- сделано: сценарий 3 спеки закрыт тестами `client-plugins.test.ts` и `mcp-e2e.test.ts` (FR-110 проходит при обычной загрузке машины).
- сделано: без окна, во временном репозитории, `zcode -p` и `agy -p`: при `off` видны только `architect_mode` (ZCode) или `Tool status disabled` (Antigravity); хаб пишет `client = zcode` / `client = antigravity`; инструменты Antigravity вызываются без подтверждения благодаря правилу.
- сделано: полный путь «`architect_mode on` → `start` → вопрос воркера → `send` → `done` → слияние» на моделях клиентов по умолчанию в CLI: ZCode 3 из 3 (`t_0017`, `t_0019`, `t_0021`), Antigravity 3 из 3 (`t_0018`, `t_0020`, `t_0022`); во втором прогоне `agy` путь pi-hub дошёл до `done` и слияния, после чего ход оборвала сетевая ошибка Google (DNS) — вне pi-hub. Правки `plugins/_shared` не понадобились. Приложения и IDE — ручная приёмка автора.
- наблюдение: `zcode -p` поднимает два MCP-сервера, и оба проходят `initialize` — у хаба две сессии одного хода (как «3 server processes: 2» в пробе). Путь не ломает: хук-сокет общий (`hook_share`).
- deviated: политика версии Pi (вне спеки, по решению автора 2026-12-02): хаб работает с установленной Pi; другая MINOR/patch — `!` в `doctor` с подсказкой `pi.version: <версия>`, другая MAJOR — `✗`. ADR-0011 и `stack.md` дополнены, README — «Pi 1.x».
- отложено: удалённый хаб (FR-C11) — по решению автора, пока нет задач на build-box.

**Итого:** ≈ 35 h.

## Traceability: Requirements → Tasks

| Requirement | Phase | Tasks |
|-------------|-------|-------|
| FR-C01 ✅ | 1 | `CLIENT_KINDS`, `z.enum`, `PROTOCOL_VERSION 1.1.0`, `clients` в конфиге |
| FR-C02 ✅ | 1 | Отказ «update the hub» в `unix-server.ts` |
| FR-C03 ✅ | 1, 0 | `CLIENT_DEFAULTS`; потолок `wait` по таймауту из ADR-0015 |
| FR-C04 ✅ | 3 | `plugins/zcode` |
| FR-C05 ✅ | 4 | `plugins/antigravity` |
| FR-C06 | 0, 3, 4, 5 | Проба хука; хуки плагинов; ручная приёмка трёх путей |
| FR-C07 | 0, 5 | PID-цепочки в пробе; приёмка в CLI и приложении |
| FR-C08 🔶 | 1, 3, 4 | `status.repo`; предупреждение `doctor` о сессии без проекта |
| FR-C09 | 3, 4 | `detect`, `installPlugin`, флаги `init` |
| FR-C10 | 3, 4 | `clientPluginChecks` |
| FR-C11 | 5 | Прогон с удалённым хабом |
| FR-C12 | 5 | README плагинов |
| FR-C13 ✅ | 0, 1 | Проба `list_changed`; умолчание `tool_list` |
| FR-C14 | 3, 4, 5 | `render` с абсолютными путями; проверка из Dock |
| FR-C15 | 0, 3, 4 | Разовые шаги в ADR-0015; разрешения в плагинах; `doctor` |
| FR-C16 🔶 | 2, 3 | `check-plugin-versions.mjs`; hash в `.pi-hub-build` |
| FR-C17 🔶 | 1, 5 | `status` без `repo`; приёмка с двумя окнами |
| FR-C18 🔶 | 0, 3 | `probe-client.ts`, `clients-tested.json`, `⚠` в `doctor` |
| FR-C19 | 5 | Прогоны 3/3, правки `_shared` |
| FR-C20 ✅ | 2 | `plugins/_shared`, `build-plugins.mjs --check` |

## Complexity & principle deviations

| Deviation | Principle / simpler alternative | Why justified |
|-----------|--------------------------------|---------------|
| `init` собирает плагин с абсолютными путями в `~/.pi-hub/plugins/<клиент>` | Статический плагин из репозитория, как у Claude Code | Приложения из Dock не видят PATH из shell, а шебанг shim — `env node`. Login shell ломает бюджет хука 100 мс (PD-C01) |
| Шаг сборки текстов `build-plugins.mjs` | Ручные копии текстов в каждом плагине | Четыре клиента — четыре копии скила; без сборки правила расходятся (D-C11) |

## Risks and mitigations

| Risk | Likelihood | Impact | Mitigation |
|------|------------|--------|------------|
| Хук конца хода Antigravity не продолжает ход | Medium | High | Фаза 0 первой; поиск другого события; иначе клиент не выпускается (D-C03), ZCode идёт отдельно |
| Stop ZCode не срабатывает в приложении или в CLI | Low | High | Проба на 3.18.2 в обоих вариантах; `clients-tested.json`, `⚠` в `doctor` после обновлений |
| `node` переехал (nvm, brew) — плагин указывает на старый путь | Medium | Medium | `doctor` → `✗ … pi-hub init`; `init` идемпотентен |
| Формат `list --json` клиентов меняется | Medium | Low | Разбор с `⚠` при неизвестном формате; фикстуры в тестах |
| Модель клиента не следует скилу | Medium | High | Прогон 3/3 в фазе 5, правки `_shared` |
| Headless-прогон пробы тратит лимиты клиента | High | Low | Короткий промпт, один прогон на клиента; приложение — вручную |

## Dependencies

### Packages / Libraries
- Новых нет: `@modelcontextprotocol/sdk` (тестовый MCP-сервер пробы), `zod`, `vitest` уже в проекте.

### Related tasks
- T-023 (этап 4) — ручные проверки автора не блокируют работу, но протокол 1.1.0 строится поверх 1.0 этапа 4.
- T-024 — спека этого мини-этапа.

## Deferred questions

| Question | Why deferred | When the answer is needed | Who decides |
|----------|--------------|---------------------------|-------------|

## Plan decisions

| # | Question | Decision | Date |
|---|----------|----------|------|
| PD-C01 | Как плагин в приложении из Dock находит `pi-hub-shim` (FR-C14) | `pi-hub init` собирает плагин из шаблона в `~/.pi-hub/plugins/<клиент>` с абсолютными путями к `node` (`process.execPath`) и `packages/shim/dist/index.js`, ставит оттуда. Хук укладывается в 100 мс; после переезда `node` нужен повторный `init`, `doctor` это ловит | 2026-12-02 |
| PD-C02 | Проект сессии без папки проекта и при одном MCP-процессе на приложение (FR-C08, FR-C17) | Неявной привязки нет; `status` получает необязательный `repo`, проект каждого вызова — из `repo`. Спека обновлена (D-C12) | 2026-12-02 |
| PD-C03 | Где хранить единый список клиентов | `CLIENT_KINDS` в `packages/protocol/src/status.ts`; все `z.enum` и `CLIENT_DEFAULTS` строятся из него, чтобы новый клиент добавлялся в одном месте | 2026-12-02 |
| PD-C04 | Как `doctor` узнаёт, что плагин устарел (FR-C16) | `render` пишет `.pi-hub-build` (версия, hash шаблона, пути); `doctor` сравнивает hash с текущим шаблоном. CI отдельно требует повышения `version` при изменении файлов плагина | 2026-12-02 |
| PD-C05 | Команды в Antigravity | Скилы `/architect`, `/workers`, `/connect` в плагине: у плагина Antigravity нет отдельного каталога команд, скилы вызываются по `/<имя>`. Уточняется фазой 0 | 2026-12-02 |
| PD-C07 | Установка в ZCode (фаза 0) | Только из маркетплейса: `init` собирает локальный маркетплейс `~/.pi-hub/plugins` (`pi-hub-local`), `zcode plugins marketplace add` + `install pi-hub@pi-hub-local` (ADR-0015) | 2026-12-02 |
| PD-C08 | Формат ответа хука (фаза 0) | `formatHookReply(client)`: Antigravity — `{"decision":"continue","reason"}`, остальные — `block`. `continuationActive` не используем: во втором Stop он пришёл `false` (ADR-0015) | 2026-12-02 |
| PD-C09 | Общий родитель shim в приложениях (фаза 0) | Ключ проекта в имени сокета, где он известен (ZCode); хаб разрешает неоднозначность по проекту `cwd` хука и открытому вопросу (Antigravity: сервер без проекта) (ADR-0015, п. 5) | 2026-12-02 |
| PD-C10 | Список инструментов (фаза 0) | `dynamic` для обоих: `list_changed` работает в CLI и приложениях | 2026-12-02 |
| PD-C11 | Разовые шаги клиентов (фаза 0) | `init` пишет только ключи pi-hub с копией `.bak`: включение плагина в `~/.zcode/cli/config.json` (ZCode.app читает его, CLI пишет в `setting.json`), правило `mcp(pi-hub_pi-hub/*)` в `~/.gemini/antigravity-cli/settings.json`. Спека: D-C13 | 2026-12-02 |
| PD-C12 | Лишние процессы MCP у ZCode (фаза 0) | Shim не регистрирует сессию в хабе до `initialize` | 2026-12-02 |
| PD-C13 | Проверенные версии (фаза 0) | `doctor` сравнивает версию клиента с `clients-tested.json` по `major.minor`: `agy` обновляется сам (1.5.21 → 1.5.22 за час) | 2026-12-02 |
| PD-C06 | Проверки фазы 0 | Скрипт `scripts/probe-client.ts` с тестовым MCP-сервером и хуком; CLI — headless, приложение — по инструкции; результат в `config/clients-tested.json`, который читает `doctor` | 2026-12-02 |

## Tech Debt

| # | Description | Phase | Priority |
|---|-------------|-------|----------|
| TD-002 | Тест, запускающий `pi-hub init`, должен передавать `--no-zcode` (и `--no-antigravity` с фазы 4), иначе трогает клиентов машины. Надёжнее — переменная окружения, отключающая клиентские плагины во всех тестах | 3 | Medium |
| TD-001 | Shim до 1.1 принимает `hook_share` нового shim за запрос хука: если у него в этот момент есть непоказанный вопрос, вопрос помечается показанным, хотя старшему не дошёл (остаётся строка «ожидают ответа»). Бывает только при обновлении, когда старый и новый shim одного агента и проекта живы одновременно | 1 | Low |
