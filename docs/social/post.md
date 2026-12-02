# Пост о pi-hub для соцсетей

Картинка: [pi-hub-social.png](pi-hub-social.png) (1733×907, подходит для LinkedIn, X, Telegram, Facebook).
Ссылка: https://github.com/askidmobile/pi-hub

---

## English — long (LinkedIn, Telegram, Facebook)

My Claude Code limit kept running out by lunchtime. When I looked at where the tokens went, most of them were not spent on thinking. They went on execution: reading files, editing, running tests, scrolling through logs. All of it ran through the most expensive model I had.

So I built pi-hub.

It is a small daemon that sits between your senior agent (Claude Code, Codex or any MCP client) and junior Pi agents running on cheap models like DeepSeek, GLM or Kimi.

How it works:
• the senior plans and writes the task;
• a worker does it in its own git worktree and branch;
• the hub runs your tests, linter and type checker, with one automatic fix round and escalation to a stronger model if needed;
• the senior gets a short envelope back: summary, changed files, PASS/FAIL, cost. Not the whole log.

What I get out of it:
→ the subscription limit lasts much longer, because the expensive model only plans and reviews;
→ execution costs about a cent per task on DeepSeek Flash in my benchmark, and every step is counted;
→ the main session stays clean: fewer compactions, sharper planning;
→ several tasks run in parallel in separate branches, and Claude Code and Codex can share one project;
→ workers ask questions instead of guessing, and the answer goes back to the same worker;
→ delegation is off by default, and the hub, not a prompt, enforces that.

It is early and moving fast, but I already use it every day. Feedback, issues and stars are welcome:
https://github.com/askidmobile/pi-hub

#AI #ClaudeCode #Codex #MCP #DevTools #OpenSource

---

## English — short (X / Threads, ≤ 280 characters)

My Claude Code limit was burning on execution, not thinking.

pi-hub: your senior agent plans, cheap Pi agents (DeepSeek, GLM, Kimi) write code in isolated branches, the hub runs tests and returns a short summary + cost.

https://github.com/askidmobile/pi-hub

---

## Русский — длинный (Telegram, LinkedIn, VK, Facebook)

Лимит Claude Code у меня заканчивался к обеду. Стоило разобраться, куда уходят токены, и выяснилось: большая часть — не на размышления, а на исполнение: чтение файлов, правки, прогоны тестов, длинные логи. И всё это шло через самую дорогую модель.

Так появился pi-hub.

Это небольшой демон между старшим агентом (Claude Code, Codex или любой MCP-клиент) и младшими агентами Pi на дешёвых моделях: DeepSeek, GLM, Kimi.

Как это работает:
• старший планирует и ставит задачу;
• воркер выполняет её в отдельном git worktree и своей ветке;
• хаб прогоняет тесты, линтер и типы, делает один круг исправления и, если нужно, передаёт задачу модели посильнее;
• старшему возвращается короткий конверт: сводка, изменённые файлы, PASS/FAIL, стоимость. Без всего журнала.

Что мне это даёт:
→ лимита подписки хватает заметно дольше, потому что дорогая модель только планирует и принимает работу;
→ исполнение на DeepSeek Flash в моём прогоне стоит около цента за задачу, и каждый шаг на учёте;
→ главная сессия остаётся чистой: меньше сжатий контекста, точнее планирование;
→ несколько задач идут параллельно в разных ветках, а Claude Code и Codex могут работать в одном проекте;
→ воркер задаёт вопросы, а не гадает, и ответ возвращается тому же воркеру;
→ делегирование выключено по умолчанию, и этот запрет держит хаб, а не промпт.

Проект ранний и быстро меняется, но я уже пользуюсь им каждый день. Жду отзывов, issue и звёзд:
https://github.com/askidmobile/pi-hub

#ИИ #ClaudeCode #Codex #MCP #разработка #opensource

---

## Русский — короткий (X / Threads, ≤ 280 символов)

Лимит Claude Code уходил на исполнение, а не на мысль.

pi-hub: старший агент планирует, дешёвые агенты Pi (DeepSeek, GLM, Kimi) пишут код в отдельных ветках, хаб гоняет тесты и возвращает сводку и цену.

https://github.com/askidmobile/pi-hub
