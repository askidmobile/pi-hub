# Plan: Этап 4 — многосессионность и удалённая работа

**Date:** 2026-11-28
**Status:** 🔄 Implementing
**Priority:** P1
**Specification:** [docs/specs/2026-11-28-stage-4-multisession-remote.md](../specs/2026-11-28-stage-4-multisession-remote.md)

## Goal

Несколько сессий Claude Code и Codex работают в одном или разных проектах одновременно: видят общую доску задач проекта, соблюдают общие квоты и забирают задачи отключённых сессий через `adopt`. Сессия переживает перезапуск хаба и обрыв ssh. Хаб с воркерами может работать на build-box: локальный shim подключается к нему через ssh, а хук Stop отвечает за 100 мс через локальный shim.

## Current state

- **Транспорт.** `packages/hub/src/transport/unix-server.ts`:
  - первая строка соединения — `hello` или `hook_query`;
  - после `hello_ack` сокет несёт строки MCP JSON-RPC без изменений;
  - `socket-transport.ts` оборачивает сокет в `StdioServerTransport`.
- **Демон.** `daemon.ts` на каждый `hello` создаёт сессию (`SessionRegistry.connect`) и отдельный `McpServer` (`createSessionServer`). Множество `connected` хранит id подключённых сессий. При закрытии сокета сессия просто удаляется из `connected`.
- **Сессии.** `sessions/session-registry.ts` создаёт новую строку `senior_sessions` на каждое подключение. Токена нет, поэтому восстановить сессию после обрыва нельзя.
- **Хук.** `sessions/hook-resolver.ts` и `hook-service.ts`: хаб ищет сессию по предкам процесса хука на своей машине и решает, блокировать ли ход (вопрос показывается один раз). Shim (`packages/shim/src/hook.ts`) спрашивает хаб через `hook_query`.
- **Shim.** `packages/shim/src/mcp.ts`:
  - подключается к сокету, при неудаче запускает демон;
  - передаёт `hello` с клиентом, PID родителя, своим PID и `cwd` (или `PI_HUB_PROJECT_DIR`);
  - дальше работает прозрачной трубой (ADR-0002). При обрыве не переподключается.
- **Задачи.** `tasks/task-service.ts`:
  - `status`, `wait`, `result`, `send`, `cancel` проверяют `owner_session_id`, чужую задачу отклоняют;
  - `pump()` соблюдает только `max_workers_hub`;
  - подвал `pendingQuestions` (`facade/mcp-facade.ts`, `pendingLine`) показывает только вопросы своих задач.
- **Проверки качества.** `quality/quality-gate.ts`: блокировка `GitLock` на проект.
- **Worktree.** `workspaces/workspace-manager.ts` `create()` берёт ветку от локальной `base_branch` клона, без `fetch`. `isMergedInto` уже есть.
- **Статусы.** `packages/protocol/src/status.ts`: переходы в `orphaned` и из него объявлены, но хаб их не использует.
- **Уведомления.** `notify/` — только README.
- **Протокол.** `packages/protocol/src/version.ts`: `PROTOCOL_VERSION = "0.2.0"`. `isCompatible` — по major.
- **Конфиг.** `config/schema.ts`:
  - `limits.max_workers_project/session` объявлены, но не действуют;
  - `orphan_after_minutes`, `notify_user_after_minutes` объявлены;
  - `transport.http` объявлен; `transport.remote` нет.
- **CLI.** `cli/status.ts` открывает базу только на чтение. `cli/init.ts`, `cli/doctor.ts`.
- **Плагины.** `plugins/claude-code/commands/workers.md`, `plugins/codex/prompts/workers.md`, скилы обоих клиентов.
- **ssh на машине автора выключен** (Remote Login): `ssh localhost` — `Connection refused`.

## Solution architecture

```mermaid
graph TD
    subgraph "Машина старшего"
      AG[Claude Code / Codex] -- stdio MCP --> LS[локальный shim]
      AG -- хук Stop --> HK[shim hook stop]
      HK -- run/agent-PID.sock --> LS
      LS -- "unix-сокет (локальный хаб)" --> HUB
      LS -- "ssh host remote_command (удалённый хаб)" --> RS[shim --relay на build-box]
    end
    RS -- unix-сокет --> HUB
    subgraph "Хаб (локально или build-box)"
      HUB[transport: hello, resume по токену] --> SS[SessionHost: сессия, McpServer, сменный транспорт]
      SS --> F[MCP-фасад: start…send, adopt, доска, подвал]
      SS -- "уведомление pi-hub/hook_state" --> LS
      F --> TS[TaskService]
      TS --> SCH[Планировщик: hub, project, session, по кругу]
      TS --> OWN[Владение: отключение 60 с, adopt, сироты]
      OWN --> NT[notify: ОС, notify.log, подвал]
      TS --> WR[WorkerRun]
      WR --> QG[Проверка: блокировка project или machine]
      WR --> OV[Пересечение файлов]
      WR -- "done, удалённая сессия" --> PUSH[git push origin]
      TS --> WM[WorkspaceManager: fetch, база с ноутбука]
      TS --> DB[(SQLite: 006)]
    end
```

**Поток сессии.**
1. Shim шлёт `hello` с токеном (если он есть), `origin` и `local_head`.
2. Хаб отвечает `hello_ack {senior_session_id, token, resumed}`.
3. Сессия живёт в `SessionHost` дольше одного соединения. При обрыве хаб держит её 60 с и копит исходящие строки MCP. Переподключение с тем же токеном подставляет новый сокет в тот же `McpServer`.
4. Если хаб перезапустился, `McpServer` новый: он отвечает и без `initialize` (PD-407). Shim только отвечает клиенту ошибкой на запросы, которые были в полёте.

## Solution

### Protocol (`packages/protocol/src`)

#### Files:
- [ ] `version.ts` — `PROTOCOL_VERSION = "1.0.0"`: в `hello` новые поля, в потоке хаб → shim появляется уведомление `pi-hub/hook_state`, хук теперь идёт через shim. `isCompatible` сравнивает по major, поэтому shim 0.x и хаб 1.x получают понятный отказ.
- [ ] `hello.ts` (или где лежит `HelloSchema`) — `token?`, `origin?`, `local_head? {branch, commit}`, `relay?: boolean`. `hello_ack` — `token`, `resumed`.
- [ ] `tools.ts` — `adopt` в `DELEGATION_TOOLS` и `TOOL_DESCRIPTIONS` (одна фраза); схема `AdoptInput {task_id}`. Ответ `status` дополняется полем `project: TaskBoardRow[]`.
- [ ] `envelope.ts` — `TaskBoardRow {task_id, client, status, text, owner: "mine"|"other"|"disconnected", queue_reason?}`; предупреждения о пересечении и отправке ветки — строки в `warnings`.
- [ ] `hook-state.ts` (новый) — уведомление `pi-hub/hook_state {block, reason?, question_ids[]}` и сообщение `hook_shown {question_ids}` от shim к хабу.

