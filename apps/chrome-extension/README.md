# BC assistant — плагин Chrome

Плагин для Google Meet на Mac: показывает менеджеру карточки-подсказки и прячет их при показе окна или экрана. Что и зачем — [PRD 1](../../docs/prd/chrome-extension/01-hint-display.md) и [обзор эпика](../../docs/prd/chrome-extension/00-overview.md). Как устроено — [технический дизайн PRD 1](../../docs/design/01-hint-display.md) и [архитектура](../../docs/design/00-architecture.md). Прогресс по task — раздел «Прогресс» дизайна.

Образец — тестовый плагин эксперимента: `apps/experiments/0001-hint-window/` (не менять).

## Структура

```
extension/            то, что грузит Chrome и что уходит в архив
  manifest.json
  shared/contracts.js конверт, имена сообщений, проверки договорённостей, BC.config
  background/         service worker: sw.js, cardset, session, router, test-menu, diag-log
  content/            вкладка Meet: main-world (мир страницы), bridge, share-tracker,
                      call-detector, card-list, hint-window, page-panel, controller
  pages/              popup, options, welcome (HTML)
test/
  helpers/            load-scripts.mjs (грузит скрипты плагина в Node)
  unit/*.test.mjs     логика в Node
tools/                make-icons.mjs, pack.mjs (появятся в task 2 и 13)
```

Сейчас большинство файлов — заглушки (`BC.<имя> = {}`): их заполняют следующие task дизайна.

## Правила кода

- Файлы в `extension/` — обычные скрипты, без `import`/`export`. Каждый файл: `(() => { 'use strict'; const BC = (globalThis.BC = globalThis.BC || {}); … BC.имя = {…}; })();`.
- Порядок загрузки задают manifest, `importScripts` в `sw.js` и `<script>` на страницах. `shared/contracts.js` всегда первый.
- Модули отдают фабрики `create(...)` или наборы функций и ничего не делают при загрузке. Действуют при загрузке только `controller.js` во вкладке и `sw.js` в фоновой части.
- `main-world.js` живёт в мире страницы Meet: без `BC`, без `chrome.*`, без глобальных имён.
- Текст в DOM — только через `textContent`. Никаких `focus()`.
- Любой вызов `chrome.*` во вкладке — в `try/catch`: после обновления плагина он бросает исключение.
- Константы — `BC.config` в `contracts.js`. Константы ворот — в `main-world.js`.
- Имена и комментарии в коде — по-английски. Без npm-зависимостей и без сборки.
- Менять договорённости (форматы сообщений и данных) — сначала в `docs/design/00-architecture.md`, потом в коде.

## Команды

Запускать из `apps/chrome-extension/`.

| Команда | Что делает |
|---|---|
| `npm test` | Тесты логики в Node (`test/unit/`) |
| `npm run test:e2e` | Проверки в настоящем Chrome for Testing (task 2 и дальше) |
| `npm run test:privacy` | Только проверки приватности (task 10) |
| `npm run setup:chrome` | Скачивает Chrome for Testing в `.cache/chrome` |
| `npm run icons`, `npm run pack` | Значки (task 2), архив для менеджеров (task 13) |

Установка для разработки: `chrome://extensions` → Developer mode → Load unpacked → папка `extension/`.

## Тесты логики

`test/helpers/load-scripts.mjs`: `loadScripts(['extension/shared/contracts.js', …])` выполняет файлы плагина в процессе теста и возвращает `globalThis.BC`. Пути — от `apps/chrome-extension/`. `node --test` запускает каждый файл тестов в своём процессе, состояние между файлами не течёт.
