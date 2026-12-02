# pi-hub

Демон, через который старший агент (Codex, Claude Code или любой MCP-клиент) поручает работу младшим агентам [Pi](https://github.com/earendil-works/pi) на дешёвых моделях. Старший планирует и принимает результат, младшие пишут код в изолированных ветках; старший получает короткую сводку и стоимость вместо полного хода работы.

**Статус:** этап 4 «Многосессионность и удалёнка».

Что работает:
- демон, shim, делегирование через MCP;
- вопросы воркеров, проверка качества с авто-кругом;
- роли с цепочкой эскалации, умный роутер на System One;
- `usage_report`, режим архитектора в Claude Code и Codex;
- эталонные задачи;
- несколько сессий и клиентов в одном проекте: доска задач, очередь по кругу, `adopt` задач закрытой сессии;
- хаб на сервере сборки через ssh.

## Установка

Нужны Node.js ≥ 24, pnpm, git и [Pi](https://github.com/earendil-works/pi) 1.6.1 (`pi --version`).

```bash
git clone <url> pi-hub && cd pi-hub
pnpm install
pnpm build
pnpm run link:bins          # обёртки pi-hub и pi-hub-shim в ~/.local/bin (или npm run link:bins)
```

## Первый запуск

```bash
pi-hub init
```

`init` спрашивает провайдера, модель по умолчанию (`<провайдер>/<id модели>`, как в каталоге Pi), ключ провайдера и разрешённые репозитории, затем:

- создаёт `~/.pi-hub/`: `config.yaml`, `.env` с правами 0600, `pi-agent/` — отдельную конфигурацию Pi для воркеров (личный `~/.pi/agent` не используется);
- ничего не перезаписывает: повторный запуск оставляет конфиг и `.env` как есть, только дописывает недостающий ключ;
- подключает плагин Claude Code из этого репозитория (`claude plugin marketplace add …`, `claude plugin install pi-hub@pi-hub-local --scope user`); если команды `claude` нет в PATH, печатает эти команды;
- спрашивает про умный роутер. System One выбирает роль задачи, если старший её не указал; по умолчанию пресет 9router, ключ `NINEROUTER_API_KEY` вы сами кладёте в `~/.pi-hub/.env`. Подробно — [ADR-0008](docs/adr/0008-smart-router-setup.md);
- если есть Codex, ставит профиль `~/.codex/pi-hub.config.toml` и скил архитектора. Меняется только блок между метками `# >>> pi-hub` / `# <<< pi-hub`, перед изменением делается копия `.bak`. Отказаться — `--no-codex`;
- в конце выполняет `pi-hub doctor`.

Роли и цепочки эскалации задаются в `~/.pi-hub/config.yaml`, пример — [config/hub.example.yaml](config/hub.example.yaml). Если модель роли не прошла проверку и после авто-круга, хаб сам передаёт задачу следующей модели из `escalate` ([ADR-0013](docs/adr/0013-escalation.md)). Демон читает конфиг при старте: после изменения перезапустите его (`pkill -f 'pi-hub serve'`, shim поднимет новый).

Без вопросов, например для сервера сборки:

```bash
DEEPSEEK_API_KEY=… pi-hub init --yes --model deepseek/deepseek-flash --repo ~/Projects/app
```

Ключ берётся из переменной провайдера в окружении, а не из аргументов, чтобы не попасть в историю оболочки.

Новый проект подключается одной командой `pi-hub repo add` в его папке, или фразой агенту «подключи этот проект к pi-hub» (команда `/connect`): агент запускает ту же команду, клиент спрашивает разрешения.

Дальше откройте Claude Code в разрешённом репозитории и включите режим архитектора: `/architect on`. Демон запускать не нужно — shim поднимает его сам и оставляет работать после закрытия Claude Code.

В Codex: `codex --profile pi-hub` в разрешённом репозитории. При первом запуске доверьте хук pi-hub (`/hooks`) — `pi-hub doctor` покажет, доверен ли он. Режим архитектора выключен при подключении, включается `/architect on` или просьбой «включи режим архитектора» (инструмент `architect_mode`). Подробно — [plugins/codex/README.md](plugins/codex/README.md).

## Хаб на сервере сборки

Воркеры, ключи и проверки могут жить на другой машине (build-box), а старший — на ноутбуке.

1. На build-box: установка как выше, `pi-hub init` с ключом провайдера и клонами репозиториев в `allowed_repos`. У клонов должен быть тот же `origin`, что на ноутбуке, и права на `git push`.
2. На ноутбуке: вход на build-box по ssh-ключу без пароля (`ssh host true` проходит без вопросов), затем:

```bash
pi-hub init --remote user@build-box
```

Если Node на build-box стоит через nvm, неинтерактивный ssh не видит `pi-hub-shim`: укажите полный путь (`which pi-hub-shim` на build-box):

```bash
pi-hub init --remote user@build-box --remote-command /home/user/.nvm/versions/node/v24.11.0/bin/pi-hub-shim
```

Путь с пробелами берите в одинарные кавычки внутри значения. `init --remote` пишет `~/.pi-hub/shim.json`, подключает плагины и проверяет ssh, версию протокола и `pi-hub doctor` на build-box той же командой, которой пользуется shim.

Как это работает: shim запускает `ssh host pi-hub-shim --relay`, хаб находит клон по `origin` проекта. Задача начинается с коммита, который уже есть в `origin`: незапушенная ветка получит отказ «запушьте ветку». Готовая ветка `pi/<id>` уходит в `origin`, в результате появляется `pushed_to`, и старший забирает её `git fetch`. `pi-hub doctor` и `pi-hub status` на ноутбуке обращаются к build-box. Подробно — [ADR-0014](docs/adr/0014-multisession-remote-hub.md).

## Команды

| Команда | Что делает |
| --- | --- |
| `pi-hub init` | Первичная настройка `~/.pi-hub` и подключение плагина; `--remote host` — хаб на build-box |
| `pi-hub repo add [путь]` | Подключает проект (по умолчанию текущую папку) к хабу: добавляет корень git-репозитория в `allowed_repos`. Демон подхватывает изменение без перезапуска; `pi-hub repo` — список |
| `pi-hub doctor` | Проверяет (после `init --remote` — на build-box через ssh) конфиг, ключ, версию Pi, расширение воркера, видит ли Pi модели ролей и цепочек, цены, умный роутер, Codex, хук Stop, git, shim, демон |
| `pi-hub status` | Задачи всех сессий (только чтение); «↑» у модели — эскалация, причина ожидания у задач в очереди |
| `pi-hub router status\|test\|off` | Умный роутер: настройки, тестовый вопрос, выключение |
| `pi-hub serve` | Демон на переднем плане (обычно его запускает shim) |

В Claude Code и Codex: `/architect on\|off`, `/workers`, `/workers adopt <id>` (забрать задачу закрытой сессии), `/workers doctor`, `/connect` (подключить проект). Расходы — инструмент `usage_report` (по сессии, проекту или всем, за день, неделю, месяц).

Сравнение моделей на эталонных задачах: `npm run bench` ([benchmarks/tasks/README.md](benchmarks/tasks/README.md), результаты — `benchmarks/results/`).

## Документы

- [Спецификация](docs/spec/pi-hub-spec.md)
- [Бриф](docs/brief/PROJECT-BRIEF.md) · [решения](docs/brief/decisions.md) · [открытые вопросы](docs/brief/open-questions.md)
- [Архитектура](docs/architecture/overview.md) · [стек](docs/architecture/stack.md) · [жизненный цикл задачи](docs/architecture/task-lifecycle.md) · [ADR](docs/adr/)

## Структура

```
packages/
  protocol/      общие типы: версия протокола, статусы, конверт, схемы инструментов
  hub/           демон: facade, sessions, pi-rpc, workspaces, quality, router, accounting, storage
  shim/          stdio MCP ↔ хаб
  pi-extension/  расширение воркера Pi: ask, report_assumption
  fake-worker/   фейковый воркер для тестов
plugins/
  claude-code/   плагин: MCP-сервер, хуки, /architect, /workers, скил
  codex/         профиль архитектора, хуки, промпты, скил
apps/panel/      веб-панель (поздний этап)
config/          примеры конфигов хаба, ролей, цен, проекта
benchmarks/      эталонные задачи и результаты прогонов
docs/            спецификация, бриф, архитектура, ADR, specs/, plans/
```

## Разработка

```bash
pnpm install
pnpm build
pnpm test
```

Инструкции для агентов — [AGENTS.md](AGENTS.md). Процесс: `/create-spec` → `/create-spec-plan` → `/create-spec-implement` → `/create-spec-review`, задачи — `/tasks`.