### Hub (`packages/hub/src`)

#### Files:
- [ ] `storage/migrations/006_multisession.sql` — изменения схемы (ниже).
- [ ] `storage/repos.ts`:
  - сессии: `setSessionToken(hash)`, `sessionByTokenHash`, `markDisconnected(at|null)`, `connectedSessionsForProject`;
  - задачи: `setOwner(taskId, sessionId, from)` (атомарно: `UPDATE … WHERE owner_session_id = ?`), `setQueueReason`, `setPushedRemote`, `boardForProject(projectId)`;
  - уведомления: `notificationSent(taskId, kind)`, `recordNotification`.
- [ ] `config/schema.ts`:
  - `limits.build_lock: project|machine` (по умолчанию `project`);
  - `transport.remote?: string` (`ssh://host[:port]`), `transport.remote_command?: string`;
  - `limits.disconnect_grace_seconds` (60).
  - В `ProjectConfig` — `overlap_ignore: string[]`.
- [ ] `sessions/session-host.ts` (новый) — `SessionHost`: сессия, её `McpServer` и `SwappableTransport` (сменный сокет и буфер исходящих строк на время обрыва, до 1 МБ). Таймер отключения: через `disconnect_grace_seconds` вызывается `onDisconnected`. Метод `attach(socket)` при переподключении.
- [ ] `transport/swappable-transport.ts` (новый) — `Transport` MCP SDK поверх меняющегося сокета. Читает строки и пишет в текущий сокет, а без сокета копит в буфер.
- [ ] `sessions/session-registry.ts`:
  - `connect(hello)`: есть токен и найдена сессия → `resumed`; иначе новая сессия и новый токен. В базе хранится только `sha256` токена.
  - Проект: при `relay` и `origin` — `matchProjectByOrigin`; иначе `git rev-parse` по `cwd`, как раньше.
  - PID агента больше не используется для восстановления.
- [ ] `sessions/origin.ts` (новый) — `normalizeRemote(url) → host/path` (без схемы, пользователя, порта ssh, `.git`, в нижнем регистре хоста) и `matchProjectByOrigin(origin, allowed_repos)`:
  - ровно один клон — его;
  - ни одного — `NoProjectForOrigin`;
  - несколько — `AmbiguousOrigin` со списком.
- [ ] `daemon.ts`:
  - карта `token → SessionHost`; `hello` с токеном подключает сокет к существующему хосту;
  - `connected` берётся из `SessionHost`;
  - при закрытии сокета запускается таймер отключения, а не мгновенное удаление.
- [ ] `sessions/ownership.ts` (новый) — `Ownership`:
  - `onDisconnected(session)` пишет `disconnected_at`;
  - `onReconnected` снимает отметку;
  - `adopt(sessionId, taskId)`: проверки проекта и владельца, атомарная смена владельца, `orphaned → прежний статус` (переход по сохранённому `status_before_orphan`);
  - `sweepOrphans(now)`: раз в минуту и при старте; задачи в `needs_input` или `interrupted`, у которых владелец отключён дольше `orphan_after_minutes`, получают `orphaned` и уведомление.
- [ ] `notify/notifier.ts` (новый) — `Notifier.send(kind, task)`:
  - запись в `logs/notify.log`;
  - системное уведомление: macOS — `osascript -e 'display notification …'` (текст как аргумент, без оболочки); Linux — `notify-send`, если есть в PATH и задан `DISPLAY` или `WAYLAND_DISPLAY`;
  - строка в подвал подключённых сессий проекта;
  - повтор подавляется таблицей `notifications`.

  Ещё одно событие — «вопрос ждёт дольше `notify_user_after_minutes`».
- [ ] `tasks/task-service.ts`:
  - `status(sessionId)` возвращает свои задачи и `project` (доска);
  - `boardLine(sessionId)` — строка «в проекте уже идут: …» для `start`;
  - `result` разрешён для задач проекта, `wait`/`send`/`cancel` — только владельцу (текст отказа с `adopt`);
  - `adopt` вызывает `Ownership`;
  - `pendingQuestions` — только свои;
  - `ownerlessLine(sessionId)` — подвал «задачи без владельца», не чаще раза в 10 мин на сессию;
  - планировщик (ниже).
- [ ] `tasks/scheduler.ts` (новый) — `pickNext(queued, running, limits) → {task} | {reason}`:
  - выбирает сессию с наименьшим числом работающих задач, у неё — самую старую задачу, которая не упирается в лимиты проекта и сессии;
  - для оставшихся в очереди — `queue_reason`.
- [ ] `quality/quality-gate.ts` — ключ блокировки: `projectId` или `"machine"` по `limits.build_lock`; проверка базы использует ту же блокировку.
- [ ] `tasks/overlap.ts` (новый) — `overlaps(task, others, ignore)`:
  - `git diff --name-only base...branch` для задачи и для активных и неслитых задач проекта (`isMergedInto`);
  - lock-файлы и `overlap_ignore` исключаются;
  - до 5 путей на задачу;
  - вызывается из `WorkerRun` после итоговой проверки.
- [ ] `workspaces/workspace-manager.ts`:
  - `create()` для удалённой сессии сначала делает `git fetch origin`;
  - база — `local_head.commit`, если `base_branch` совпадает с `local_head.branch`, иначе `origin/<base_branch>`;
  - коммита нет после fetch — `BaseNotPushed`.
- [ ] `workspaces/git.ts` — `fetch`, `hasCommit`, `pushBranch(repo, branch)` с таймаутом 60 с и окружением без ключей провайдеров.
- [ ] `tasks/worker-runner.ts`:
  - при `done` у задачи удалённой сессии — `pushBranch`, результат пишется в `pushed_remote`, ошибка идёт предупреждением;
  - пересечения файлов — после проверки;
  - открытый вопрос и смена владельца → обновление `hook_state` у владельца.
- [ ] `sessions/hook-service.ts`:
  - `stateFor(sessionId)` считает решение заранее; хост шлёт его shim уведомлением при каждом изменении (вопрос открыт или закрыт, задача забрана, режим сменился);
  - `markShown(question_ids)` по сообщению `hook_shown`;
  - `hook_query` к сокету хаба остаётся запасным путём.
