# Реестр PRD

Работа делится на эпики. Обзор эпика задаёт цель, границы, общие требования и Definition of Done, но сам задачей не является. Задачи — это PRD внутри эпика, по ним пишут код.

Новые PRD именуем по задаче. Имя файла — на английском, без порядкового номера, например `live-transcript.md`. В обсуждениях и документах ссылаемся на название и файл.

Статусы работы — черновик → согласован → в работе → готов. Задачу можно отложить на любом этапе. Активные задачи в реестре идут по приоритету сверху вниз. Чтобы поменять приоритет, достаточно переставить строку. В «Зависит от» указываем только то, что нужно для реализации или приёмки. Задачи с готовыми зависимостями можно вести параллельно.

## Эпик «Подсказки на звонках в Google Meet»

Обзор эпика: [00-overview.md](chrome-extension/00-overview.md) — согласован.

| Задача (PRD) | Статус | Зависит от | Технический дизайн | Реализация |
|---|---|---|---|---|
| [Показ подсказки и скрытие при демонстрации экрана](chrome-extension/hint-display.md) | Готов: приёмка на звонке на Mac пройдена 02.12.2026 ([технический дизайн](../design/01-hint-display.md), task 1–14, [журнал приёмки](../experiments/0002-prd1-acceptance-call.md)) | — | Opus 5.5 max | Opus 5.5 high; простые task — Sonnet 5.5 high, модель у каждого task в дизайне |
| [Расшифровка звонка](chrome-extension/transcription.md) | Согласован, [технический дизайн](../design/02-transcription.md) выполнен (task 1–12, 03.12.2026, архив 0.2.0). Движок — AssemblyAI (решение владельца, 02.12.2026). Ждёт приёмки на звонке | [Показ подсказки и скрытие при демонстрации экрана](chrome-extension/hint-display.md) — сеанс помощника | Opus 5.5 max | Task 5, 8, 10 — Sonnet 5.5 high; task 7 — Opus 5.5 high; task 4, 6, 9, 11 — локальная модель → Haiku 5.5 high → Sonnet 5.5 high; проверка кода — Opus 5.5 high после task 7, после task 10 и в task 12 |
| [Распознавание момента](chrome-extension/trigger.md) | Согласован, [технический дизайн](../design/03-trigger.md) выполнен (task 1–5, 04.12.2026, архив 0.3.0). Ждёт приёмки на звонке | [Расшифровка звонка](chrome-extension/transcription.md) — текст лида. [Показ подсказки и скрытие при демонстрации экрана](chrome-extension/hint-display.md) — вывод карточек | Opus 5.5 max | Task 2, 4, 5 — Opus 5.5 high; task 1, 3 — Sonnet 5.5 high; проверка кода — Opus 5.5 high после каждого task |
| [Режим показа](chrome-extension/presentation-mode.md) | Согласован, 09.12.2026, [технический дизайн](../design/05-presentation-mode.md) выполнен (task 1–4, 09.12.2026, архив 0.4.0). Ждёт приёмки на звонке | [Показ подсказки и скрытие при демонстрации экрана](chrome-extension/hint-display.md) — правила видимости | Opus 5.5 max | Task 1–3 — Haiku 5.5 high (решение владельца: MVP); проверка кода после каждого task и task 4 — Opus 5.5 high |
| [Живая расшифровка звонка](chrome-extension/live-transcript.md) | Черновик, 21.12.2026. [Технический дизайн](../design/live-transcript.md) на согласовании | [Расшифровка звонка](chrome-extension/transcription.md) — поток текста. [Показ подсказки и скрытие при демонстрации экрана](chrome-extension/hint-display.md) — окно и приватность. [Режим показа](chrome-extension/presentation-mode.md) — проверка видимости на приёмке | Opus 5.5 max | Task 1–4 и review — Opus 5.5 high. Отдельная вёрстка при выделении — Sonnet 5.5 high |
| [Горячие клавиши](chrome-extension/00-overview.md#задачи-эпика) | Отложен. PRD предстоит написать | [Показ подсказки и скрытие при демонстрации экрана](chrome-extension/hint-display.md) — управление помощником и карточками | Opus 5.5 high | Sonnet 5.5 high — пробуем |

Архитектура плагина и договорённости между частями — [docs/design/00-architecture.md](../design/00-architecture.md).

Модели для PRD «Горячие клавиши» — предварительные, уточним, когда PRD будет согласован. Как выбираем модель — в [.bb/AGENTS.md](../../.bb/AGENTS.md), раздел «Какую модель брать».

## Старые номера PRD

Для поиска по старым commit, тредам, комментариям в коде и путям к документам используем эту таблицу.

| Старая ссылка | Задача |
|---|---|
| PRD 1 · `01-hint-display.md` | [Показ подсказки и скрытие при демонстрации экрана](chrome-extension/hint-display.md) |
| PRD 2 · `02-transcription.md` | [Расшифровка звонка](chrome-extension/transcription.md) |
| PRD 3 · `03-trigger.md` | [Распознавание момента](chrome-extension/trigger.md). Набор фраз `03-trigger-phrases.md` теперь в [trigger-phrases.md](chrome-extension/trigger-phrases.md) |
| PRD 4 до 07.12.2026 | Резервные движки расшифровки. 07.12.2026 перенесены в [бэклог](../backlog.md), см. [решение о движке](../decisions/0002-primary-asr-engine.md) |
| PRD 4 с 07.12.2026 | [Горячие клавиши](chrome-extension/00-overview.md#задачи-эпика). В записях за 07.12.2026 значение определяется по контексту |
| PRD 5 · `05-presentation-mode.md` | [Режим показа](chrome-extension/presentation-mode.md) |
| PRD 6 · `06-live-transcript.md` | [Живая расшифровка звонка](chrome-extension/live-transcript.md) |

## Что дальше

Будущие эпики и отложенные улучшения — в [бэклоге](../backlog.md).
