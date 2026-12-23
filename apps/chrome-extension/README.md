# BC assistant — плагин Chrome

Плагин для Google Meet на Mac: показывает менеджеру карточки-подсказки и прячет их при показе окна или экрана. Что и зачем — [PRD «Показ подсказки и скрытие при демонстрации экрана»](../../docs/prd/chrome-extension/hint-display.md) и [обзор эпика](../../docs/prd/chrome-extension/00-overview.md). Как устроено — [технический дизайн PRD «Показ подсказки и скрытие при демонстрации экрана»](../../docs/design/01-hint-display.md) и [архитектура](../../docs/design/00-architecture.md). Прогресс по task — раздел «Прогресс» дизайна.

Идентификатор плагина закреплён ключом `key` в манифесте: `jidlojnmggghgddajgagpodkncpionfn`.

Образец — тестовый плагин эксперимента: `apps/experiments/0001-hint-window/` (не менять).

## Структура

```
extension/            то, что грузит Chrome и что уходит в архив
  manifest.json
  shared/contracts.js конверт, имена сообщений, проверки договорённостей, BC.config
  background/         service worker: sw.js, cardset, session, router, test-menu, diag-log, call-store.js (IndexedDB: сохранённые звонки и фразы; task 4), recognizer.js (PRD «Распознавание момента»: правила распознавания, без chrome.*; task 2), trigger.js (PRD «Распознавание момента»: фразы лида из расшифровки, очередь, карточки через маршрутизатор, журнал `trigger/decision`; task 4)
  content/            вкладка Meet: main-world (мир страницы), bridge, share-tracker,
                      call-detector, card-list, hint-window, page-panel, controller
  pages/              popup, options, welcome (HTML), mic (HTML, mic.js: microphone page), live (HTML, live.js, live.css: live transcript, test mode), saved-calls (HTML, JS, CSS: страница Saved calls, task 6; открывается только кнопкой Saved calls в меню значка, данные — только сообщениями `calls/*`, весь текст через `textContent`)
  data/               cardset.json: набор карточек (CardSet), его проверяет BC.cardset.validate
  offscreen/          скрытая страница (PRD «Расшифровка звонка», task 5): offscreen.html, offscreen.js (сообщения, две дорожки, статус, счётчик),
                      audio.js (звук вкладки и микрофона → куски PCM), pcm-worklet.js (AudioWorklet), assemblyai.js и track-stream.js (расшифровка)
  icons/              bc-on-*.png, bc-off-*.png (рисует tools/make-icons.mjs, PNG в git)
test/
  helpers/            load-scripts.mjs (грузит скрипты плагина в Node), fake-chrome.mjs (поддельный chrome.*), fake-websocket.mjs,
                      fake-assemblyai.mjs (поддельный AssemblyAI на localhost: токен и сессия, для e2e)
  unit/*.test.mjs     логика в Node
  e2e/                harness.mjs, fake-meet.html, demo-tab.html, *.test.mjs: настоящий Chrome;
                      privacy-*.test.mjs — проверки приватности (npm run test:privacy), помощники — privacy-helpers.mjs;
                      privacy-presentation.test.mjs — режим показа (PRD «Режим показа», task 2)
tools/                make-icons.mjs, pack.mjs (архив для менеджеров)
```

Сохранённые звонки: `background/call-store.js` ведёт IndexedDB за сеансом (`init()` подписан на `BC.session.onChange`; начало и конец звонка встают в очередь хранилища сразу, снимок сеанса для закрытия оборванных берётся до очереди); router сохраняет сегменты с `callId`, не дожидаясь записи, и принимает `calls/list`, `calls/get`, `calls/delete`, `calls/delete-all` только от `pages/saved-calls.html`, ответы — по каталогу «Сообщения» дизайна. Проверка — `test/e2e/saved-calls-store.test.mjs`, включая сквозной путь с поддельным AssemblyAI и остановкой фоновой части.

Страница Saved calls (`pages/saved-calls.html`): список (`#toggle`, `#summary`, `#list`, `.day`, `.row[data-call-id]`, `#delete-all`) и страница звонка (`?call=<callId>`: `#title`, `#download`, `#copy`, `#delete`, `#status`, `.phrase`). Подтверждение удаления — `.confirm` с `.yes` и `.no`. Название звонка и текст файла собирает `BC.callFormat` (`callTitle`, `fileText`). Проверка — `test/e2e/saved-calls-page.test.mjs` (ожидаемые тексты записаны в тесте вручную по дизайну, а не берутся из кода; скачивание — `Browser.setDownloadBehavior` через `b.cdp`) и строки про `#saved` в `popup.test.mjs`.

Напоминание, памятка, версия 0.5.0 (task 7 сохранённых расшифровок): `controller.js` (`showReminder`, единственное место показа напоминания) читает `saveTranscripts` из `chrome.storage.local` и ставит вторую строку `Transcript of this call will be saved on this computer.`; после ожидания хранилища проверяет, что звонок ещё идёт, помощник не включён, напоминание не отменено (`cancelReminder`, счётчик `reminderGen`) и не ждёт ответа включение (`turnOnsPending`: тогда напоминание откладывается, как в `onJoined`). `page-panel.js`: `white-space: pre-line` у текста плашки. Памятка — пункт 10. Проверка — `test/e2e/session-flow.test.mjs` (блоки `reminder and the saving switch` и `reminder with the saving line while sharing the screen`), `pages.test.mjs`. Перенос папки проверен отдельным одноразовым скриптом (в репозиторий не входит): результат — в `INSTALL.md`, раздел «Move the folder», и в «Прогрессе» дизайна.

Расшифровка звонка в работе: [технический дизайн](../../docs/design/02-transcription.md), прогресс — в его разделе «Прогресс». Готово: task 1 — сообщения, проверки и константы PRD «Расшифровка звонка» в `contracts.js` (`BC.TO.OFFSCREEN`, `BC.MSG.*`, `check.TranscriptSegment/UtteranceEnd/TranscriberStatus/UsageRecord`, константы расшифровки в `BC.config`), разрешения `offscreen`, `tabCapture`, `activeTab`, `alarms`, допустимый контекст журнала `offscreen` (назначать его записям скрытой страницы будет `router.js`, task 6), `BC.session.onChange(fn)`. Task 2–3 и 4а — слой расшифровки: `offscreen/assemblyai.js` (`BC.assemblyai`) — протокол AssemblyAI: временный токен, адрес сессии, классы ошибок, разбор `Turn` во фразы; `offscreen/track-stream.js` (`BC.trackStream.create`) — соединение одной дорожки без знания движка: токен, подключение, звук, переподключение, аккуратное закрытие (Soniox убран, решение владельца 02.12.2026); поддельный WebSocket для тестов — `test/helpers/fake-websocket.mjs` (`createFakeWebSocket()`). Task 6 — `background/transcript.js` (`BC.transcript`): приём `TranscriptSegment`, `UtteranceEnd`, `TranscriberStatus`; `subscribe(fn)` для PRD «Распознавание момента»; порт `live-feed` только со страницы `pages/live.html` и только в тестовом режиме; `background/usage.js` (`BC.usage`): счётчик минут по разнице нарастающих `UsageRecord`. Маршрутизатор принимает расшифровку и счётчик только от скрытой страницы; `session/get` отдаёт `transcriber` и `hasKey` (сам ключ не отдаёт). Task 8 — микрофон Meet: `main-world.js` (только главный фрейм) по аудиодорожкам от `getUserMedia` и отправителям звонка шлёт `mic/state {sending, label, detail}`; `bridge.js` передаёт его в `onMicState`; `controller.js` шлёт `{sending, label}` в фоновую часть (`MIC_STATE`), `detail` пишет в журнал. Проверка — `test/e2e/mic-state.test.mjs`. Task 9 — статус расшифровки во вкладке Meet: `TranscriberStatus` от фоновой части; шапка окна «Not hearing the call» при `connecting`/`reconnecting` дольше `STATUS_GRACE_MS` (`hint-window.js`, `status`); плашка `showNotice` (только крестик) после выключения по лимиту или ошибке (`page-panel.js`, `controller.js`). Проверка — `test/e2e/transcriber-status.test.mjs`. Task 10 — меню значка: Turn on отправляет `session/turn-on` и `getMediaStreamId` первыми в клике, потом `audio/stream-id`; нет ключа → состояние `no-key` с кнопкой Settings; строка о прошлом выключении (лимит или ошибка по `transcriber.error`); микрофон не разрешён → `pages/mic.html?tab=<id>`; Live transcript — в подвале, только в тестовом режиме. `pages/mic-permission.js` (`BC.micPermission`) — общий для меню, настроек и `mic.html`. Проверка — `test/e2e/popup.test.mjs`. Task 11 — страницы: настройки (ключ AssemblyAI, микрофон, счётчик минут, тестовый лимит), памятка (блок «Before your first call», пункт 8 — наушники), `pages/mic.html` (запрос микрофона при открытии, назад во вкладку Meet через `?tab=`), `pages/live.html` (живая лента по порту `live-feed`, только в тестовом режиме). Проверка — `test/e2e/pages.test.mjs` (включая `mic.html`), `test/e2e/live.test.mjs`. Task 7 — `background/audio-control.js` (`BC.audioControl`): запись следует за сеансом. Номер потока из меню (`audio/stream-id`, только в памяти, годен `STREAM_ID_WAIT_MS`, один раз) → ключ → скрытая страница и `audio/start` с блоком `engine` → будильник `bc-session-limit` (лимит из `BC.config`; `testSessionLimitMs` — только в тестовом режиме). Выключение: `audio/stop` (до `2 × STOP_WAIT_MS + 0,5 с`), счётчик, закрытие страницы, будильник снят, статус `stopped` (но не поверх `error`). `mic/state` хранится по каждой вкладке Meet в `chrome.storage.session` (состояние приходит при загрузке страницы, до Turn on). Пробуждение: страница без сеанса закрывается, сеанс без страницы → `error`. Флаг `devAudioOff` ставит обвязка e2e, кроме `launch({ audio: true })`. Меню ещё не шлёт `audio/stream-id` (task 10): тест шлёт его сам. Проверка — `test/unit/audio-control.test.mjs`, `test/e2e/audio-flow.test.mjs`. Статус и `audio/ended` прошлого звонка отбрасываются (`since` раньше начала сеанса; `callId`). Статус скрытой страницы — `test/unit/offscreen.test.mjs`. Task 12 — итоговая проверка кода: звук показа (`getDisplayMedia`) не считается отправкой микрофона (`mic-state.test.mjs`), при выключении скрытая страница сначала останавливает захват, `audio/ended` закрытой вкладки не даёт `error`. Версия 0.2.0.

Заглушек нет: PRD «Показ подсказки и скрытие при демонстрации экрана» готов целиком (task 1–14). Инструкция для менеджеров — `INSTALL.md`. Части: `contracts.js`, вся фоновая часть `background/` (+ `data/cardset.json`), `content/card-list.js`, `content/main-world.js`, `content/bridge.js`, `content/share-tracker.js`, `content/hint-window.js`, `content/page-panel.js`, `content/call-detector.js`, `content/controller.js`, меню значка `pages/popup.*`, памятка `pages/welcome.*` (открывается при установке, `reason: "install"`, и из меню), настройки `pages/options.*` (Test mode, журнал: Copy, Clear), общие стили страниц `pages/pages.css`.

Распознавание момента сделан, ждёт приёмки на звонке: [технический дизайн](../../docs/design/03-trigger.md), прогресс — в его разделе «Прогресс». Готово: task 1 — словари `topicKeywords` и `featureKeywords` и три карточки «Кратко» (`*.summary`) в `data/cardset.json`; карточек 12, у каждого конкурента первой идёт «Кратко». Проверка — `npm test` (словари и тексты «Кратко» закреплены в `test/unit/cardset.test.mjs`), `npm run test:e2e`: число и порядок карточек проверяют ещё `test/unit/router.test.mjs`, `test/e2e/popup.test.mjs`, `test/e2e/sw.test.mjs`. Task 2 — `background/recognizer.js` (`BC.recognizer`): правила без `chrome.*` и без `Date.now()`; проверка — `test/unit/recognizer.test.mjs`. Task 4 — `background/trigger.js` (`BC.trigger`): финальные куски дорожки → фраза по `UtteranceEnd` → правила → `BC.router.deliverShowCard` с `source: "trigger"`; сворачивание от `CardUserEvent`; сброс при любом изменении сеанса (фраза, ждавшая в очереди, в новый сеанс не уходит); журнал `trigger/decision` (текст фразы — только в тестовом режиме); проверка — `test/unit/trigger.test.mjs`. Task 3 — набор из 100 фраз (`test/unit/trigger-phrases.test.mjs`, раздел «Тесты логики»). Task 5 — итоговая проверка кода: последние слова старого звонка (скрытая страница шлёт их уже после смены сеанса) отбрасываются — чистовик, сказанный до начала текущего сеанса или при выключенном, во фразу не попадает; карточки фразы, которые не успели уйти до смены сеанса, не отправляются (`not_delivered`). Версия 0.3.0.

Режим показа сделан, ждёт приёмки на звонке: [технический дизайн](../../docs/design/05-presentation-mode.md), прогресс — в его разделе «Прогресс». Task 1 — признак режима в записи сеанса (`BC.session.setPresentation`, команда `session/presentation`, `SessionState.presentation`). Task 2 — вкладка Meet: в режиме показа подсказки разрешены при любом `ShareState`, гейт отвечает сразу (`closedWindow: false`), в окне полоса «Presentation mode», совета нет; переключение режима в середине звонка применяет правила приватности (`applyPrivacy`). Task 3 — меню значка: переключатель «Presentation mode» (`#presentation`) виден, пока помощник включён в этой вкладке; в режиме показа окно подсказок можно открыть из меню при любом `ShareState`; памятка — пункт 9. Проверка — `test/e2e/privacy-presentation.test.mjs` (входит в `npm run test:privacy`), `popup.test.mjs`, `pages.test.mjs`. Task 4 — итоговая проверка кода, версия 0.4.0.

## Правила кода

- Файлы в `extension/` — обычные скрипты, без `import`/`export`. Каждый файл: `(() => { 'use strict'; const BC = (globalThis.BC = globalThis.BC || {}); … BC.имя = {…}; })();`.
- Порядок загрузки задают manifest, `importScripts` в `sw.js` и `<script>` на страницах. `shared/contracts.js` всегда первый. В фоне форматирование сохранённых звонков загружается следующим: `shared/call-format.js`.
- Модули отдают фабрики `create(...)` или наборы функций и ничего не делают при загрузке. Действуют при загрузке только `controller.js` во вкладке и `sw.js` в фоновой части.
- `main-world.js` живёт в мире страницы Meet: без `BC`, без `chrome.*`, без глобальных имён.
- Текст в DOM — только через `textContent`. Никаких `focus()`.
- Любой вызов `chrome.*` во вкладке — в `try/catch`: после обновления плагина он бросает исключение.
- Константы — `BC.config` в `contracts.js`. Константы гейта — в `main-world.js`.
- Имена и комментарии в коде — по-английски. Без npm-зависимостей и без сборки.
- Менять договорённости (форматы сообщений и данных) — сначала в `docs/design/00-architecture.md`, потом в коде.

## Команды

Запускать из `apps/chrome-extension/`.

| Команда | Что делает |
|---|---|
| `npm test` | Тесты логики в Node (`test/unit/`) |
| `npm run test:e2e` | Проверки в настоящем Chrome for Testing (`test/e2e/`) |
| `npm run test:privacy` | Только проверки приватности (task 10) |
| `npm run setup:chrome` | Скачивает Chrome for Testing в `.cache/chrome` |
| `npm run icons` | Перерисовывает значки; только при смене значков |
| `npm run pack` | Архив для менеджеров: `dist/bc-assistant-<версия из manifest>.zip` в корне репозитория |
| `node --env-file="$HOME/.config/battlecards/assemblyai.env" tools/assemblyai-check.mjs` | Проверка AssemblyAI на настоящем сервисе (то же — `npm run check:assemblyai`, если ключ уже в окружении). Ключ — переменная `ASSEMBLYAI_API_KEY` в файле `~/.config/battlecards/assemblyai.env`, вне репозитория. Запускать вне песочницы: `say` в ней не пишет звук. Платная: три сессии по ~3 минуты звука, не запускать в цикле. Цифры — в «Прогрессе» дизайна PRD «Расшифровка звонка», task 4б |

Архив: `tools/pack.mjs` кладёт содержимое `extension/` в папку `bc-assistant/` внутри `dist/bc-assistant-<версия>.zip` (корень репозитория, `dist/` в `.gitignore`, в git не попадает). Ключ `--out <папка>` — другая папка, для тестов. Только Mac: архив собирает `ditto`. Менеджерам отдают этот архив и `INSTALL.md`. Версию поднимают в `extension/manifest.json`.

Установка для разработки: `chrome://extensions` → Developer mode → Load unpacked → папка `extension/`.

## Тесты логики

`test/helpers/load-scripts.mjs`: `loadScripts(['extension/shared/contracts.js', …])` выполняет файлы плагина в процессе теста и возвращает `globalThis.BC`. Пути — от `apps/chrome-extension/`. `node --test` запускает каждый файл тестов в своём процессе, состояние между файлами не течёт.

`test/helpers/fake-chrome.mjs` — поддельный `chrome.*` для фоновой части: хранилища в памяти, `tabs`, `action`; все вызовы пишутся в `calls`. `startServiceWorker({ storage })` грузит файлы фоновой части заново и запускает маршрутизатор. Если передать `fake.stores` прошлого запуска, получится «перезапуск» с тем же хранилищем. `beforeStart(fake)` вызывается до запуска маршрутизатора: например, чтобы вызов `chrome.*` упал. `fake.dispatch(msg, sender)` доставляет сообщение как `runtime.onMessage`; нет ответа — `NO_RESPONSE`. Отправители — `meetSender(tabId)`, `extPageSender('popup')`.

`test/unit/trigger-phrases.test.mjs` (PRD «Распознавание момента», task 3) — набор из 100 фраз. Он читает таблицу из `docs/prd/chrome-extension/trigger-phrases.md` (копии фраз в тесте нет) и прогоняет каждую фразу через `BC.recognizer` с настоящим `data/cardset.json`. Только «Что было до» для фраз 81–88 задано в самом тесте. Проверка: совпало не меньше 90 фраз из 100, и ни в одной фразе, где ожидается «—», карточка не ушла. Сообщение при падении перечисляет все несовпавшие фразы. Фразы и ожидания меняются только вместе с PRD.

## Проверки в настоящем Chrome (`test/e2e/`)

`harness.mjs` запускает Chrome for Testing без окна, с плагином. Сеть закрыта: `https://meet.google.com/*` отдаёт `fake-meet.html`, `https://demo.bc-hints.test/*` — `demo-tab.html`. Обычный Google Chrome плагин из командной строки не грузит. Chrome берётся из `CHROME_PATH`, если он задан (нет файла — ошибка, кэш не смотрим), иначе самая новая версия из `.cache/chrome`; не нашёл — тесты падают с «run npm run setup:chrome».

В песочнице ИИ-агента Chrome и скачивание не работают: `setup:chrome`, `test:e2e`, `test:privacy`, `icons` запускай вне песочницы.

```
launch({ picker: 'screen' | 'tab' | null }) → b     // screen: весь экран; tab: вкладка BC Demo Tab
b.extId, b.problems                  // ошибки плагина: фон, страницы плагина, мир плагина, код плагина в мире страницы
b.evalSW(expr)                       // в фоновой части; после остановки ждёт новый воркер
b.stopServiceWorker()                // остановить фоновую часть, как при сне (CDP ServiceWorker.stopAllWorkers); разбудит её следующее событие плагина
b.openMeet() → meet                  // поддельная Meet; #t=<n> отличает вкладки
b.openDemo() → page                  // page.eval(expr)
b.openExtPage(path, { newWindow }) → ext   // ext.eval(expr, { userGesture }), ext.close()
b.turnOn(meet) → 'gesture' | 'offer-click'
b.setTestMode(on), b.diagLog(), b.close()
b.cdp(method, params, sessionId)     // сырой CDP, например Browser.setDownloadBehavior для проверки скачивания
meet.evalMain(expr), meet.evalIso(expr, { userGesture }), meet.tabId()
meet.click({x, y}), meet.clickSelector(css), meet.clickPanelButton(label)   // настоящий клик мышью
meet.pip()   → { open, ours, mode, text }
meet.panel() → { visible, kind, text, buttons }
meet.reload()
```

`fake-meet.html`: кнопки `#present` (вкладка, `preferCurrentTab`), `#presentScreen` (`{video: true}`: при `picker: screen` — весь экран, при `picker: tab` — вкладка BC Demo Tab; `#present` при `picker: tab` не завершается — Chrome не выбирает вкладку по названию при `preferCurrentTab`), `#meetpip` (окно Meet), `#leave`; функции `stopPresent()`, `leaveCall()`, `breakHook()`; `window.__presentedAt` — когда страница получила картинку. Микрофон звонка (task 8): `muteMic()` и `unmuteMic()` — `track.enabled`, `dropMic()` — `sender.replaceTrack(null)`, `restoreMic()` — дорожку обратно; дорожка — `window.__mic`, отправитель — `window.__micSender`. `#presentAudio` — показ со звуком (`{video: true, audio: true}`; при `picker: tab` — вкладка BC Demo Tab со звуком «Tab audio»), `sendShareAudio()` — отправить звук показа в звонок отдельным отправителем. `turnOn` ждёт именно наше окно (`ours`), а не окно Meet. Если сообщение не дошло или вкладка ответила `{ok: false}`, он падает с этим текстом. Работает с task 9; в headless окно открывается путём `gesture`.

Меню значка в тестах (`popup.test.mjs`): настоящее меню Chrome без окна не открыть, поэтому `pages/popup.html` открывается как страница в отдельном окне, а вкладка передаётся явно: `BC.popup.refresh({id, url})`. Без аргумента меню берёт активную вкладку своего окна, то есть саму себя. Состояние меню — `document.body.dataset.state`: `not-call`, `reload`, `broken`, `off`, `on`, `on-closed`, `other-tab`, `no-key` (выключен и ключа AssemblyAI нет; строка о прошлом выключении — в `#reason`, `shown().reason` в тесте). Переключатель режима показа: `session/presentation` принимает сервис-воркер только от настоящего меню, у которого нет вкладки. Тестовое меню — вкладка, поэтому тест записывает сообщение и кладёт состояние через `BC.session.setPresentation`, как маршрутизатор. Настоящий клик проверяется на звонке.