- [ ] `facade/mcp-facade.ts` — инструмент `adopt`; доска в `status`; строка доски в `start`; подвал «задачи без владельца» и строки уведомлений рядом с `pendingLine` (всё вместе ≤ 600 байт).
- [ ] `cli/status.ts`:
  - столбцы «клиент», «владелец» (`отключён N мин`, `orphaned`) и причина очереди;
  - при `transport.remote` — `ssh host remote_command status` и показ его вывода.
- [ ] `cli/init.ts` и `cli/main.ts` — `init --remote <host> [--remote-command <path>]`:
  - пишет `transport.remote/remote_command` и `~/.pi-hub/shim.json`;
  - проверяет ssh (`BatchMode`), `remote_command --version` и версию протокола, затем запускает `ssh host remote_command doctor --json` (команда doctor на build-box через shim, в окружении демона).
- [ ] `cli/doctor.ts`:
  - удалённый хаб: ssh, время ответа, версия и сводка `doctor` с build-box;
  - локально — `build_lock`.

### Shim (`packages/shim/src`)

#### Files:
- [ ] `mcp.ts` → `session.ts` (новый) и тонкий `mcp.ts`:
  - **переподключение:** при обрыве повторы с паузой 0,5 → 1 → 2 → 5 с (до 15 с на ответ клиенту) с тем же токеном;
  - **запросы в полёте:** shim держит множество id запросов без ответа; если хаб перезапустился, отвечает клиенту на каждый ошибкой JSON-RPC «хаб перезапустился, повторите вызов»;
  - **очередь:** строки клиента во время обрыва копятся (до 1 МБ) и уходят после переподключения;
  - **уведомления хаба:** `pi-hub/hook_state` из потока хаб → клиент shim забирает себе и клиенту не пересылает.
- [ ] `local-socket.ts` (новый) — сокет `~/.pi-hub/run/<agent-pid>.sock` (0600, `agent-pid` — PID родителя shim). На запрос хука отвечает текущим `hook_state` и шлёт хабу `hook_shown`. Удаляется при выходе.
- [ ] `hook.ts`:
  - идёт по предкам своего процесса (`ps -o ppid=`, не больше 6 шагов) до первого `run/<pid>.sock`;
  - нет сокета → запасной `hook_query` к хабу (локальный режим, как раньше), нет хаба → пропуск;
  - бюджет 100 мс.
- [ ] `remote.ts` (новый):
  - читает `~/.pi-hub/shim.json {remote, remote_command}`;
  - `origin` — `git remote get-url origin` в `cwd`, `local_head` — `git rev-parse --abbrev-ref HEAD` и `HEAD`;
  - запускает `ssh -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 host remote_command --relay`; поля `hello` передаются первой строкой, а не в аргументах команды;
  - для тестов команду ssh можно заменить через `PI_HUB_SSH`.
- [ ] `index.ts` — режим `--relay` (на build-box): читает `hello` из stdin, подключается к локальному сокету хаба (с автозапуском демона) и дальше работает трубой. Отдельной логики нет.
- [ ] `paths.ts` — `runDir`, `shimConfig`.

### Pi-extension, fake-worker

- [ ] Изменений нет. Сценарии `fake/question`, `fake/slow`, `fake/success` покрывают доску, `adopt`, сирот и квоты.

### Plugins

- [ ] `plugins/claude-code/commands/workers.md` — `/workers adopt <id>`, доска.
- [ ] `plugins/codex/prompts/workers.md` — то же для Codex.
- [ ] `plugins/claude-code/skills/architect/SKILL.md`, `plugins/codex/skills/architect/SKILL.md` — FR-330: смотреть доску перед `start`, не ставить дубль, при пересечении — `result` соседа; `adopt` по подвалу.

### Docs

- [ ] `docs/adr/0014-sessions-and-remote-hub.md` (новый) — токен сессии и сменный транспорт, доска и `adopt`, хук через локальный shim, удалённый хаб через ssh (relay).
- [ ] `docs/adr/0007-senior-session-identity.md` — дополнение: токен вместо PID для восстановления.
- [ ] `docs/adr/0002-shim-as-transparent-pipe.md` — дополнение: shim переподключается, держит id запросов в полёте, принимает уведомление `hook_state`; бизнес-логики нет.
- [ ] `docs/architecture/task-lifecycle.md` — владение, `orphaned`, `adopt`, квоты.
- [ ] `config/hub.example.yaml`, `README.md` — `build_lock`, `transport.remote`, `init --remote`.

#### API / Commands:

| Инструмент / команда | Вход | Выход | Описание |
|---|---|---|---|
| MCP `status` | — | свои задачи + `project: TaskBoardRow[]` | Доска проекта (FR-301) |
| MCP `start` | как раньше | + строка «в проекте уже идут: …» | FR-301 |
| MCP `adopt` | `{task_id}` | строка «t_… теперь ваша …» + вопрос, если открыт | FR-304 |
| MCP `result` | `{task_id}` | конверт | Разрешён для задач проекта (FR-302) |
| shim ↔ хаб `hello` | `+token?, origin?, local_head?, relay?` | `hello_ack +token, resumed` | FR-308, FR-311, FR-312 |
| хаб → shim | `notifications/pi-hub/hook_state` | — | FR-309 |
| shim → хаб | `{type: "hook_shown", question_ids}` (строка вне JSON-RPC) | — | FR-309 |
| хук → локальный shim | `run/<pid>.sock`: `{type:"hook_query"}` | `{block, reason?}` | FR-309 |
| CLI | `pi-hub init --remote host [--remote-command p]` | проверки | FR-323 |
| CLI | `pi-hub-shim --relay` | — | конец ssh на build-box |

#### Data structures (pseudocode):

```pseudo
Hello (1.0) {
  type: "hello", protocol_version, client, parent_pid, pid, cwd,
  token?: string,                 // повторное подключение
  relay?: true,                   // пришёл через ssh
  origin?: string,                // remote git проекта на машине старшего
  local_head?: { branch, commit } // для FR-312
}
HelloAck { senior_session_id, mode, token, resumed: boolean }

HookState { block: boolean, reason?: string, question_ids: number[] }

TaskBoardRow { task_id, client, status, text(≤80), owner: mine|other|disconnected, queue_reason? }

SchedulerDecision = { start: task_id } | { wait: task_id, reason: "лимит хаба 4/4" | "лимит проекта 2/2" | "лимит сессии 2/2" }
```

#### Data schema (migration 006):

```pseudo
ALTER TABLE senior_sessions ADD token_hash TEXT;            -- sha256, уникальный
ALTER TABLE senior_sessions ADD disconnected_at TEXT;       -- NULL = подключена или в пределах 60 с
ALTER TABLE senior_sessions ADD relay INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX senior_sessions_token_idx ON senior_sessions(token_hash);

ALTER TABLE tasks ADD adopted_from_session_id TEXT;
ALTER TABLE tasks ADD adopted_at TEXT;
ALTER TABLE tasks ADD status_before_orphan TEXT;            -- needs_input | interrupted
ALTER TABLE tasks ADD queue_reason TEXT;
ALTER TABLE tasks ADD pushed_remote TEXT;

CREATE TABLE notifications (
  task_id TEXT NOT NULL REFERENCES tasks(id),
  kind TEXT NOT NULL,            -- orphaned | question_waiting
  sent_at TEXT NOT NULL,
  PRIMARY KEY (task_id, kind)
);
```

После миграции у всех старых сессий `disconnected_at` = время миграции: соединений к ним уже нет, и их задачи доступны для `adopt`.

## Implementation phases

### Phase 0: Проверка допущений (estimate: 2 h)
- [x] Новый `McpServer` (MCP SDK) на свежем транспорте: принимает ли `tools/call` без `initialize`. Если да — проигрывать `initialize` в shim не нужно → итог в PD.
- [x] `StdioServerTransport` или свой `Transport`: можно ли сменить сокет под живым `McpServer`, не теряя запросы. Прототип в тесте → PD.
- [x] Путь хук → shim: время обхода предков `ps -o ppid=` от процесса хука до `run/<agent-pid>.sock` у Claude Code и Codex (`claude → sh → shim hook`, `codex → sh → …`), 20 замеров, 95-й перцентиль ≤ 60 мс → PD.
- [x] Нормализация remote: собрать варианты адресов (`git@host:a/b.git`, `ssh://git@host:22/a/b`, `https://host/a/b.git`, `https://user@host/a/b`) → фикстуры теста.
- deviated: замер хука — на модели дерева процессов (агент → `sh -c` → `node` хука) с локальным сокетом, а не в живых Claude Code и Codex: дерево их хуков уже проверено на этапах 2–3 (PD-107, PD-211). Живой замер — в фазе 5 тестами хука и в ручном прогоне фазы 7.
- deviated: фикстуры — `packages/hub/test/fixtures/remote-urls.json`: 3 группы одинаковых адресов (GitHub в 11 формах, включая адрес с паролем в URL; GitLab с подгруппами и портом ssh; локальный bare-репозиторий для тестов), пары разных адресов и строки, которых не должно быть в ключе.
- **Independent check:** решения PD-401… записаны в плане.

### Phase 1: Данные, протокол, конфиг (estimate: 4 h)
- [x] Миграция `006_multisession.sql` и методы `repos.ts` → `storage/*`
- [x] [P] Протокол 1.0: `hello`/`hello_ack`, `adopt`, `TaskBoardRow`, `hook_state` → `packages/protocol/src/*`
- [x] [P] Конфиг: `build_lock`, `transport.remote/remote_command`, `disconnect_grace_seconds`, `overlap_ignore` → `config/schema.ts`
- [x] `sessions/origin.ts`: нормализация и сопоставление по remote
- [x] Тесты: миграция на БД этапа 3 (старые сессии отключены), нормализация remote, несовместимая версия протокола → понятный отказ
- **Independent check:** `pnpm test`, `pnpm typecheck` зелёные.
- deviated: отдельных `setQueueReason`, `setPushedRemote` нет — эти поля меняет `updateTask` (добавлены в разрешённые). `connectedSessionsForProject` не нужен: живое соединение хаб знает в памяти (фаза 2), а `boardForProject` отдаёт задачи проекта вместе с клиентом и `disconnected_at` владельца. Вместо пары `notificationSent`/`recordNotification` — один атомарный `claimNotification`. Владельца меняет только `setOwner` (`owner_session_id`, `adopted_*` нельзя изменить через `updateTask`).
- deviated: `adopt` объявлен в протоколе (`DELEGATION_TOOLS`, описание), а регистрируется в фасаде в фазе 3 вместе с логикой. Пока инструмент не виден клиентам, тест списка инструментов не меняется.
- deviated: `overlap_ignore` в `.pi-hub.toml` необязательный, без значения по умолчанию: иначе каждый, кто собирает `ProjectConfig` в коде и тестах, должен его указывать. Потребитель (фаза 4) берёт `?? []`.
- deviated: по PD-410 remote проекта хранится в базе без пароля (`redactRemote` в `SessionRegistry.connect`). В `hello_reject` добавлены причины `bad_hello`, `no_project_for_origin`, `ambiguous_origin`. Тест хука этапа 2 брал версию протокола строкой `"0.2.0"` — теперь берёт `PROTOCOL_VERSION`.

### Phase 2: Сессия переживает обрыв (estimate: 8 h)
- [x] `SwappableTransport` и `SessionHost`; `daemon.ts` — карта хостов, таймер отключения (FR-311, FR-303)
- [x] `SessionRegistry.connect`: токен, `resumed`, хеш в базе; PID не восстанавливает сессию
- [x] Shim `session.ts`: переподключение с токеном, очередь строк, ошибки на запросы в полёте после перезапуска хаба (`initialize` не проигрывается, PD-407)
- [x] Тесты:
  - обрыв сокета при живом хабе: долгий `wait` получает ответ после переподключения;
  - перезапуск хаба: та же сессия по токену, задача и вопрос у неё, запрос в полёте — ошибка, следующий вызов работает;
  - без переподключения 60 с — «владелец отключён»;
  - новый shim с тем же PID без токена — новая сессия.
- **Independent check:** интеграционные тесты переподключения на фейковом воркере зелёные.
- deviated: тест нашёл потерю строки: запрос, записанный shim в уже умирающий сокет, хаб не получал, а клиент ждал бы ответа вечно. Добавлено (PD-411): `hello_ack.hub_instance` и `seen_ids` — id запросов, которые хаб получил и ещё не отдал. Если хаб тот же, shim заново отправляет свои запросы без ответа, которых нет в `seen_ids`. Если хаб другой (перезапуск) — отвечает на них ошибкой «хаб перезапустился».
- deviated: при штатной остановке хаб сам отвечает на `wait` в полёте (сервис закрывает ожидания), поэтому ошибку «хаб перезапустился» сквозной тест не видит; она проверена модульно (`packages/shim/test/session.test.ts`), а сквозной тест проверяет, что вызов не висит и следующий работает. Добавлен сквозной тест с открытым вопросом: после перезапуска вопрос по-прежнему у той же сессии.
- deviated: после перезапуска хаба сессии, у которых `disconnected_at` пуст, получают таймер ожидания без хоста: их shim может вернуться (`startupGrace` в `daemon.ts`). `DaemonHandle.hosts` открыт для тестов. `close()` закрывает хосты и тем самым сокеты shim: остановка демона больше не ждёт живых клиентов (часть TD-202 / T-019).
- deviated: `transport/socket-transport.ts` удалён — его заменил `SwappableTransport`. Shim — 567 строк вместе с `hook.ts` и заглушкой; новая логика — `session.ts` (~200 строк), бизнес-решений в нём нет.

### Phase 3: Доска, права, adopt, сироты (estimate: 7 h)
- [x] Доска в `status`, строка в `start`, права на чужую задачу (FR-301, FR-302) → `task-service.ts`, `mcp-facade.ts`
- [x] `Ownership`: отключение, `adopt` (атомарный), `orphaned` по таймауту и возврат (FR-303, FR-304, FR-306) → `sessions/ownership.ts`
- [x] Подвал «задачи без владельца» (FR-305)
- [x] `Notifier`: лог, ОС, подвал; «вопрос ждёт дольше N мин» (FR-322) → `notify/notifier.ts`
- [x] Тесты:
  - доска двух сессий в одном проекте и невидимость задач другого проекта;
  - строка `start` ≤ 300 байт и «и ещё N»;
  - отказы `send`/`cancel`/`wait` с подсказкой и разрешённый `result`;
  - `adopt` с открытым вопросом (вопрос доходит через `wait`, подвал и состояние хука новой сессии);
  - одновременный `adopt` и `adopt` у подключённого владельца;
  - `orphaned` и возврат;
  - уведомление один раз (ОС подменена в тесте).
- **Independent check:** сценарии 1 и 2 спецификации (кроме пересечения файлов) зелёные в интеграционных тестах.
- deviated: доска и строки собираются чистыми функциями в `tasks/board.ts`. На доске — активные задачи других сессий проекта и законченные за последние 24 ч задачи отключённых владельцев. «Подключён ли владелец» хаб определяет по `senior_sessions.disconnected_at`: он пуст, пока shim подключён или не вышел срок на переподключение (фаза 2). Поэтому `Ownership` не зависит от демона и проверяется на `TaskService`.
- deviated: подвал «задачи без владельца» показывается в первом ответе сессии этому хабу (в том числе на `architect_mode`), затем не чаще раза в 10 минут. Отдельной строки уведомлений в подвале нет: о сироте сообщает этот же подвал, о долгом вопросе владельцу — уже существующая строка «ожидают ответа». `Notifier` — `logs/notify.log` и системное уведомление; в тестах системное отключено.
- deviated: в `TRANSITIONS` добавлены `interrupted → orphaned` и `orphaned → needs_input | interrupted`: возврат сироты в её прежний статус. Ошибка «чужая задача» — новый код `not_owner`. `result` чужой задачи считает итог сессии по сессии того, кто смотрит. Обход сирот и долгих вопросов (`TaskService.startSweeps`) — при старте демона и раз в минуту.
- deviated: старые тесты обновлены под новые права: сосед по проекту читает `result`, а `send` получает `not_owner`; в списке инструментов теперь 9 (`adopt`).

### Phase 4: Квоты, блокировка проверок, пересечения (estimate: 5 h)
- [x] `scheduler.ts`: три уровня, очередь по кругу, `queue_reason` (FR-307) → `tasks/scheduler.ts`, `task-service.ts`
- [x] `build_lock: machine` (FR-321) → `quality/quality-gate.ts`
- [x] Пересечение файлов без lock-файлов и `overlap_ignore` (FR-320) → `tasks/overlap.ts`, `worker-runner.ts`
- [x] Тесты:
  - модульные на `pickNext`: лимиты, очередь по кругу, `needs_input` вне слотов;
  - интеграционный: 2 сессии × 2 проекта;
  - проверки двух проектов при `machine` и `project`;
  - пересечение и его отсутствие для `pnpm-lock.yaml`.
- **Independent check:** сценарий 3 спецификации зелёный.
- deviated: причина очереди называет самое узкое ограничение, которое держит задачу: проект, затем сессия, затем хаб. При заполненном хабе задача, упёршаяся в лимит своего проекта, показывает «лимит проекта 2/2», а не «лимит хаба 4/4». Задачи, которые ждут только своей очереди, получают «в очереди». Причина стирается при запуске. Геттер `runningCount` заменён на `liveRuns()` (с сессией и проектом каждого воркера).
- deviated: пересечение считается при `done` и сравнивает изменённые файлы задачи с задачами проекта в активных статусах (по их worktree, включая незакоммиченное) и `done`, не слитыми в базовую ветку (`git diff base...branch` в клоне). Ошибка проверки пересечения пишется в лог и задачу не роняет. Блокировка `machine` проверена командой, которая падает, если её запустить параллельно.

### Phase 5: Хук через локальный shim (estimate: 5 h)
- [x] `hook_state` в хабе: расчёт, отправка при изменениях, `hook_shown` → `sessions/hook-service.ts`, `session-host.ts`
- [x] Shim: `local-socket.ts`, перехват уведомления; `hook.ts` — поиск сокета по предкам, запасной `hook_query` (FR-309)
- [x] Тесты:
  - хук через shim блокирует один раз и не блокирует при `off`;
  - после `adopt` хук новой сессии блокирует, а старой (если вернулась) — нет;
  - нет shim → запасной путь;
  - нет хаба → пропуск;
  - 20 запусков ≤ 100 мс (95-й перцентиль) с запасом под нагрузку.
- **Independent check:** тесты хука Claude Code и Codex (этапы 2, 3) зелёные на новом пути.
- deviated: хаб пересчитывает состояние хука живых сессий при любом изменении задачи (событие `changed`, в том числе после `adopt`), при смене режима (`onSessionChanged` фасада) и после запасного `hook_query`; отправляет только изменившееся, после переподключения — всегда. Одно правило на вызов хука применяет shim: не блокировать, пока клиент продолжает ход из-за хука (`stop_hook_active`) — это свойство конкретного вызова, хаб его не видит. Показанное однажды shim сразу гасит у себя и сообщает хабу `hook_shown`.
- deviated: shim пишет свои решения в `logs/hooks.log` с `"via":"local"`, хаб — показанные вопросы с `"via":"shim"`. Сокет `run/<pid агента>.sock` заменяет сокет предыдущего shim того же агента и удаляется при выходе, только если он ещё свой (проверка inode). Битый или чужой файл сокета — запасной путь к хабу (тест).
- deviated: тест «быстро» этапа 2 (20 запусков, 95-й перцентиль ≤ 100 мс) теперь проверяет, что время замерено на пути через shim. Добавлены сквозные проверки: хук после `adopt` блокирует нового владельца; после перезапуска хаба хук той же сессии блокирует ещё не показанным вопросом и не блокирует показанным.
- deviated: shim вырос до 763 строк (было ~330): `session.ts` ~210, `local-socket.ts` ~130, остальное — `hook.ts` и `mcp.ts`. Это больше цели ~250 новых строк из раздела «Complexity & principle deviations»; бизнес-решений в shim по-прежнему нет, кроме правила `stop_hook_active`.

### Phase 6: Удалённый хаб (estimate: 8 h)
- [x] Shim `remote.ts` и режим `--relay`; `shim.json`; подмена ssh через `PI_HUB_SSH` (FR-308)
- [x] Хаб: сессия `relay`, сопоставление по `origin`, `fetch` и база с ноутбука, `BaseNotPushed` (FR-308, FR-312) → `session-registry.ts`, `workspace-manager.ts`, `git.ts`
- [x] `git push` при `done` и `pushed_remote` в конверте (FR-310) → `worker-runner.ts`
- [x] `init --remote`, `doctor` удалённого хаба, `pi-hub status` через ssh (FR-323, FR-324) → `cli/*`
- [x] Тесты через подставной ssh (сценарий, который запускает `remote_command --relay` с отдельным `PI_HUB_HOME` и клоном-«build-box» с общим bare-remote):
  - задача от `start` до `done` с вопросом, хук ≤ 100 мс, ветка в bare-remote;
  - разные формы remote;
  - нет клона и два клона;
  - коммит не запушен;
  - ssh упал (подставная команда завершается с ошибкой) → ошибка за ≤ 15 с, хук пропускает;
  - `remote_command` не найден → подсказка `init`.
- **Independent check:** сквозной тест сценария 4 через подставной ssh зелёный.
- deviated: `--relay` не читает `hello` — он подключается к сокету хаба (с автозапуском демона) и копирует байты в обе стороны; `hello` с `relay: true`, `origin` и `local_head` пишет shim ноутбука. На build-box shim добавляет каталог своего `node` в `PATH` для `pi-hub serve` и `pi-hub doctor` (неинтерактивный ssh не загружает nvm). У shim появились команды `--version`, `doctor`, `status`: две последние запускают `pi-hub` (или `PI_HUB_COMMAND`) в том же окружении.
- deviated: у удалённой сессии путь `repo` в `start` — путь ноутбука, хаб его не использует: задача создаётся в клоне, найденном по `origin` при подключении. Свежий `local_head` shim кладёт в `_meta["pi-hub/local_head"]` каждого `start` (`LocalHeadSchema` в протоколе). База удалённой задачи фиксируется при `start` в `base_commit`, `WorkspaceManager.create` берёт её вместо `base_branch`. Не удался `git fetch` — предупреждение, база ищется среди уже известных коммитов. Код ошибки — `base_not_pushed`.
- deviated: `fetch` и `push` — методы `WorkspaceManager` (`fetchOrigin` под блокировкой репозитория, `pushBranch`), окружение — `gitNetworkEnv()` (список разрешённых переменных плюс `SSH_AUTH_SOCK`, `GIT_SSH_COMMAND`, `GIT_SSH`, `GIT_CONFIG_GLOBAL`, без ключей провайдеров). В конверте новое поле `pushed_to` (remote без пароля). Push делается, если владелец задачи на момент `done` — удалённая сессия.
- deviated: исправлено по пути: `upsertProject(repo, null)` из `start` затирал `remote_url` проекта — теперь `COALESCE`. `init` разделён на `initLocal` и ветку `--remote`: та пишет только адрес, а плагины и проверки идут общим путём; `doctor` при `transport.remote` проверяет только удалённый хаб; у `doctor` появился флаг `--json`.
- deviated: shim вырос до 1074 строк (`remote.ts` 143, `relay.ts` 49, `hub-socket.ts` 79 — подключение к хабу вынесено из `mcp.ts`). Решений о задачах в нём нет; разбор ошибок ssh продублирован в хабе (TD-403).

### Phase 7: Закрытие и ручные проверки (estimate: 5 h)
- [x] Скилы и команды `/workers adopt` для Claude Code и Codex (FR-304, FR-330) → `plugins/*`
- [x] ADR-0014, дополнения ADR-0002 и ADR-0007, `task-lifecycle.md`, `hub.example.yaml`, README
- [x] Ручная проверка автора: Remote Login на Mac (около 5 мин) → я проверяю `init --remote localhost` с nvm, `BatchMode` и таймаутами, задача с вопросом через настоящий ssh
- [ ] Ручная проверка автора: Claude Code и Codex параллельно в двух проектах по 2 задачи; перезапуск Claude Code и `adopt`
- [ ] Ручная проверка автора: хаб на реальной второй машине (адрес — отложенный вопрос спецификации)
- [ ] `pnpm build && pnpm lint && pnpm typecheck && pnpm test`, CI зелёный, чистая установка по README
- **Independent check:** ворота этапа 4 из спецификации отмечены.
- deviated: в скилы добавлены два правила: доска перед `start` (FR-330) и `adopt` чужой задачи только по просьбе или для своей работы, плюс повтор вызова после перезапуска хаба. Из `/workers` Codex убран несуществующий `all` с токеном администратора (токены — этап 5, D-306). В примеры конфигов добавлены `transport.remote`, `remote_command`, `build_lock`, `disconnect_grace_seconds`, `overlap_ignore`.
- deviated: настоящий `ssh localhost` (BatchMode, ключ из агента, `PI_HUB_HOME` build-box отдельный, фейковый воркер) выявил два пробела, оба исправлены. (1) Shim на build-box запускал `pi-hub serve` из PATH, а при установке `link:bins` в PATH неинтерактивного ssh нет ни `pi-hub`, ни `node`, и демон не стартовал. Теперь shim по умолчанию запускает соседний `packages/hub/dist/cli/main.js` тем же `node` (`hubCommand`/`serveCommand` в `hub-socket.ts`). (2) Обёртка `link:bins` и бинарники npm (`#!/usr/bin/env node`) без `node` в PATH давали «pi-hub-shim не найден», хотя файл на месте. Теперь отдельный текст «не нашёл node: укажите полные пути к node и shim» (shim и хаб, тесты `shim/test/remote.test.ts`, `explainSsh`).
- deviated: PD-412 — `pi-hub repo add`, перечитывание `allowed_repos` демоном, команда `/connect` (просьба автора: «пишу агенту „подключи этот проект к pi-hub“, он всё делает»).
- deviated: ручная проверка в десктопном Claude Code на проекте автора нашла два пробела, оба исправлены. (1) Десктоп запускает сессии из заранее созданных процессов: `CLAUDE_PROJECT_DIR` у них остаётся `~/.claude/spares/…`, хотя рабочая папка уже проект. Shim слал в `hello` эту папку, сессия оставалась без проекта, и не работали доска, «в проекте уже идут», подвал и `adopt`. Теперь `projectDir` в `shim/src/paths.ts` берёт `cwd`, если `PI_HUB_PROJECT_DIR` не внутри git-репозитория, а `cwd` внутри (тест `shim/test/paths.test.ts`). (2) `/architect on` ответил «включён», не вызвав отложенный инструмент. Команды `/architect` обоих плагинов теперь требуют сначала загрузить инструмент и сообщать режим только по его ответу. Плагин Claude Code 0.4.1.
- Результат проверки через настоящий ssh: без ключа хоста `init --remote` отвечает за 0,2 с «требует пароль или подтверждение ключа хоста», shim не виснет (заглушка с тем же текстом), хук пропускает ход. С ключом: подключение и `architect_mode` 0,5 с, задача с вопросом → хук блокирует за 34–40 мс → `send` → `done`, ветка `pi/<id>` в общем bare-remote, `init --remote` проверил протокол (ответ 188 мс) и `doctor` build-box, `pi-hub status` показал задачу с build-box.

**Итого:** ~44 h.

## Traceability: Requirements → Tasks

| Requirement | Phase | Tasks |
|-------------|-------|-------|
| FR-301 | 1, 3 | `TaskBoardRow`, доска в `status`, строка в `start` |
| FR-302 | 3 | права на чужую задачу |
| FR-303 | 2, 3 | таймер отключения, `Ownership.onDisconnected` |
| FR-304 | 1, 3, 7 ✅ | инструмент `adopt`, атомарная смена владельца, `/workers adopt` |
| FR-305 | 3 | подвал «задачи без владельца» |
| FR-306 | 3 | `sweepOrphans`, `status_before_orphan` |
| FR-307 | 4 | `scheduler.ts`, `queue_reason` |
| FR-308 | 1, 6 ✅ | `origin.ts`, `remote.ts`, `--relay`, `shim.json` |
| FR-309 | 5 | `hook_state`, `local-socket.ts`, `hook.ts` |
| FR-310 | 6 ✅ | `pushBranch`, `pushed_remote` |
| FR-311 | 2 | токен, `SessionHost`, `SwappableTransport`, переподключение shim |
| FR-312 | 6 ✅ | `fetch`, `local_head`, `BaseNotPushed` |
| FR-320 | 4 | `overlap.ts` |
| FR-321 | 4 | `build_lock` |
| FR-322 | 3 | `Notifier` |
| FR-323 | 6 ✅ | `init --remote` |
| FR-324 | 6 ✅ | `doctor`, `pi-hub status` |
| FR-330 | 7 ✅ | скилы |

## Complexity & principle deviations

| Deviation | Principle / simpler alternative | Why justified |
|-----------|--------------------------------|---------------|
| Shim переподключается, хранит id запросов в полёте, принимает уведомление `hook_state` и держит локальный сокет для хука | Принцип 1 (shim тонкий, 50–100 строк); ADR-0002 (прозрачная труба) | Без этого перезапуск хаба и обрыв ssh отнимают у всех окон их задачи (D-311), а хук с удалённым хабом не укладывается в 100 мс (D-305). Решения (блокировать ли ход, чья задача, отключён ли владелец) остаются в хабе; shim только передаёт строки и помнит, что ему сказал хаб. Цель — до ~250 строк на `session.ts` + `local-socket.ts` + `remote.ts` |
| Хаб держит сессию 60 с после обрыва и копит исходящие строки | Проще — завершать сессию сразу | Иначе каждый перезапуск хаба и каждый обрыв ssh ставил бы «владелец отключён» и требовал бы `adopt` |

## Risks and mitigations

| Risk | Likelihood | Impact | Mitigation |
|------|------------|--------|------------|
| MCP SDK не позволяет сменить транспорт под живым сервером | Medium | High | Фаза 0. Запасной вариант: свой `Transport` поверх сокета или новый `McpServer` с проигрыванием `initialize` |
| Обход предков в хуке дольше 100 мс под нагрузкой | Medium | Medium | Фаза 0 (замер). Не больше 6 шагов. Shim пишет сокет и под PID деда, если родитель — `sh` |
| Клиент не переживает ошибку на запросе в полёте после перезапуска хаба | Low | Medium | Текст ошибки просит повторить. Долгий `wait` после ошибки старший вызывает снова (правило в скиле) |
| Гонка `adopt` и возврата прежнего владельца по токену | Medium | Medium | Возврат по токену после `adopt` не возвращает забранную задачу: владелец — последний `setOwner`. Тест |
| ssh на build-box без `node` в PATH (nvm) | High | Medium | `remote_command`, проверка в `init --remote` той же командой |
| `git push` с build-box без прав или в защищённый remote | Medium | Low | Предупреждение в конверте, задача `done`, ветка остаётся на build-box |
| Нагрузка тестов с таймерами (60 с, 30 мин) | Medium | Low | Все интервалы — параметры конфига, тесты используют секунды и подменное время |

## Dependencies

### Packages / Libraries
- Новых нет: `node:net`, `node:child_process`, `node:crypto` (`sha256`, `randomBytes`), MCP SDK, `yaml` (только хаб). Shim читает `shim.json` через `JSON.parse`, без YAML.

### Related tasks
- T-017 (этап 3) ✅.
- T-019 (TD-202: остановка демона ждёт соединений) — по пути в фазе 2: `SessionHost` закрывает сокеты при остановке.

## Deferred questions

| Question | Why deferred | When the answer is needed | Who decides |
|----------|--------------|---------------------------|-------------|
| Адрес реальной второй машины для ручной проверки ворот (из спецификации) | До фазы 7 удалённая работа проверяется подставным ssh и ssh localhost | Перед ручной проверкой на второй машине в фазе 7 | Автор |

## Plan decisions

| # | Question | Decision | Date |
|---|----------|----------|------|
| PD-401 | Путь хука Stop | Один путь в обоих режимах: хук спрашивает локальный shim своей сессии через `~/.pi-hub/run/<agent-pid>.sock`. Запрос `hook_query` к хабу остаётся запасным. Одна логика и одни тесты, сессия определяется точно — по своему shim. Работающий локальный путь меняется, поэтому повторяются замеры 100 мс | 2026-11-28 |
| PD-402 | Проверка настоящего ssh | Автотесты — через подставную команду `PI_HUB_SSH`: она запускает `remote_command --relay` локально с отдельным `PI_HUB_HOME`. Настоящий ssh: автор включает Remote Login на Mac в фазе 7, я проверяю `init --remote localhost` (nvm, `BatchMode`, таймауты) до прогона автора на второй машине | 2026-11-28 |
| PD-403 | Где живёт восстановление сессии | В хабе: `SessionHost` с `McpServer` и сменным транспортом держит сессию 60 с после обрыва и копит исходящие строки. Shim только переподключается с токеном. После перезапуска хаба shim отвечает ошибкой на запросы в полёте: ответов на них уже не будет. Проигрывать `initialize` не нужно (PD-407) | 2026-11-28 |
| PD-404 | Как удалённый хаб получает базу с ноутбука | Локальный shim передаёт `local_head {branch, commit}` в `hello` и обновляет его в `_meta` каждого вызова `start`. Хаб делает `fetch` и берёт коммит ноутбука, если `base_branch` = текущая ветка ноутбука, иначе `origin/<base_branch>` | 2026-11-28 |
| PD-405 | Версия протокола | `1.0.0`: новые поля `hello`, уведомление хаб → shim, хук через shim. Major меняется, поэтому shim 0.x и хаб 1.x получают отказ «обновите плагин» / «обновите хаб» | 2026-11-28 |
| PD-407 | Фаза 0: нужен ли `initialize` новому `McpServer` | Не нужен. MCP SDK 1.32.2: свежий `McpServer` отвечает на `tools/list` и `tools/call` без `initialize`, а фасад не использует возможности клиента (`getClientCapabilities` нигде не вызывается). После перезапуска хаба shim не проигрывает `initialize`, а только отвечает ошибкой на запросы в полёте (упрощает PD-403) | 2026-12-01 |
| PD-408 | Фаза 0: смена сокета под живым `McpServer` | Работает со своим `Transport` (`start`/`send`/`close`, `onmessage`) поверх сменного приёмника. Прототип: запрос пришёл, сокет оборвался, ответ, готовый во время обрыва, лёг в буфер и дошёл в новый сокет вместе с ответом на следующий запрос. `StdioServerTransport` не нужен: `SwappableTransport` пишет строки JSON сам | 2026-12-01 |
| PD-409 | Фаза 0: время пути хук → shim | При нагрузке 10–11 (20 запусков) хук находит `run/<pid>.sock` за 1,9 мс (95-й перцентиль) обходом `ps -o ppid=` с проверкой сокета перед каждым шагом. С одним `ps -A` — 18 мс, и это хуже. Весь вызов со стартом Node, обходом и ответом сокета — 51–58 мс, это в бюджете 100 мс. Порядок: сначала `existsSync(run/<ppid>.sock)`, `ps` — только если не нашли; не больше 6 шагов | 2026-12-01 |
| PD-410 | Фаза 0: нормализация remote | Ключ — `хост/путь`: хост в нижнем регистре, без схемы, пользователя, пароля, порта и `.git`, без завершающего `/`. Регистр пути сохраняется (GitLab и самохостинг его различают). Локальные пути и `file://` — абсолютный путь без `.git`. Пароль из URL в ключ, лог и базу не попадает. Псевдонимы хостов из `~/.ssh/config` не раскрываются: на ноутбуке и build-box они должны совпадать или указывать на тот же адрес | 2026-12-01 |
| PD-411 | Фаза 2: запрос, записанный в умирающий сокет | Хаб в `hello_ack` отдаёт `hub_instance` и `seen_ids` (полученные и ещё не отвеченные id сессии, до 1000). Тот же хаб — shim повторяет свои неотвеченные запросы, которых нет в `seen_ids`; другой хаб — отвечает на все неотвеченные ошибкой. Остаётся окно: ответ, записанный хабом в сокет, который тут же умер, — запрос будет повторён и выполнен дважды (TD-401) | 2026-12-01 |
| PD-412 | Подключение проекта к хабу из сессии (просьба автора во время ручной проверки) | CLI `pi-hub repo add [путь]` дописывает корень git в `allowed_repos` с сохранением комментариев. Демон перечитывает список при изменении файла (`watchAllowedRepos`), перезапуск не нужен. В плагинах команда `/connect`, в скилах правило: агент запускает CLI через shell, клиент спрашивает пользователя. Инструмент MCP отвергнут: `allowed_repos` — граница хаба, агент не должен расширять её сам. Отказ `start` называет команду. При удалённом хабе — подсказка подключить клон на build-box | 2026-12-02 |
| PD-406 | Конфиг shim | `pi-hub init --remote` пишет `~/.pi-hub/shim.json {remote, remote_command}`, shim читает его через `JSON.parse`: YAML в shim не тянем. `transport.remote` в `config.yaml` — для CLI | 2026-11-28 |

## Tech Debt

| # | Description | Phase | Priority |
|---|-------------|-------|----------|
| TD-405 | `doctor` на build-box, вызванный через ssh, предупреждает «pi-hub-shim нет в PATH» и «хук Stop не сработает»: там это не нужно, shim вызывается по `remote_command`, хук работает на ноутбуке. `doctor` не знает, что его вызвали удалённо | 7 | Low |
| TD-403 | Разбор ошибок ssh («нужен вход по ключу», «pi-hub-shim не найден») и сборка команды ssh есть и в shim (`remote.ts`), и в хабе (`cli/remote.ts`): shim не зависит от кода хаба. Тексты надо менять в двух местах | 6 | Low |
| TD-404 | Тест `doctor` удалённого хаба идёт ~16 с: на «build-box» запускается настоящий `pi-hub doctor` со всеми проверками | 6 | Low |
| TD-402 | Уведомление «вопрос ждёт ответа» отправляется один раз на задачу, а не на каждый вопрос: следующий долгий вопрос той же задачи уведомления не получит | 3 | Low |
| TD-401 | Если хаб записал ответ в сокет, который тут же умер, shim после переподключения повторит запрос, и он выполнится дважды (повторный `start` создаст вторую задачу). Нужен кэш последних ответов на хабе по id или подтверждение доставки | 2 | Low |
