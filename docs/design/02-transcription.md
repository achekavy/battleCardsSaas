# Технический дизайн PRD 2. Расшифровка звонка

> **Статус:** готов к реализации, 02.12.2026. Решения 1–5 выбрал владелец.
>
> Что и зачем — [PRD 2](../prd/chrome-extension/02-transcription.md) вместе с [обзором эпика](../prd/chrome-extension/00-overview.md). Договорённости между частями — [архитектура плагина](00-architecture.md): дизайн их соблюдает и не меняет. Где живут части и как передают сообщения — [технический дизайн PRD 1](01-hint-display.md) и [решение 0003](../decisions/0003-extension-structure.md). Почему расшифровка устроена так — [решение 0004](../decisions/0004-transcription-in-extension.md).
>
> **Модели:** у каждого task своя строка «Модель», она же — в разделе «Прогресс». В конце весь код проверяет Opus (task 12).

## Коротко

- Звук и расшифровка живут в скрытой странице плагина (offscreen document). Там два звука — вкладка Meet (лид) и микрофон (менеджер) — и два соединения с Soniox, по одному на дорожку.
- Своего сервера нет: скрытая страница подключается к Soniox напрямую ключом из настроек. Спайк подтвердил, что Soniox пускает соединение со страницы плагина.
- Тот же клик Turn on в меню значка открывает окно подсказок и даёт плагину право записать звук вкладки. Сеанс выключился — по любой причине, в том числе при перезагрузке вкладки Meet, — запись останавливается.
- Микрофон в Meet выключен — соединение дорожки «Менеджер» закрыто и не стоит денег.
- Soniox берёт деньги за всё время, пока соединение открыто. Час звонка — около $0,24: две дорожки по $0,12.
- 12 task. Логику проверяют тесты в Node, связку — Chrome for Testing с поддельным Soniox. Отдельная проверка с настоящим Soniox — task 4, на синтезированной речи. Настоящий звонок — приёмка владельца по Definition of Done PRD 2.

## Ответы на вопросы PRD

Раздел PRD «Что уточнить в техническом дизайне». Документация Soniox прочитана 02.12.2026.

### 1. Как запускать запись звука вкладки и останавливать её при перезагрузке

- **Запуск.** Меню значка в обработчике Turn on первой строкой отправляет вкладке Meet `session/turn-on`, как в PRD 1, а второй строкой вызывает `chrome.tabCapture.getMediaStreamId({targetTabId})`. Так сработало в эксперименте 0001 (E1): Chrome разрешает записать звук вкладки только после действия с самим плагином. Номер потока уходит в фоновую часть, она передаёт его скрытой странице, а та начинает запись.
- **Остановка.** Запись привязана к сеансу помощника. Сеанс PRD 1 уже выключается при перезагрузке вкладки (новая страница присылает `page/hello`), при уходе на другой сайт и при закрытии вкладки. Выключился сеанс — фоновая часть останавливает запись и закрывает скрытую страницу. В эксперименте запись пережила перезагрузку только потому, что её никто не останавливал. Если Chrome сам оборвал запись вкладки, помощник выключается с причиной `error`.

### 2. Как подключиться к Soniox без своего сервера

- Скрытая страница открывает WebSocket `wss://stt-rt.soniox.com/transcribe-websocket` и передаёт ключ в списке протоколов: `new WebSocket(url, ["soniox-api-key", key])`. Браузер не умеет ставить заголовки WebSocket, поэтому Soniox принимает ключ так ([аутентификация WebSocket](https://docs.soniox.com/guides/websocket-authentication)). Передавать ключ в первом сообщении (`api_key`) устарело: с 15.01.2027 Soniox такие соединения не принимает.
- **Временные ключи** у Soniox есть: `POST https://api.soniox.com/v1/auth/temporary-api-key`, ключ живёт до 3600 с и может ограничивать длину потока ([документация](https://docs.soniox.com/authentication/temporary-api-keys), [API](https://docs.soniox.com/api-reference/auth/create_temporary_api_key)). Выпускать их должен сервер, который хранит основной ключ. В пилоте основной ключ и так лежит в настройках у каждого менеджера, поэтому временный ключ ничего не добавляет. Это для SaaS: сервер выдаёт временный ключ на звонок, а слой подключения получает его вместо ключа из настроек (см. «Слой подключения»).
- **Спайк 02.12.2026** (ниже, «Что проверили»): Soniox принял соединение с заголовком `Origin: chrome-extension://…` и ключом в протоколах.

### 3. Как узнать, что менеджер выключил микрофон в Meet

Публичного способа нет, а как Meet выключает микрофон, нигде не описано. Узнаём тем же способом, что и о показе экрана: перехватом внутри кода Meet (`main-world.js`). Перехват видит:

- дорожки микрофона, которые Meet получил от Chrome;
- что Meet отправляет в звонок.

Микрофон считаем включённым, только если одновременно:

- Meet отправляет в звонок живую включённую звуковую дорожку;
- живая включённая дорожка микрофона у Meet есть.

Так покрыты все очевидные способы выключения: дорожку отключают, останавливают или убирают из отправки. При сомнении микрофон не слушаем.

Риск: если Meet глушит звук иначе, слова менеджера при выключенном микрофоне попадут в ленту. Это проверка 4 DoD на звонке. Сырые признаки пишутся в журнал, чтобы после звонка было что поправить.

### 4. Хранение данных и обучение в Soniox

- Звук и текст потоковой расшифровки Soniox не хранит: «Real-time API requests are processed transiently and are not stored» ([политика приватности](https://soniox.com/policies/privacy-policy), обновлена 29.06.2026).
- На данных клиентов не обучается: «your audio and transcripts are never used to improve Soniox models or services» ([безопасность и приватность](https://docs.soniox.com/security-and-privacy)).
- В журналах Soniox нет звука и текста, только модель, длительность, токены.
- Отключать в настройках аккаунта нечего, доплачивать не нужно. Требование PRD выполнено по умолчанию.
- Регион по умолчанию — США. ЕС, Япония и Индия доступны по запросу, но нам не нужны.

### 5. За что Soniox берёт деньги

- Цена потоковой расшифровки — $0,12 за час, модель `stt-rt-v6` ([цены](https://soniox.com/pricing)). Считается в токенах:
  - звук — $2 за 1 млн токенов, около 30 000 токенов в час, в строке цен названо «Duration of audio or streaming session»;
  - текст ответа — $4 за 1 млн, около 15 000 токенов на час речи;
  - подсказка с названиями конкурентов (`context`) — тоже $4 за 1 млн, у нас это доли цента.
- **Платим за всё время открытого соединения, а не за отправленный звук:** «You are charged for the full stream duration, not just the audio processed» ([ping и keepalive](https://docs.soniox.com/stt/rt/connection-keepalive)). Значит, экономия на тишине из бэклога — это закрывать соединение на время тишины, а не просто перестать слать звук.
- Наш звонок — две дорожки, то есть два соединения: около $0,24 за час. Пока микрофон выключен, дорожка менеджера не стоит ничего (решение 3).
- Пример: 5 менеджеров по 3 часа звонков в день, 21 рабочий день — около $75 в месяц.
- Ограничения по умолчанию ([лимиты](https://docs.soniox.com/stt/rt/limits-and-quotas)): 10 одновременных потоков (то есть 5 одновременных звонков), 100 подключений в минуту, 300 минут на поток. Лимиты, кроме длины потока, повышают в консоли Soniox после пополнения счёта.
- Кончились деньги — Soniox отвечает ошибкой 402 (`organization_balance_exhausted`). В Soniox можно задать месячный бюджет проекта (ошибка `project_monthly_budget_exhausted`). Советуем владельцу его поставить: это страховка от неожиданного счёта.

### Что проверили спайком

Спайк 02.12.2026. Ключа Soniox ещё нет, поэтому проверяли то, что можно без него. Скрипты лежали во временной папке и в репозиторий не вошли.

| Что | Как | Что вышло |
|---|---|---|
| Страница плагина берёт микрофон и уменьшает частоту звука до 16 кГц прямо в Chrome | Chrome for Testing, страница плагина, тестовый микрофон Chrome, `new AudioContext({sampleRate: 16000})` | Работает: микрофон 48 кГц, звук идёт, данные не нулевые. Пересчитывать частоту своим кодом не нужно |
| Пускает ли Soniox соединение со страницы плагина и что отвечает на неверный ключ | WebSocket с `Origin: chrome-extension://…`, ключ в протоколах, заведомо неверный ключ | Соединение открылось за 0,6 с. Протокол `soniox-api-key` принят. Через 0,3 с после стартового сообщения пришёл ответ `{"error_code":401,"error_type":"unauthenticated",…}`, затем Soniox закрыл соединение с кодом 1000. Без `Origin` — то же самое |

Остальное проверяет task 4 на настоящем ключе: задержку текста, названия конкурентов, конец фразы. Проверка, за что Soniox берёт деньги, — сверка счётчика плагина с консолью Soniox после тестового звонка.

## Решения

### Выбрал владелец, 02.12.2026

| № | Вопрос | Решение | Цена |
|---|---|---|---|
| 1 | Неверный ключ или кончились деньги на счёте Soniox | Помощник выключается. На плашке Meet и в меню значка — что случилось и что сделать | Окно подсказок на секунду открывается и закрывается |
| 2 | Пропала связь с Soniox | Переподключаемся, а слова, сказанные без связи, теряем | Подсказки на слова за время обрыва не будет. Она всё равно опоздала бы. Досылку звука (режим Soniox `enable_reconnect`) не делаем: она дороже и сложнее |
| 3 | Микрофон в Meet выключен | Закрываем соединение дорожки «Менеджер», после включения открываем снова | Первые полсекунды-секунду после включения микрофона слова менеджера могут потеряться |
| 4 | Где менеджер разрешает микрофон | На памятке после установки и в настройках. Если не разрешил — при каждом Turn on открывается вкладка с запросом | Пока менеджер не разрешит, лишняя вкладка при включении. Дорожка «Лид» работает и без микрофона |
| 5 | Как ведёт себя плагин без ключа | Turn on нет, вместо него меню значка просит ввести ключ в настройках | — |

### Принял сам

| № | Решение | Что ещё рассматривал | Почему так |
|---|---|---|---|
| 6 | Звук и соединения с Soniox — в скрытой странице плагина (offscreen document) | Соединения в фоновой части | Фоновая часть не работает со звуком. Гонять звук сообщениями из страницы в фоновую часть — лишняя нагрузка. Скрытая страница живёт, пока её не закроют, и не засыпает |
| 7 | Два соединения с Soniox: «Лид» и «Менеджер» | Одно стерео-соединение. Одно общее, а говорящих различает Soniox | В ответе Soniox нет номера канала, поэтому по стерео не понять, кто говорил. Различение голосов ошибается, а PRD требует точные метки. Цена — два потока: лимит по умолчанию даёт 5 одновременных звонков |
| 8 | Ключ Soniox — основной ключ из настроек, без временных ключей | Временный ключ на каждый звонок | Без своего сервера временный ключ ничего не защищает: основной ключ уже лежит в плагине. В SaaS слой подключения получит временный ключ от сервера |
| 9 | Микрофон берём свой, по названию того, что выбран в Meet | Брать звук прямо у Meet | Передать звуковую дорожку из кода Meet в плагин нельзя. Номера устройств у Meet и у плагина разные, совпадают только названия. Не нашли по названию — микрофон по умолчанию |
| 10 | Звук вкладки после записи проигрываем менеджеру | — | Запись вкладки глушит её звук. Без проигрывания менеджер не услышит лида (эксперимент 0001, E1) |
| 11 | В Soniox шлём 16 кГц моно, 16 бит, кусками по 100 мс | 48 кГц как есть | В три раза меньше трафика на фоне видео Meet. Chrome пересчитывает частоту сам (спайк) |
| 12 | Текст отдаём фразами: черновик фразы обновляется по ходу речи, в конце фразы приходит чистовик и `UtteranceEnd` | Отдавать каждый ответ Soniox как есть | PRD 3 проще работать с целой фразой. Черновик приходит сразу, поэтому скорость не страдает |
| 13 | Конец фразы — от Soniox (`enable_endpoint_detection`, знак `<end>`), ждать не дольше 1 с паузы | Считать паузу самим | Soniox учитывает смысл, а не только тишину. 1 с вместо стандартных 2 с — ради скорости подсказки. PRD 3 может поменять `ENDPOINT_DELAY_MS` |
| 14 | Лимит 2 часа — будильник Chrome (`chrome.alarms`) | Таймер в фоновой части или в скрытой странице | Фоновая часть засыпает, её таймеры умирают. Будильник переживает засыпание |
| 15 | Лимит сработал во время показа окна или экрана — значок становится серым сразу, сообщение на плашке появится после показа | Не менять значок до конца показа | Значок меняется один раз, без мигания, как при обычном выключении. Иначе фоновой части пришлось бы знать о показе экрана |
| 16 | Счётчик минут считает отправленный звук по дорожкам | Считать время открытого соединения | Звук идёт непрерывно, пока соединение открыто, поэтому цифры почти совпадают. На тестовом звонке сверяем с консолью Soniox |
| 17 | Дорожку «Лид» слушаем с Turn on, даже если менеджер ещё не вошёл в звонок | Ждать входа в звонок | Проще, а лишние минуты до входа стоят центы. Включать заранее можно по PRD 1 |
| 18 | Название конкурентов передаём Soniox в `context.terms`, язык — `language_hints: ["en"]` | Варианты произношения в `terms` | `terms` — как слово пишется правильно. Варианты нужны распознаванию (PRD 3), а не движку |

## Где живёт каждая часть

Дополняет таблицу PRD 1 «Где живёт каждая часть».

```mermaid
flowchart LR
  subgraph Meet["Вкладка Meet"]
    M["Перехват в коде Meet<br/>+ микрофон Meet"]
    C["Контент-скрипт<br/>+ статус расшифровки, сообщения о выключении"]
    M <-- "window.postMessage" --> C
  end
  P["Меню значка<br/>Turn on → номер потока вкладки"]
  SW["Фоновая часть<br/>сеанс · управление записью · лента · счётчик · журнал"]
  OFF["Скрытая страница<br/>звук · две дорожки · соединения с Soniox"]
  S["Soniox<br/>2 WebSocket"]
  L["Живая лента<br/>тестовый режим"]
  O["Настройки, памятка,<br/>страница микрофона"]
  P -- "session/turn-on (клик)" --> C
  P -- "audio/stream-id" --> SW
  C <--> SW
  SW <--> OFF
  OFF <--> S
  SW -- "порт live-feed" --> L
  O <--> SW
```

| Часть | Где живёт | Файлы | Почему |
|---|---|---|---|
| Звук | Скрытая страница плагина | `offscreen/offscreen.html`, `offscreen/audio.js`, `offscreen/pcm-worklet.js` | Решение 6 |
| Расшифровка | Скрытая страница | `offscreen/soniox.js` (протокол Soniox, без сети), `offscreen/track-stream.js` (соединение одной дорожки), `offscreen/offscreen.js` (связывает всё) | Рядом со звуком |
| Управление записью: включить, выключить, лимит 2 часа, ошибки | Фоновая часть | `background/audio-control.js` | Подчиняется сеансу, который живёт там же |
| Текст для других частей, живая лента | Фоновая часть | `background/transcript.js` | Одна точка, куда PRD 3 подключит распознавание |
| Счётчик минут | Фоновая часть | `background/usage.js` | Хранилище доступно только ей и страницам плагина |
| Микрофон Meet: включён ли и как называется | Вкладка Meet, перехват в коде Meet | `content/main-world.js`, `bridge.js`, `controller.js` | Только изнутри Meet видно, что он шлёт в звонок |
| Статус расшифровки в окне, сообщения о выключении на плашке | Контент-скрипт | `content/controller.js`, `hint-window.js`, `page-panel.js` | Окно и плашка — там |
| Живая лента | Страница плагина в отдельной вкладке | `pages/live.html`, `live.js` | PRD 2, раздел 6 |
| Ключ, счётчик, разрешение микрофона | Настройки, памятка, страница микрофона | `pages/options.*`, `welcome.*`, `mic.*`, `mic-permission.js` | Разрешение на микрофон Chrome спрашивает только на видимой странице плагина |

### Слой подключения

Требование эпика: в PRD 4 добавятся Deepgram и AssemblyAI, а в SaaS ключ будет приходить от сервера.

- `track-stream.js` не знает про Soniox. Ему дают движок с функциями `connect(credentials)`, `startMessage(cfg)`, `createParser(...)`, `classifyError(...)`, `endMessage()`. Soniox — `BC.soniox` в `soniox.js`. PRD 4 добавит `deepgram.js` и `assemblyai.js` с теми же функциями.
- Скрытая страница не читает ключ сама: у неё есть только `chrome.runtime`. Фоновая часть кладёт ключ в `audio/start` → `engine.apiKey`. В SaaS фоновая часть положит туда временный ключ от сервера, остальное не меняется.
- Наружу расшифровка отдаёт только договорённости архитектуры: `TranscriptSegment`, `UtteranceEnd`, `TranscriberStatus`, `UsageRecord`.

## Как части обмениваются сообщениями

Каналы и конверт — из дизайна PRD 1 («Каналы», «Конверт»). Добавляется:

- `to: "offscreen"` — сообщение скрытой странице. Она отвечает только на такие. Фоновая часть узнаёт её как отправителя по адресу: `sender.url` без `?#` равен `chrome.runtime.getURL('offscreen/offscreen.html')`.
- Порт `chrome.runtime.connect({name: "live-feed"})` — живая лента подписывается на текст. Фоновая часть шлёт в порт `{type, payload}`, где `type` — `TranscriptSegment`, `UtteranceEnd` или `TranscriberStatus`.

### Каталог сообщений PRD 2

| type | Кто → кому | payload | Ответ |
|---|---|---|---|
| `audio/stream-id` | меню → sw | `{tabId, streamId}` или `{tabId, error}`. В тестовом режиме — `{tabId, source: "device"}` (только для e2e: вместо звука вкладки — тестовый микрофон Chrome) | `{ok}` |
| `mic/state` | page → sw | `{sending: boolean, label: string}` — только при изменении | `{ok}` |
| `mic/permission` | страницы плагина → sw | `{state: "granted" \| "denied" \| "prompt"}` | `{ok}` |
| `audio/start` | sw → offscreen | `{callId, lead, mic, engine}` (ниже) | `{ok, error?}` |
| `audio/mic` | sw → offscreen | `{sending, label}` | `{ok}` |
| `audio/stop` | sw → offscreen | `{}` | `{ok, usage: [UsageRecord]}` — итог по дорожкам |
| `TranscriptSegment` | offscreen → sw | `TranscriptSegment` | `{ok}` |
| `UtteranceEnd` | offscreen → sw | `UtteranceEnd` | `{ok}` |
| `TranscriberStatus` | offscreen → sw, sw → page | `TranscriberStatus` | `{ok}` |
| `UsageRecord` | offscreen → sw | `UsageRecord` | `{ok}` |
| `audio/ended` | offscreen → sw | `{track: "lead" \| "rep", why: string}` — запись звука оборвалась не по нашей команде | `{ok}` |
| `log/append` | offscreen → sw | как в PRD 1; контекст записи `offscreen` | `{ok}` |
| `session/get` (меняется) | меню → sw | `{}` | `{session, tabId, transcriber: TranscriberStatus \| null, hasKey: boolean}` |

`audio/start`:

```
{
  callId: string,
  lead: { kind: "tab", streamId: string } | { kind: "device" },
  mic: { sending: boolean, label: string },
  engine: {
    name: "soniox",
    url: BC.config.SONIOX_URL,
    model: BC.config.SONIOX_MODEL,
    apiKey: string,                     // никогда не пишется в журнал
    terms: string[],                    // CardSet.competitors[].name
    endpointDelayMs: BC.config.ENDPOINT_DELAY_MS
  }
}
```

Сообщения от скрытой страницы фоновая часть принимает, только если отправитель — скрытая страница. `mic/state` — только из главного фрейма вкладки сеанса. `audio/stream-id` — только от страниц плагина: у отправителя нет `sender.tab`, либо его адрес — страница плагина.

### Включение

```mermaid
sequenceDiagram
  actor R as Менеджер
  participant P as Меню значка
  participant C as Вкладка Meet
  participant S as Фоновая часть
  participant O as Скрытая страница
  participant X as Soniox
  R->>P: значок → Turn on
  P->>C: session/turn-on (несёт клик)
  P->>P: tabCapture.getMediaStreamId
  P->>S: audio/stream-id
  C->>S: session/start
  S-->>C: SessionState on
  S->>O: создать, audio/start
  O->>X: 2 WebSocket, стартовые сообщения
  O->>S: TranscriberStatus live
  S->>C: TranscriberStatus
  X-->>O: токены
  O->>S: TranscriptSegment, UtteranceEnd
```

`audio/stream-id` и `SessionState on` приходят в любом порядке. Фоновая часть ждёт обоих не дольше `STREAM_ID_WAIT_MS`.

## Правила

### Управление записью (фоновая часть)

Все действия — по очереди: следующее ждёт конца предыдущего.

- **Номер потока.** `audio/stream-id` запоминается в памяти фоновой части `{tabId, streamId | source | error, at}`. Он годен `STREAM_ID_WAIT_MS` и только для вкладки `tabId`.
- **Сеанс включился** (`BC.session.onChange`, новый `callId`):
  1. Ждём номер потока для вкладки сеанса, до `STREAM_ID_WAIT_MS`. Не дождались или пришла ошибка → `TranscriberStatus error/other`, `session.stop('error')`.
  2. Ключа нет → `TranscriberStatus error/bad_key`, `session.stop('error')`.
  3. Создать скрытую страницу (`chrome.offscreen.createDocument`, причины `USER_MEDIA` и `AUDIO_PLAYBACK`), отправить `audio/start` с последним `mic/state` этой вкладки. Его нет — `{sending: false, label: ""}`.
  4. Поставить будильник `bc-session-limit` на `startedAt + лимит`. Лимит — `SESSION_LIMIT_MS`. В тестовом режиме, если в настройках выбрано `testSessionLimitMs`, — оно.
- **Сеанс выключился:** `audio/stop` (ждём до `STOP_WAIT_MS`), применить итог счётчика, закрыть скрытую страницу, снять будильник, `TranscriberStatus stopped`.
- **Будильник** → `session.stop('time_limit')`.
- **`TranscriberStatus` от скрытой страницы:** запомнить в `chrome.storage.session` `transcriber`, переслать во вкладку сеанса. `state: "error"` → `session.stop('error')`.
- **`audio/ended` с `track: "lead"`** → `TranscriberStatus error/other`, `session.stop('error')`. С `rep` — только в журнал: дорожка менеджера откроется при следующем `mic/state`.
- **`mic/state`** из вкладки сеанса → запомнить; сеанс включён → `audio/mic`.
- **`mic/permission granted`** → сеанс включён → повторить последний `audio/mic`: скрытая страница попробует взять микрофон снова.
- **Пробуждение фоновой части** (`init`): скрытая страница есть, а сеанс выключен → закрыть её. Сеанс включён, а скрытой страницы нет → `session.stop('error')`: без номера потока запись не вернуть.
- При включении новый сеанс очищает `transcriber`.
- **Флаг тестов `devAudioOff`.** `chrome.storage.local.devAudioOff === true` — управление записью ничего не делает при изменениях сеанса. Нужен, чтобы e2e-проверки PRD 1 включали помощника без ключа и звука, как раньше. Обвязка e2e ставит флаг по умолчанию, проверки PRD 2 запускают Chrome с `launch({ audio: true })`. Менеджеру флаг не виден, и в плагине его ничто не ставит.

### Скрытая страница

- **Дорожка «Лид».** `getUserMedia({audio: {mandatory: {chromeMediaSource: 'tab', chromeMediaSourceId}}})` — образец `apps/experiments/0001-hint-window/src/offscreen.js`. Звук идёт в `AudioContext` по умолчанию → `destination`: менеджер слышит лида. Тот же поток — в общий `AudioContext({sampleRate: 16000})` → `AudioWorklet` `pcm-worklet.js` → куски PCM по 100 мс → `track-stream` дорожки `lead`. При `lead.kind === "device"` — `getUserMedia({audio: true})`, без проигрывания.
- **Дорожка «Менеджер».** Открывается, только пока `mic.sending === true`. Устройство — `audioinput` с тем же `label`, что прислал Meet, иначе по умолчанию. Микрофон в `destination` не подключается никогда. `mic.sending` стал `false` — закрыть соединение аккуратно (ниже), остановить дорожку микрофона. Отказ Chrome в микрофоне (`NotAllowedError`) → запись `mic/denied` в журнал, дорожка выключена, статус не меняется.
- **Статус** для `TranscriberStatus` — худшее из открытых дорожек: `error` > `reconnecting` > `connecting` > `live`. Закрытая из-за микрофона дорожка «Менеджер» не считается. `since` — когда началось текущее общее состояние. Отправляется при каждой смене общего `state` или `error`.
- **Счётчик:** `UsageRecord` по каждой дорожке раз в `USAGE_EVERY_MS` и в ответе на `audio/stop`. `audioSeconds` — сколько звука ушло в движок с начала звонка по этой дорожке, нарастающим итогом.
- **`audio/stop`:** закрыть обе дорожки аккуратно, параллельно, остановить потоки звука, закрыть `AudioContext`, ответить итогом.
- **Журнал** (`log/append`, только то, что нужно для разбора звонка): смены статуса дорожек, ошибки движка (`error_code`, `error_type`), открытие и закрытие соединений, микрофон (`sending`, найдено ли устройство по названию), чистовик фразы `transcript/final` — `{track, text, startMs, endMs, lagMs}`. Ключ — никогда.

### Соединение одной дорожки

```mermaid
stateDiagram-v2
  [*] --> connecting: start()
  connecting --> live: соединение открыто, стартовое сообщение ушло
  live --> reconnecting: обрыв или ошибка, которую можно повторить
  connecting --> reconnecting: то же
  reconnecting --> connecting: пауза прошла
  connecting --> error: ошибка без повтора
  live --> error: то же
  live --> stopped: stop()
  reconnecting --> stopped: stop()
```

- **Подключение:** `engine.connect(credentials)` → WebSocket. На `open` — стартовое сообщение, состояние `live`, счёт попыток сброшен.
- **Звук:** `pushAudio(int16)` в `live` уходит бинарным кадром, к счётчику прибавляется длительность. В другом состоянии кусок выбрасывается (решение 2).
- **Время звонка:** `wall0` соединения = `Date.now()` при отправке первого куска минус `AUDIO_CHUNK_MS`. Время токена Soniox (мс от начала звука этого соединения) + `wall0` = время по часам. Каждое новое соединение начинает свой отсчёт.
- **Повтор:** паузы `RECONNECT_MIN_MS`, ×2, не больше `RECONNECT_MAX_MS`, без конца, пока не позвали `stop()`. Для `429` пауза не меньше `RECONNECT_MAX_MS`.
- **Аккуратное закрытие** `stop()`: в `live` — `engine.endMessage()` (у Soniox пустой текстовый кадр), ждать ответа `finished` до `STOP_WAIT_MS`, затем закрыть. Черновик фразы при этом становится чистовиком: парсер отдаёт его по `flush()`.
- Таймеры и WebSocket даются снаружи, чтобы тесты подменяли их.

### Soniox: стартовое сообщение

```json
{
  "model": "stt-rt-v6",
  "audio_format": "pcm_s16le",
  "sample_rate": 16000,
  "num_channels": 1,
  "language_hints": ["en"],
  "context": { "terms": ["Mindbox", "Smartico", "Optimove"] },
  "enable_endpoint_detection": true,
  "max_endpoint_delay_ms": 1000
}
```

Ключа в сообщении нет: он в протоколах соединения (`["soniox-api-key", apiKey]`). `terms` пустой → `context` не отправляем.

### Soniox: ответы → договорённости

Ответ Soniox: `{tokens: [{text, start_ms, end_ms, is_final, …}], final_audio_proc_ms, total_audio_proc_ms, finished?, error_code?, error_type?, error_message?}`. Чистовые токены приходят один раз и больше не меняются. Черновые Soniox присылает заново в каждом ответе, и они могут меняться.

Парсер — `BC.soniox.createParser({track, wall0, now})`, по одному на соединение. Он держит текущую фразу: чистовые токены, пришедшие с конца прошлой фразы, плюс черновые из последнего ответа.

1. В ответе есть `error_code` → `{error: {code, type}}`, сегментов нет.
2. Токены `<end>` и `<fin>` в текст не идут. `<end>` закрывает фразу.
3. После каждого ответа, если текст фразы изменился, — `TranscriptSegment` с `isFinal: false` и текстом фразы целиком. Текст — склейка `text` токенов как есть (Soniox сам ставит пробелы), обрезанная по краям.
4. `<end>` → `TranscriptSegment` с `isFinal: true` и текстом всей фразы, затем `UtteranceEnd {track, at: now()}`. Пустая фраза — ни того, ни другого.
5. `flush()` при закрытии — как `<end>`, если в фразе есть текст.
6. `startMs` — `wall0 + start_ms` первого токена фразы, `endMs` — `wall0 + end_ms` последнего, `receivedAt` — `now()`, `engine: "soniox"`.
7. **Задержка** для журнала: у каждого токена запоминаем, когда он появился впервые, черновым или чистовым. Ключ — `start_ms`. `lagMs` чистовика — медиана по токенам фразы `(впервые появился − (wall0 + end_ms))`. Это «через сколько после сказанного слова оно появилось в тексте»: PRD требует не больше секунды. Парсер отдаёт его в `finals` рядом с сегментами, а не в `TranscriptSegment`.

**Что это значит для получателя (PRD 3, живая лента):** черновик дорожки заменяет её прошлый черновик. Чистовик закрывает фразу. Следующий черновик — уже новая фраза.

### Ошибки Soniox

Кадр ошибки приходит после открытия соединения, и Soniox сразу закрывает соединение. Источник — [каталог ошибок](https://docs.soniox.com/api-reference/errors).

| Что пришло | Повторять | `TranscriberStatus.error` |
|---|---|---|
| 401 `unauthenticated` | Нет | `bad_key` |
| 403 `permission_denied` (у ключа нет прав на расшифровку) | Нет | `bad_key` |
| 402 любой (`organization_balance_exhausted`, `…_monthly_budget_exhausted`) | Нет | `no_funds` |
| 400 любой (ошибка в нашем стартовом сообщении) | Нет | `other` |
| 403 `temp_api_key_session_expired` (SaaS) | Да | `other` |
| 408, 413, 500, 503 | Да | `other` |
| 429 (лимит потоков или подключений) | Да, пауза не меньше `RECONNECT_MAX_MS` | `other` |
| Соединение закрылось без кадра ошибки, ошибка сети | Да | `network` |

При повторе состояние `reconnecting`, `error` — последняя причина. Без повтора — `state: "error"`: фоновая часть выключает помощника.

### Микрофон Meet (перехват)

`main-world.js`, только главный фрейм.

- Обёртка `MediaDevices.prototype.getUserMedia`: тот же `this`, аргументы и ответ. Запоминает звуковые дорожки ответа и их `clone()` в `WeakRef`.
- Раз в `MIC_POLL_MS` (500 мс, константа в файле) по известным `RTCPeerConnection`, которые не закрыты: `pc.getSenders()`.
- `sending = true`, если одновременно:
  - есть звуковой отправитель с дорожкой `readyState === "live"` и `enabled === true`;
  - есть дорожка микрофона Meet `live` и `enabled`.

  Иначе `false`.
- `label` — название первой живой включённой дорожки микрофона Meet, иначе `""`.
- Изменились `sending` или `label` → `mic/state {sending, label, detail}`. `detail` — сырые признаки для журнала: `{senders: [{enabled, readyState, isMeetMic}], mics: [{enabled, readyState}]}`.
- Ошибки внутри обёрток и опроса глотаются: поведение Meet не меняется.

`bridge` передаёт `mic/state` в `onMicState`. Контроллер шлёт `mic/state {sending, label}` в фоновую часть, а `detail` — в журнал.

### Статус расшифровки во вкладке Meet

- Вкладка хранит последний `TranscriberStatus`. Раз в секунду (существующий таймер) проверяет: `state` — `connecting` или `reconnecting` дольше `STATUS_GRACE_MS` → в шапке окна «Not hearing the call. Reconnecting…» и жёлтая точка (`data-status="problem"`). Иначе шапка как в PRD 1.
- Окно закрыто или пустое (показ экрана) — ничего не меняется. Правила приватности PRD 1 не трогаем.
- Сеанс выключился с `stopReason` `time_limit` или `error` → сообщение на плашке, `kind: "stopped"`, только крестик, без таймера. При показе окна или экрана плашка скрыта, сообщение появится после показа. Это уже умеет плашка PRD 1. Исчезает при включении помощника. Текст для `error` — по последнему `TranscriberStatus.error`, его нет — как `other`.

### Меню значка

Дополняет таблицу «Меню значка» дизайна PRD 1.

| Что видит меню | Текст | Кнопки |
|---|---|---|
| Выключен, ключа нет | Add your Soniox key in Settings to use the assistant. | Settings (главная) |
| Выключен, в прошлый раз выключился по лимиту или ошибке | Assistant is off. + строка ниже — тот же текст, что на плашке | Turn on |

Turn on:

1. Первой строкой обработчика — `session/turn-on` во вкладку, как в PRD 1.
2. Второй — `chrome.tabCapture.getMediaStreamId({targetTabId: tabId})`.
3. Затем `audio/stream-id` в фоновую часть: номер потока или ошибка.
4. `navigator.permissions.query({name: 'microphone'})` не `granted` → `chrome.tabs.create({url: 'pages/mic.html?tab=<tabId>'})`.
5. Меню закрывается только после шагов 3 и 4.

В тестовом режиме — кнопка Live transcript: открывает `pages/live.html`.

### Разрешение микрофона

- `pages/mic-permission.js` — `BC.micPermission = { state(), request() }`.
  - `request()` — `getUserMedia({audio: true})`, сразу остановить дорожки. Результат — `mic/permission` в фоновую часть.
  - `state()` — `navigator.permissions.query`.
- **Памятка:** блок Before your first call, кнопка Allow microphone.
- **Настройки:** строка Microphone: Allowed / Not allowed и кнопка Allow microphone.
- **Страница `mic.html`** сама вызывает `request()` при открытии.
  - `granted` → Done и через 1,5 с переход во вкладку Meet из `?tab=` (`chrome.tabs.update` и `chrome.windows.update`) и закрытие страницы.
  - `denied` → объяснение, как разрешить.

### Тексты интерфейса

Русский — для владельца, в плагине — английский.

| Где | По-русски | В плагине |
|---|---|---|
| Окно: шапка, расшифровка не работает | Не слышу звонок. Переподключаюсь… | Not hearing the call. Reconnecting… |
| Плашка: лимит | Помощник выключился: прошло 2 часа. Включите снова, если звонок продолжается | The assistant turned off: 2 hours have passed. Turn it on again if the call is still going. |
| Плашка: неверный ключ | Помощник выключился: ключ Soniox неверный. Введите новый ключ в настройках BC и включите снова | The assistant turned off: the Soniox key is wrong. Enter a new key in BC Settings, then turn it on again. |
| Плашка: нет денег | Помощник выключился: на счёте Soniox нет денег. Попросите того, кто дал ключ, пополнить счёт | The assistant turned off: the Soniox account is out of funds. Ask whoever gave you the key to top it up. |
| Плашка: другая ошибка | Помощник выключился: расшифровка перестала работать. Включите снова | The assistant turned off: speech recognition stopped working. Turn it on again. |
| Меню: нет ключа | Введите ключ Soniox в настройках | Add your Soniox key in Settings to use the assistant. |
| Меню: тестовый режим | Живая лента | Live transcript |
| Настройки: ключ | Ключ Soniox; Сохранить; сохранён, кончается на …abcd | Soniox key; Save; Saved. Ends with …abcd |
| Настройки: микрофон | Микрофон: разрешён / не разрешён | Microphone: Allowed / Not allowed. Кнопка Allow microphone |
| Настройки: счётчик | Минуты Soniox: последний звонок — Лид N, Менеджер N; декабрь 2026 — … | Soniox minutes. Last call: Lead 12.5 · Manager 11.0. December 2026: Lead 230.0 · Manager 190.0 |
| Настройки: тестовый лимит (только в тестовом режиме) | Лимит сеанса для проверки | Session limit for testing: 2 hours / 2 minutes |
| Страница микрофона | Помощнику нужен микрофон, чтобы слышать вас на звонке. Chrome спросит — выберите «Разрешать при посещении сайта» | BC assistant needs your microphone to hear what you say on calls. When Chrome asks, choose "Allow while visiting the site". |
| Страница микрофона: готово | Готово, можно вернуться к звонку | Done. You can go back to your call. |
| Страница микрофона: запрещено | Микрофон для BC запрещён. Нажмите значок слева от адреса, включите микрофон и обновите страницу | The microphone is blocked for BC assistant. Click the icon on the left of the address bar, allow Microphone, then reload this page. |
| Памятка: пункт 8 | Звоните в наушниках: без них расшифровка может путать, кто говорит | Use headphones: without them the assistant may mix up who is speaking. |
| Памятка: блок | Перед первым звонком: разрешите микрофон; введите ключ Soniox в настройках | Before your first call: 1. Allow the microphone (кнопка Allow microphone). 2. Add the Soniox key: BC menu → Settings. |
| Живая лента | Живая лента (тестовый режим) | BC assistant: live transcript (test mode). Строка: `12:03:04 Lead: text (0.6 s)` |

## Данные

Дополняет таблицу «Где хранятся данные» в архитектуре и «Данные» в дизайне PRD 1.

| Данные | Где | Сколько живут | Кто пишет |
|---|---|---|---|
| Ключ Soniox | `chrome.storage.local`, `sonioxKey` | Пока не заменят | Настройки |
| Счётчик минут | `chrome.storage.local`, `usage`: `{lastCall: {callId, startedAt, byEngine: {soniox: {lead, rep}}}, month: {ym: "2026-12", byEngine: {…}}}`, секунды | Последний звонок и текущий месяц. Новый месяц обнуляет `month` | `background/usage.js` |
| Тестовый лимит сеанса | `chrome.storage.local`, `testSessionLimitMs` | Пока не переключат. Действует только в тестовом режиме | Настройки |
| Флаг тестов «без записи» | `chrome.storage.local`, `devAudioOff` | Только в профиле Chrome for Testing | Обвязка e2e |
| Последний статус расшифровки | `chrome.storage.session`, `transcriber` | До следующего включения | Управление записью |
| Номер потока вкладки | Память фоновой части | До `STREAM_ID_WAIT_MS` | Управление записью |
| Звук | Память скрытой страницы | Пока идёт сеанс | — |
| Текст | Память скрытой страницы и ленты; журнал — только чистовики и только в тестовом режиме | До конца звонка или до очистки журнала | — |

**Счётчик.** `UsageRecord` нарастающий, поэтому фоновая часть прибавляет к месяцу разницу с прошлым значением этой дорожки в `lastCall`, а не само значение. Запись с `callId`, отличным от `lastCall.callId`, — только в журнал. Новый `callId` при включении начинает новый `lastCall`. Месяц — по местному времени компьютера.

## Константы

В `BC.config` (`shared/contracts.js`).

| Имя | Значение | Зачем |
|---|---|---|
| `SESSION_LIMIT_MS` | 7 200 000 | Лимит сеанса, 2 часа |
| `TEST_SESSION_LIMIT_MS` | 120 000 | Тестовый лимит 2 минуты, проверка 8 DoD |
| `STATUS_GRACE_MS` | 5000 | Через сколько показывать «не слышу» |
| `STREAM_ID_WAIT_MS` | 5000 | Ждать номер потока вкладки |
| `STOP_WAIT_MS` | 1500 | Ждать аккуратного закрытия |
| `ASR_SAMPLE_RATE` | 16000 | Частота звука для движка |
| `AUDIO_CHUNK_MS` | 100 | Кусок звука |
| `RECONNECT_MIN_MS`, `RECONNECT_MAX_MS` | 500, 5000 | Паузы переподключения |
| `USAGE_EVERY_MS` | 10 000 | Как часто слать счётчик |
| `ENDPOINT_DELAY_MS` | 1000 | Пауза до конца фразы у Soniox |
| `SONIOX_URL` | `wss://stt-rt.soniox.com/transcribe-websocket` | Тесты подменяют через `evalSW` |
| `SONIOX_MODEL` | `stt-rt-v6` | `stt-rt-v5` Soniox убирает 15.12.2026 |

## Структура кода

Новое и меняющееся относительно PRD 1.

```
apps/chrome-extension/
  extension/
    manifest.json           + permissions: offscreen, tabCapture, activeTab, alarms
    shared/contracts.js     + сообщения PRD 2, проверки TranscriptSegment, UtteranceEnd, TranscriberStatus, UsageRecord, константы
    background/
      sw.js                 + importScripts transcript.js, usage.js, audio-control.js
      session.js            + onChange(fn)
      router.js             + обработчики PRD 2, порт live-feed, контекст журнала offscreen
      diag-log.js           + контекст offscreen
      transcript.js         новый: приём текста, лента, подписка для PRD 3
      usage.js              новый: счётчик минут
      audio-control.js      новый: скрытая страница, номер потока, лимит, ошибки
    offscreen/
      offscreen.html        новый: contracts.js, soniox.js, track-stream.js, audio.js, offscreen.js
      offscreen.js          новый: сообщения, дорожки, статус, счётчик
      audio.js              новый: звук вкладки и микрофона → куски PCM
      pcm-worklet.js        новый: AudioWorklet, Float32 → Int16, по 100 мс
      soniox.js             новый: протокол Soniox без сети
      track-stream.js       новый: соединение одной дорожки
    content/
      main-world.js         + микрофон Meet
      bridge.js             + onMicState
      controller.js         + mic/state, TranscriberStatus, сообщения о выключении
      hint-window.js        + статус в шапке
      page-panel.js         + showNotice
    pages/
      popup.*               + номер потока, нет ключа, прошлое выключение, разрешение микрофона, Live transcript
      options.*             + ключ, микрофон, счётчик, тестовый лимит
      welcome.*             + блок перед первым звонком, пункт 8
      mic.html, mic.js      новые: запрос микрофона
      mic-permission.js     новый: общий для памятки, настроек и mic.html
      live.html, live.js    новые: живая лента
  test/
    helpers/fake-soniox.mjs новый: поддельный Soniox на localhost
    helpers/fake-websocket.mjs  новый: WebSocket для тестов в Node
  tools/soniox-check.mjs    новый: проверка на настоящем Soniox
```

Правила кода — из дизайна PRD 1 («Правила кода»). Дополнительно:

- В скрытой странице из `chrome.*` есть только `chrome.runtime`. Всё остальное — через фоновую часть.
- Ключ Soniox не попадает в журнал, в `console.*`, в сообщения об ошибках и в тексты тестов. Тесты используют поддельный ключ `test-key`.
- `pcm-worklet.js` живёт в потоке звука: без `BC`, без `chrome.*`.

## Как проверяем

1. **Логика** — `npm test`: протокол Soniox, соединение дорожки с поддельным WebSocket и таймерами, счётчик, лента, сеанс.
2. **Связка** — `npm run test:e2e`.
   - Chrome for Testing с плагином и поддельный Soniox на `localhost`: обвязка закрывает сеть для всего, кроме `localhost`.
   - Звук — тестовый микрофон Chrome (`--use-fake-device-for-media-stream`, писк).
   - Звук вкладки в headless не записать: меню значка нельзя нажать. Поэтому e2e идёт путём `audio/stream-id {source: "device"}`, который работает только в тестовом режиме.
3. **Приватность** — `npm run test:privacy` после каждого task: PRD 2 меняет код вкладки Meet.
4. **Настоящий Soniox** — `npm run check:soniox`, task 4. Синтезированная речь macOS (`say`): названия конкурентов, задержка, конец фразы, неверный ключ. Нужен ключ, поэтому в `npm test` не входит.
5. **Звонок** — владелец, по Definition of Done PRD 2.

Как и в PRD 1, в песочнице ИИ-агента Chrome не запускается: `test:e2e`, `test:privacy` и `check:soniox` — вне песочницы.

## Task

Пути — от `apps/chrome-extension/`.

**Что читать перед task.** Документ длинный, целиком его читать не нужно.

1. Всегда: раздел «Прогресс» этого документа, [PRD 2](../prd/chrome-extension/02-transcription.md), [обзор эпика](../prd/chrome-extension/00-overview.md), [архитектуру](00-architecture.md), `apps/chrome-extension/README.md` (правила кода, команды, обвязка тестов) и здесь — «Структура кода» с правилами под ней.
2. Свой task целиком.
3. Разделы из строки «Прочитать». Если нужного не хватает, сначала поищи здесь и в [дизайне PRD 1](01-hint-display.md), потом спроси владельца; не выдумывай.

Начало task в новом треде: «Выполни task N из docs/design/02-transcription.md. Порядок работы — в .bb/AGENTS.md, раздел «Как выполнять task».»

После каждого task проходят `npm test`, `npm run test:e2e` и `npm run test:privacy`. Падает тест PRD 1 — это ошибка нового кода, а не повод менять тест.

### Task 1. Подготовка кода PRD 1: договорённости, разрешения, журнал, сеанс

**Модель:** Sonnet 5.5 high — механические добавления по точному описанию, всё проверяют тесты.

**Прочитать:** «Каталог сообщений PRD 2», «Константы», «Данные»; в архитектуре — `TranscriptSegment`, `UtteranceEnd`, `TranscriberStatus`, `UsageRecord`, `SessionState`; в дизайне PRD 1 — «Каталог сообщений PRD 1», «Сеанс».

**Что сделать.** Добавить в общий код всё, на что опираются следующие task. Поведение PRD 1 не меняется.

**Файлы.**

- Менять: `extension/shared/contracts.js`, `extension/manifest.json`, `extension/background/diag-log.js`, `extension/background/session.js`, `test/unit/contracts.test.mjs`, `test/unit/manifest.test.mjs`, `test/unit/session.test.mjs`, `README.md`.
- Не трогать: `content/`, `pages/`.

- `contracts.js`:
  - `BC.TO.OFFSCREEN = 'offscreen'`;
  - в `BC.MSG` — все `type` из «Каталога сообщений PRD 2»: `AUDIO_STREAM_ID`, `MIC_STATE`, `MIC_PERMISSION`, `AUDIO_START`, `AUDIO_MIC`, `AUDIO_STOP`, `TRANSCRIPT_SEGMENT`, `UTTERANCE_END`, `USAGE_RECORD`, `AUDIO_ENDED`;
  - `check.TranscriptSegment`, `check.UtteranceEnd`, `check.TranscriberStatus`, `check.UsageRecord` — поля и значения строго по архитектуре;
  - константы из «Константы» — в `BC.config`.
- `manifest.json`: `permissions` — `["storage", "offscreen", "tabCapture", "activeTab", "alarms"]`. `manifest.test.mjs` проверяет ровно этот набор и `host_permissions` — ровно Meet.
- `diag-log.js`: контекст `offscreen` в списке допустимых.
- `session.js`: `onChange(fn)`. `fn(publicState, full, prev)` вызывается после каждого сохранённого изменения состояния: включение, выключение с любой причиной. Не вызывается, если состояние не изменилось. Сеанс не ждёт `fn`: вызов без `await`, после записи в хранилище. Ошибка в `fn` (в том числе отклонённый Promise) ловится и пишется в `console.error`, не ломает очередь сеанса. `full` и `prev` — полное состояние после и до изменения, с `tabId` и `pageId`: при выключении `prev` говорит, какая вкладка и какой звонок закончились. Каждый слушатель получает свои копии.

**Проверка.** `npm test`:

- примеры договорённостей из архитектуры проходят проверки; `track: "both"`, `isFinal: "yes"`, `state: "dead"`, отрицательные `audioSeconds` — ошибки;
- `onChange`: включение → один вызов с `on`; выключение `time_limit` через `BC.session.stop` → вызов с `stopReason: "time_limit"`; повторный `start` той же вкладки и страницы — вызова нет; падающий слушатель не мешает следующему включению.

Также `npm run test:e2e` и `npm run test:privacy`.

**Чего не делать.** Не добавлять разрешений сверх списка, не трогать `host_permissions`. Не менять существующие сообщения и константы PRD 1.

### Task 2. Soniox: стартовое сообщение и разбор ответов

**Модель:** Opus 5.5 high — от этого разбора зависят и подсказки PRD 3, и цифры задержки.

**Прочитать:** «Слой подключения», «Soniox: стартовое сообщение», «Soniox: ответы → договорённости», «Ошибки Soniox»; в архитектуре — `TranscriptSegment`, `UtteranceEnd`, `TranscriberStatus`.

**Что сделать.** `offscreen/soniox.js` — всё про протокол Soniox, без сети и таймеров.

**Файлы.**

- Создать: `extension/offscreen/soniox.js`, `test/unit/soniox.test.mjs`.

`BC.soniox`:

- `connect({url, apiKey}, WebSocketImpl = WebSocket) → WebSocket` — `new WebSocketImpl(url, ['soniox-api-key', apiKey])`, `binaryType = 'arraybuffer'`;
- `startMessage({model, terms, endpointDelayMs}) → string` — JSON по «Soniox: стартовое сообщение»;
- `endMessage() → ''` — пустой текстовый кадр;
- `classifyError({code, type} | null) → {retry: boolean, error: 'bad_key' | 'no_funds' | 'network' | 'other', minDelayMs?}` — `null` означает закрытие без кадра ошибки. Таблица «Ошибки Soniox»;
- `createParser({track, wall0, now}) → { feed(jsonText) → {segments, utteranceEnds, finals, error?, finished?}, flush() → {segments, utteranceEnds, finals} }` — правила «Soniox: ответы → договорённости». `finals` — по записи `{track, text, startMs, endMs, lagMs}` на каждый чистовик, готовые данные для `transcript/final` в журнал: `lagMs` в `TranscriptSegment` нет. Порядок между массивами — по номеру: i-й чистовик в `segments`, `utteranceEnds[i]` и `finals[i]` — одна фраза.

**Проверка.** `npm test`, `soniox.test.mjs`. Ответы Soniox — записанные вручную JSON в формате документации:

- три ответа с растущим черновиком → три черновика с растущим текстом. Повтор того же ответа — сегмента нет;
- чистовые токены и `<end>` → один чистовик с текстом всей фразы и `UtteranceEnd`. `<end>` и `<fin>` нет в тексте;
- следующий ответ начинает новую фразу: текст без прошлой;
- `startMs`, `endMs` = `wall0 + start_ms/end_ms`; `lagMs` по подставленному `now` — медиана;
- `flush()` с черновиком → чистовик; пустая фраза → ничего;
- кадр 401, 402, 403 `permission_denied`, 400, 503, 429, `null` → классы из таблицы;
- `startMessage` без конкурентов — без `context`; ключа в стартовом сообщении нет;
- каждый сегмент проходит `check.TranscriptSegment`.

**Чего не делать.** Никакой сети и таймеров. Не класть ключ в стартовое сообщение. Не придумывать поля ответа Soniox, которых нет в документации.

### Task 3. Соединение одной дорожки

**Модель:** Opus 5.5 high — переподключение и деньги: соединение, которое не закрылось, стоит денег.

**Прочитать:** «Соединение одной дорожки», «Ошибки Soniox», «Слой подключения», «Константы».

**Что сделать.** `offscreen/track-stream.js` — жизнь одного соединения, не зависящая от движка. Поддельный WebSocket для тестов.

**Файлы.**

- Создать: `extension/offscreen/track-stream.js`, `test/helpers/fake-websocket.mjs`, `test/unit/track-stream.test.mjs`.

`BC.trackStream.create({track, engine, credentials, cfg, WebSocketImpl, now, timers, onSegment, onUtteranceEnd, onStatus, onUsage, log})`. Возвращает `{ start(), pushAudio(int16Array), stop() → Promise, status(), audioSeconds() }`.

- `engine` — объект с функциями `BC.soniox`; `credentials` — `{url, apiKey}`; `cfg` — для `startMessage`.
- Результат `feed`/`flush` отдаётся по порядку фраз: каждый чистовик из `segments` → сразу его `UtteranceEnd` (`utteranceEnds[i]` для i-го чистовика) и запись `transcript/final` (`finals[i]`), потом следующие сегменты. Один ответ Soniox может закрыть фразу и начать следующую: `UtteranceEnd` после черновика новой фразы сломает PRD 3.
- `wall0` известен только с первым отправленным куском — тогда и создаётся парсер. Кадр, пришедший раньше, может быть только ошибкой (401 приходит сразу после `open`): ошибку парсер разбирает, не трогая `wall0`.
- `onStatus({state, error?, since})` — при каждой смене состояния дорожки.
- `onUsage(audioSeconds)` — раз в `USAGE_EVERY_MS` и в `stop()`.
- `timers` — `{setTimeout, clearTimeout, setInterval, clearInterval}`, по умолчанию глобальные.
- `log(type, data)` — без ключа.

`fake-websocket.mjs`: класс с `url`, `protocols`, `sent[]`, `readyState`; тест вызывает `open()`, `message(data)`, `serverClose(code)`, `fail()`.

**Проверка.** `npm test`, `track-stream.test.mjs`, с `mock.timers`:

- `start()` → `connecting`; `open()` → стартовое сообщение первым кадром, `live`;
- `pushAudio` в `live` уходит, в `connecting` и `reconnecting` — нет; `audioSeconds` растёт только от отправленного;
- обрыв без кадра ошибки → `reconnecting` с `network`, попытки через 500, 1000, 2000, 4000, 5000, 5000 мс;
- после успешного `open()` паузы снова с 500 мс;
- кадр 401 → `error`/`bad_key`, повторов нет; 503 → повтор; 429 → первая пауза не меньше 5000 мс;
- `stop()` в `live` → пустой текстовый кадр, ответ `finished` → закрыто, `onUsage` вызван, черновик стал чистовиком; нет ответа — закрыто через `STOP_WAIT_MS`;
- `stop()` в `reconnecting` → таймер снят, новых соединений нет;
- ответ «чистовые + `<end>` + черновик» → вызовы по порядку: `onSegment` чистовика, `onUtteranceEnd`, `onSegment` черновика;
- ключа нет ни в одном вызове `log`.

**Чего не делать.** Не копить звук, пока нет соединения (решение 2). Не переподключаться после `stop()`. Не знать в этом файле про Soniox.

### Task 4. Проверка на настоящем Soniox

**Модель:** Opus 5.5 high — первая встреча с настоящим движком, результат меняет следующие task.

**Прочитать:** «Ответы на вопросы PRD», «Что проверили спайком», «Soniox: стартовое сообщение», «Soniox: ответы → договорённости»; в обзоре эпика — «Тестовые данные» (таблица произношений).

**Перед стартом — владелец.** Аккаунт Soniox (раздел «Как владелец готовит Soniox»). Ключ агент запрашивает командой `bb secret request SONIOX_API_KEY … --write-env <папка хранилища треда>/.env`. Ключ не вставляют в чат, файл — вне репозитория.

**Что сделать.** Скрипт, который проверяет `soniox.js` и `track-stream.js` на настоящем Soniox. Записать результат.

**Файлы.**

- Создать: `tools/soniox-check.mjs`.
- Менять: `package.json` — `"check:soniox": "node tools/soniox-check.mjs"`; `README.md` — как запускать; этот дизайн — заметки в «Прогрессе» и, если что-то не так, исправления в разделах Soniox.

`tools/soniox-check.mjs`:

- Ключ — только из `process.env.SONIOX_API_KEY`. Запуск — `node --env-file=<путь> tools/soniox-check.mjs`. Ключа нет — понятная ошибка.
- Грузит `contracts.js`, `soniox.js`, `track-stream.js` через `test/helpers/load-scripts.mjs`. WebSocket — встроенный в Node.
- Речь — `say -v Samantha --data-format=LEI16@16000 -o <tmp>.wav "<фраза>"`. 35 фраз:
  - по 10 на каждого конкурента, название в разных местах фразы, например «Optimove is cheaper», «we also looked at Mindbox last year»;
  - 5 фраз без названий, но со словами `smart`, `optimal`, `mind`.
- Шлёт звук кусками по 100 мс в реальном времени, паузы 1,5 с между фразами. Одно соединение на весь прогон, затем аккуратное закрытие.
- Печатает:
  - для каждого конкурента — сколько фраз из 10 дали название или его вариант из `cardset.json` (`aliases`, без учёта регистра);
  - медиану и максимум `lagMs`;
  - сколько пришло `UtteranceEnd`;
  - `audioSeconds`;
  - ложные названия во фразах без них.
- Второй прогон: ключ `wrong-key` → ожидается `bad_key` от `classifyError`.

**Проверка.** Скрипт отработал. Каждый конкурент узнан не меньше чем в 9 фразах из 10. Медиана задержки — не больше 1000 мс. Неверный ключ → `bad_key`. Не проходит — записать цифры в «Прогресс» и спросить владельца, а не подгонять пороги. Цена прогона — меньше цента.

**Чего не делать.** Не печатать и не логировать ключ, не класть его в репозиторий, в аргументы команды и в `.env` внутри репозитория. Не запускать скрипт в цикле: каждый прогон стоит денег.

### Task 5. Скрытая страница: звук и две дорожки

**Модель:** Opus 5.5 high — звук звонка: ошибка здесь глушит лида или шлёт микрофон, когда он выключен.

**Прочитать:** «Где живёт каждая часть», «Каталог сообщений PRD 2», «Скрытая страница», «Соединение одной дорожки», «Как проверяем»; образец — `apps/experiments/0001-hint-window/src/offscreen.js`.

**Что сделать.** Скрытая страница: принимает `audio/start`, `audio/mic`, `audio/stop`; пишет звук; ведёт две дорожки; шлёт текст, статус и счётчик в фоновую часть. Поддельный Soniox для e2e.

**Файлы.**

- Создать: `extension/offscreen/offscreen.html`, `offscreen.js`, `audio.js`, `pcm-worklet.js`, `test/helpers/fake-soniox.mjs`, `test/e2e/offscreen.test.mjs`.
- Менять: `test/e2e/harness.mjs` — опция `launch({ fakeMediaUi: true })` добавляет `--use-fake-ui-for-media-stream`; `test/unit/manifest.test.mjs` — скрипты `offscreen.html` существуют, `contracts.js` первый; `README.md`.

- `audio.js` — `BC.audio`:
  - `startLead({kind, streamId}, onChunk) → {stop(), onEnded(fn)}`;
  - `startMic(label, onChunk) → Promise<{stop(), found: boolean}>`;
  - `onChunk(Int16Array)` — 100 мс при 16 кГц.

  Один общий `AudioContext({sampleRate: ASR_SAMPLE_RATE})` и `audioWorklet.addModule(chrome.runtime.getURL('offscreen/pcm-worklet.js'))`. Звук вкладки — ещё и в обычный `AudioContext` → `destination`.
- `pcm-worklet.js`: копит 1600 отсчётов, переводит в Int16 с ограничением [-1, 1] и отдаёт `port.postMessage(buffer, [buffer])`.
- `offscreen.js` — правила «Скрытая страница». На каждую дорожку `BC.trackStream`, события → сообщения `to: "sw"`.
- `fake-soniox.mjs` — сервер WebSocket на `http.createServer` и событии `upgrade`, без зависимостей: рукопожатие (`Sec-WebSocket-Accept`, протокол `soniox-api-key`), кадры клиента с маской, длины 7/16/64 бита, текст, двоичные, закрытие.
  - API: `start() → {url, port}`, `connections` (у каждой: `startMessage`, `audioBytes`, `closed`), `say(connIndex, text)` (черновик, затем чистовик и `<end>`), `errorNext(code, type)` (следующее соединение получит кадр ошибки), `dropAll()`, `refuse(on)`, `stop()`.
  - Ключ `test-key` — иначе кадр 401.

**Проверка.** `npm run test:e2e`, `offscreen.test.mjs`. Через `b.evalSW`: создать скрытую страницу и слушатель сообщений, подменить `BC.config.SONIOX_URL` на адрес поддельного Soniox, отправить `audio/start` с `lead: {kind: "device"}`, `mic: {sending: true, label: "Fake Audio Input 1"}`, `apiKey: "test-key"`. Что должно получиться:

- два соединения, стартовые сообщения по «Soniox: стартовое сообщение», звук идёт (`audioBytes` растёт ~32 000 в секунду на дорожку);
- `say(0, "Optimove is cheaper")` → в фоновой части черновик и чистовик `track: "lead"`, `UtteranceEnd`; `say(1, …)` → `rep`;
- `audio/mic {sending: false}` → соединение `rep` закрыто, статус `live`; снова `true` → новое соединение;
- `dropAll()` + `refuse(true)` → через ~5 с `TranscriberStatus reconnecting`; `refuse(false)` → `live`;
- `errorNext(402, "organization_balance_exhausted")` при новом подключении → `error`/`no_funds`;
- `audio/stop` → оба соединения закрыты аккуратно, в ответе два `UsageRecord`;
- `b.problems` пуст, ключа нет в консоли.

**Чего не делать.** Не подключать микрофон к `destination`. Не держать соединение `rep` при `sending: false`. Не использовать в скрытой странице `chrome.*` кроме `chrome.runtime`. Не трогать фоновую часть: это task 7.

### Task 6. Фоновая часть: текст, лента, счётчик минут

**Модель:** Sonnet 5.5 high — понятная логика с тестами.

**Прочитать:** «Каталог сообщений PRD 2», «Данные» (счётчик), «Скрытая страница» (журнал), «Soniox: ответы → договорённости» (абзац «Что это значит для получателя»).

**Что сделать.** Приём `TranscriptSegment`, `UtteranceEnd`, `UsageRecord` от скрытой страницы; подписка для PRD 3; порт живой ленты; счётчик минут.

**Файлы.**

- Создать: `extension/background/transcript.js`, `extension/background/usage.js`, `test/unit/transcript.test.mjs`, `test/unit/usage.test.mjs`.
- Менять: `background/router.js`, `background/sw.js` (`importScripts`), `test/helpers/fake-chrome.mjs` (`runtime.onConnect`, порты), `test/unit/router.test.mjs`, `README.md`.

- `transcript.js` — `BC.transcript`:
  - `accept(type, payload)` проверяет договорённость;
  - `subscribe(fn) → unsubscribe` — для PRD 3;
  - порт `live-feed`: только со страницы `pages/live.html` и только в тестовом режиме, иначе порт закрывается. Получает `TranscriptSegment`, `UtteranceEnd`, `TranscriberStatus`.

  Текст в журнал не пишет: чистовики пишет скрытая страница.
- `usage.js` — `BC.usage`: `startCall({callId, startedAt})`, `apply(UsageRecord)`, `read()`. Правила — «Данные», абзац «Счётчик».
- `router.js`:
  - `TranscriptSegment`, `UtteranceEnd`, `UsageRecord` — только от скрытой страницы;
  - `log/append` от неё — с контекстом `offscreen`;
  - `onConnect` подписывается синхронно в `start()`;
  - `session/get` добавляет `transcriber` (из `chrome.storage.session`) и `hasKey`.

**Проверка.** `npm test`:

- `usage.test.mjs`:
  - нарастающие записи 10, 20, 30 с → месяц +30, не +60;
  - две дорожки отдельно;
  - запись чужого `callId` не меняет цифры;
  - новый месяц обнуляет `month`, `lastCall` — новый звонок;
- `transcript.test.mjs`: подписчик получает сегменты; неверный сегмент отбрасывается; порт ленты без тестового режима закрыт, с ним — получает сообщения;
- `router.test.mjs`: сегмент не от скрытой страницы отклоняется; `session/get` отдаёт `hasKey` и `transcriber`.

Также `npm run test:e2e` и `npm run test:privacy`.

**Чего не делать.** Не писать текст звонка в журнал без тестового режима. Не отправлять в ленту без тестового режима. Не хранить текст в `chrome.storage`.

### Task 7. Фоновая часть: управление записью

**Модель:** Opus 5.5 high — деньги и сеанс: запись, которая не остановилась, стоит денег и нарушает приватность.

**Прочитать:** «Включение», «Управление записью (фоновая часть)», «Каталог сообщений PRD 2», «Константы», «Данные»; в дизайне PRD 1 — «Сеанс».

**Что сделать.** `background/audio-control.js`: связать сеанс со скрытой страницей, номер потока, лимит 2 часа, ошибки, микрофон.

**Файлы.**

- Создать: `extension/background/audio-control.js`, `test/unit/audio-control.test.mjs`, `test/e2e/audio-flow.test.mjs`.
- Менять: `background/router.js` (`audio/stream-id`, `mic/state`, `mic/permission`, `TranscriberStatus`, `audio/ended`; `alarms.onAlarm` синхронно в `start()`; `BC.audioControl.init()` после `BC.session.init()`), `background/sw.js`, `test/helpers/fake-chrome.mjs` (`offscreen`, `alarms`, `runtime.getContexts`), `test/e2e/harness.mjs` (флаг `devAudioOff` по умолчанию, `launch({ audio: true })` — без него; `offscreen.test.mjs` из task 5 перевести на `audio: true`), `README.md`.

`BC.audioControl`: `init()`, `onStreamId(...)`, `onMicState(tabId, state)`, `onMicPermission(state)`, `onTranscriberStatus(status)`, `onAudioEnded(...)`, `onAlarm(alarm)`. Подписка на `BC.session.onChange` — в `init()`. Ключ — из `chrome.storage.local.sonioxKey`, названия конкурентов — из `BC.cardset.load()`. Правила — «Управление записью».

**Проверка.**

- `npm test`, `audio-control.test.mjs` с поддельным `chrome`:
  - номер потока до и после включения → `audio/start` один раз;
  - нет номера 5 с → `stop('error')`;
  - нет ключа → `stop('error')` и `transcriber.error === "bad_key"`;
  - выключение → `audio/stop`, `closeDocument`, будильник снят;
  - будильник → `stop('time_limit')`;
  - тестовый лимит действует только в тестовом режиме;
  - `TranscriberStatus error` → `stop('error')` и статус во вкладке;
  - `mic/state` чужой вкладки игнорируется;
  - пробуждение со скрытой страницей при выключенном сеансе → закрыта.
  - `devAudioOff: true` → включение не трогает запись и не выключает сеанс.
- `npm run test:e2e`, `audio-flow.test.mjs`: `launch({ audio: true })`, поддельные Meet и Soniox, тестовый режим. Остальные e2e PRD 1 проходят без изменений благодаря флагу.
  - `b.turnOn(meet)` и `audio/stream-id {source: "device"}` → соединение с поддельным Soniox, во вкладке `TranscriberStatus live`;
  - `say` → сегмент в подписчике `BC.transcript`;
  - `meet.reload()` → не позже чем через 3 с соединения закрыты, скрытой страницы нет;
  - тестовый лимит 2 минуты (подменить `BC.config.TEST_SESSION_LIMIT_MS` на 30 000, если будильник Chrome позволяет; иначе вызвать `onAlarm`) → `time_limit`, скрытая страница закрыта;
  - `errorNext(401)` → помощник выключен, `stopReason: "error"`.
- `npm run test:privacy`.

**Чего не делать.** Не держать состояние только в переменных там, где оно должно пережить засыпание: сеанс и `transcriber` — в хранилище. Не подписываться на события после `await`. Не принимать `source: "device"` без тестового режима. Не писать ключ в журнал и в сообщения об ошибках.

### Task 8. Вкладка Meet: микрофон

**Модель:** Opus 5.5 high — меняет `main-world.js`, где живёт приватность PRD 1.

**Прочитать:** «Ответы на вопросы PRD», вопрос 3; «Микрофон Meet (перехват)»; в дизайне PRD 1 — «Перехват ↔ контент-скрипт», task 5 «Чего не делать».

**Что сделать.** Перехват микрофона Meet и передача `mic/state` в фоновую часть. Это правка кода PRD 1.

**Файлы.**

- Менять: `extension/content/main-world.js`, `extension/content/bridge.js`, `extension/content/controller.js`, `test/e2e/fake-meet.html` (в звонке — `getUserMedia({audio: true})`, дорожка в `RTCPeerConnection`; функции `muteMic()`, `unmuteMic()` через `track.enabled`, `dropMic()` через `sender.replaceTrack(null)`), `README.md`.
- Создать: `test/e2e/mic-state.test.mjs`.

**Проверка.** `npm run test:e2e`, `mic-state.test.mjs`:

- в звонке → `mic/state {sending: true, label: "Fake Default Audio Input"}` в фоновой части (слушатель через `evalSW`);
- `muteMic()` → `false` не позже чем через 1 с; `unmuteMic()` → `true`; `dropMic()` → `false`;
- `leaveCall()` → `false`;
- в журнале тестового режима — `detail`;
- поведение звонка не изменилось: поддельная Meet получила ту же дорожку от `getUserMedia`.

`npm run test:privacy` и весь `test:e2e` проходят.

**Чего не делать.** Не менять ответы `getUserMedia` и отправку звука Meet. Не бросать исключений из обёрток. Не пользоваться `BC` и `chrome.*` в `main-world.js`. Не трогать перехват показа экрана и гейт.

### Task 9. Вкладка Meet: статус расшифровки и сообщения о выключении

**Модель:** Opus 5.5 high — окно и плашка подчиняются правилам приватности PRD 1.

**Прочитать:** «Статус расшифровки во вкладке Meet», «Тексты интерфейса»; в дизайне PRD 1 — «Что делает плагин при каждом ShareState», «Плашка на странице Meet», task 10 «Чего не делать».

**Что сделать.** Шапка окна показывает «не слышу», если расшифровка не работает дольше 5 с. Плашка сообщает о выключении по лимиту и по ошибке. Это правка кода PRD 1.

**Файлы.**

- Менять: `extension/content/controller.js` (сообщение `TranscriberStatus`; проверка раз в секунду; сообщение при `SessionState off` с `time_limit` и `error`; убрать его при включении), `extension/content/hint-window.js` (модель окна получает `status: "ok" | "problem"`; шапка и `body.dataset.status`), `extension/content/page-panel.js` (`showNotice({kind, text})` — только крестик), `test/e2e/hint-window.test.mjs`, `test/e2e/page-panel.test.mjs`.
- Создать: `test/e2e/transcriber-status.test.mjs`.

**Проверка.** `npm run test:e2e`, `transcriber-status.test.mjs`. Сообщения во вкладку — из фоновой части через `chrome.tabs.sendMessage`:

- `reconnecting` → 4 с шапка обычная, через 6 с — «Not hearing the call. Reconnecting…»; `live` → снова обычная;
- `SessionState off` `time_limit` → окно закрыто, на плашке текст лимита;
- `TranscriberStatus error/bad_key`, затем `off` `error` → текст про ключ;
- то же во время показа всего экрана (`picker: 'screen'`) → плашки нет; `stopPresent()` → текст появился;
- Turn on → сообщение исчезло.

`npm run test:privacy` и весь `test:e2e` проходят.

**Чего не делать.** Не показывать ничего при `choosing`, `window`, `screen`, `unknown`. Не открывать окно ради сообщения. Не ждать фоновую часть в коде приватности.

### Task 10. Меню значка: запуск записи, ключ, микрофон

**Модель:** Opus 5.5 high — запись звука держится на правильном порядке вызовов в клике.

**Прочитать:** «Включение», «Меню значка», «Разрешение микрофона», «Каталог сообщений PRD 2» (`audio/stream-id`, `session/get`), «Тексты интерфейса»; в дизайне PRD 1 — «Меню значка», task 11 «Чего не делать».

**Что сделать.** Turn on получает номер потока вкладки и проверяет микрофон; состояние «нет ключа»; строка о прошлом выключении; Live transcript в тестовом режиме. Это правка кода PRD 1.

**Файлы.**

- Менять: `extension/pages/popup.html`, `popup.js`, `popup.css`, `test/e2e/popup.test.mjs`.
- Создать: `extension/pages/mic-permission.js` (по «Разрешение микрофона»; страницы подключат его в task 11).

- `turnOn(tabId)`: порядок из «Меню значка». `getMediaStreamId` в headless упадёт («not invoked») — это нормально: в фоновую часть уходит `{tabId, error}`. Меню закрывается после отправки `audio/stream-id` и проверки микрофона.
- `load()`: выключен и `hasKey === false` → `no-key`. Выключен и `session.stopReason` `time_limit` или `error` → строка ниже по `transcriber.error`.
- `BC.popup` для проверок дополняется: `refresh` различает `no-key`.

**Проверка.** `npm run test:e2e`, `popup.test.mjs`:

- без ключа → `no-key`, кнопка Settings, Turn on нет;
- с ключом → Turn on; `turnOn` с `userGesture` → окно открыто (как в PRD 1) и в фоновую часть пришёл `audio/stream-id` (с `error` в headless);
- `fakeMediaUi` и микрофон не разрешён → открылась вкладка `mic.html?tab=<id>`. Если в Chrome for Testing микрофон всегда разрешён, проверить ветку подменой `navigator.permissions.query` и записать в «Прогресс»;
- после `time_limit` → строка про 2 часа;
- тестовый режим → кнопка Live transcript.

Тесты PRD 1 в `popup.test.mjs` проходят без изменения ожиданий, кроме того, что состояние `off` теперь требует ключ (добавить ключ в подготовку).

**Чего не делать.** Ничего до отправки `session/turn-on` и `getMediaStreamId`: никаких `await`, проверок ключа и микрофона. Не закрывать меню до отправки `audio/stream-id`.

### Task 11. Страницы: настройки, памятка, микрофон, живая лента, инструкция

**Модель:** Sonnet 5.5 high — страницы и тексты по точному описанию, всё проверяют тесты.

**Прочитать:** «Разрешение микрофона», «Тексты интерфейса», «Данные», «Как части обмениваются сообщениями» (порт `live-feed`), «Soniox: ответы → договорённости» (абзац «Что это значит для получателя»); в дизайне PRD 1 — task 12, task 13.

**Что сделать.** Ключ Soniox, разрешение микрофона, счётчик минут и тестовый лимит в настройках. Блок «перед первым звонком» и пункт 8 в памятке. Страница микрофона. Живая лента. Обновлённая инструкция.

**Файлы.**

- Менять: `extension/pages/options.html`, `options.js`, `options.css`, `welcome.html` (+ скрипт), `INSTALL.md`, `test/e2e/pages.test.mjs`, `test/unit/manifest.test.mjs` (если проверяет скрипты страниц), `README.md`.
- Создать: `extension/pages/mic.html`, `mic.js`, `welcome.js`, `live.html`, `live.js`, `live.css`, `test/e2e/live.test.mjs`.

- Настройки:
  - ключ — поле `type=password`, Save записывает `sonioxKey` (обрезав пробелы), рядом «Saved. Ends with …» и последние 4 символа;
  - микрофон — состояние и кнопка;
  - счётчик — из `usage`, минуты с одним знаком после запятой, обновляется по `storage.onChanged`;
  - в тестовом режиме — выбор 2 hours / 2 minutes в `testSessionLimitMs`.
- Памятка: 8 пунктов (пункт 8 — наушники), блок Before your first call с кнопкой Allow microphone.
- `mic.html` — по «Разрешение микрофона».
- Живая лента `live.html`:
  - порт `live-feed`; строка фразы — время начала, Lead или Manager, текст, задержка `(receivedAt − endMs)` в секундах;
  - черновик серым заменяет прошлый черновик своей дорожки, чистовик фиксирует строку;
  - сверху — текущий `TranscriberStatus`; не больше 500 строк; автопрокрутка вниз, если пользователь не прокрутил вверх;
  - без тестового режима — Test mode is off.
- `INSTALL.md`, после закрепления значка — два шага: разрешить микрофон на памятке (выбрать "Allow while visiting the site") и ввести ключ Soniox из письма владельца в Settings. Предупредить: ключ никому не пересылать.

**Проверка.** `npm run test:e2e`:

- `pages.test.mjs`:
  - памятка: 8 пунктов, кнопка микрофона;
  - настройки: Save сохраняет ключ, на странице видны только последние 4 символа;
  - счётчик показывает подставленный `usage`;
  - тестовый лимит виден только в тестовом режиме;
  - `mic.html` с `fakeMediaUi` → Done.
- `live.test.mjs`: `launch({ audio: true })`, поддельные Meet и Soniox, тестовый режим, включение как в task 7. `say` на дорожке лида → строка Lead, сначала черновик, потом чистовик; на дорожке менеджера → Manager; без тестового режима строк нет.

**Чего не делать.** Не показывать ключ целиком после сохранения и не писать его в журнал и консоль. Не хранить ключ где-то кроме `chrome.storage.local`. Не сохранять текст ленты в хранилище. Текст в DOM — только через `textContent`.

### Task 12. Проверка кода и подготовка к звонку

**Модель:** Opus 5.5 high — проверка кода после Sonnet, деньги и приватность.

**Прочитать:** весь этот документ, включая «Как владелец проверяет на звонке»; весь PRD 2; в дизайне PRD 1 — «Правила», «Как владелец проверяет на звонке».

**Что сделать.** Свежим взглядом проверить код PRD 2, исправить найденное, дважды прогнать все проверки, собрать архив.

**Файлы.** Любые в `apps/chrome-extension/` — по находкам. В этом дизайне — заметки.

1. `/code-review high` по изменениям с commit этого дизайна. Особое внимание:
   - запись и соединения закрываются при любом выключении сеанса, в том числе после засыпания фоновой части;
   - нет `await` до `session/turn-on` и `getMediaStreamId` в меню;
   - ключ нигде не логируется;
   - микрофон не проигрывается и не отправляется при `sending: false`;
   - приватность PRD 1 не задета;
   - нет `innerHTML`.
2. Исправить найденное, на каждую ошибку — тест.
3. `npm test`, `npm run test:e2e`, `npm run test:privacy` — два раза подряд без падений. `npm run check:soniox` — один раз, если ключ доступен.
4. Поднять версию в `manifest.json` до `0.2.0`, `npm run pack`. Сверить «Как владелец проверяет на звонке» с тем, что получилось.

**Проверка.** Все проверки зелёные два прогона подряд, архив собран, в заметках — что нашла проверка кода.

**Чего не делать.** Не менять поведение продукта без правки PRD. Не ослаблять тесты.

## Как владелец готовит Soniox

Нужно к task 4. Около 10 минут.

1. Зарегистрироваться на [console.soniox.com](https://console.soniox.com), пополнить счёт. Для пилота хватит $10–20.
2. Создать проект, например BC pilot. Регион — по умолчанию (США).
3. В проекте задать месячный бюджет $30 (решение владельца, 02.12.2026): если плагин где-то не остановит запись, деньги не уйдут. Бюджет кончился — помощник выключается с сообщением «нет денег»; тогда поднять бюджет в консоли.
4. Создать ключ API с правом только на расшифровку. Агенту ключ передаётся через запрос bb, не в чате. Менеджерам — вместе с инструкцией.

## Как владелец проверяет на звонке

После task 12.

1. Поставьте архив по `INSTALL.md` поверх PRD 1: замените папку и обновите плагин в `chrome://extensions`. На памятке разрешите микрофон, в настройках введите ключ.
2. Настройки → Test mode. В меню значка → Live transcript: откроется лента. Её вкладку держите рядом.
3. «Лид» — телефон в том же звонке. Менеджер — в наушниках.
4. Пройдите таблицу Definition of Done PRD 2:
   - для проверки 8 в настройках выберите лимит 2 minutes;
   - для проверки 5 выключите Wi-Fi на 10 секунд.
5. Заново пройдите проверки приватности PRD 1: показ вкладки, весь экран.
6. После звонка:
   - настройки → Copy, журнал — в чат треда;
   - сверьте минуты в настройках с консолью Soniox (Usage). Это проверка ответа на вопрос 5: за что Soniox берёт деньги.

## Известные ограничения

Для раздела памятки и честного DoD.

- Слова, сказанные без связи с Soniox, теряются.
- Первые полсекунды-секунду после включения микрофона слова менеджера могут не попасть в текст.
- Как Meet выключает микрофон, мы определили сами: проверяется на звонке.
- При лимите 2 часа во время показа окна или экрана значок становится серым сразу, сообщение — после показа.
- Одновременно — не больше 5 звонков на команду, пока Soniox не повысит лимит.

## Что передаём PRD 3 и 4

- **PRD 3.**
  - Текст — `BC.transcript.subscribe(fn)` в фоновой части, `fn(type, payload)` для `TranscriptSegment` и `UtteranceEnd`.
  - Черновик дорожки заменяет прошлый, чистовик закрывает фразу («Soniox: ответы → договорённости»).
  - Пауза до конца фразы — `ENDPOINT_DELAY_MS`.
  - Задержку и текст на звонке видно в журнале (`transcript/final`, `lagMs`).
- **PRD 4.**
  - Запасной движок — новый файл в `offscreen/` с функциями `BC.soniox` («Слой подключения»).
  - `TranscriberStatus` и правила повтора уже есть. Переключение на запасной движок решит дизайн PRD 4: например, по `reconnecting` дольше N секунд.

## Предложение для архитектуры

Архитектура оставила подробности Soniox на этот дизайн. Договорённости не менялись, но три уточнения нужны PRD 3 и 4. Владелец согласовал, 02.12.2026, и они перенесены в [00-architecture.md](00-architecture.md):

1. `TranscriptSegment`: черновик дорожки заменяет прошлый черновик, чистовик закрывает фразу, текст — вся фраза целиком.
2. `TranscriberStatus` — общее состояние обеих дорожек: худшее из открытых.
3. `UsageRecord.audioSeconds` — нарастающий итог с начала звонка.

## Прогресс

☐ не начат · ◐ в работе · ☑ готов, проверка прошла.

| № | Task | Модель | Статус | Заметки |
|---|---|---|---|---|
| 1 | Подготовка кода PRD 1: договорённости, разрешения, журнал, сеанс | Sonnet 5.5 high | ☑ | 02.12.2026. `npm test` 140, e2e 119, privacy 19 — зелёные. Сверх списка файлов дописан тест в `test/unit/router.test.mjs` (контекст `offscreen` журнала). Старый тест «config constants» в `contracts.test.mjs` сравнивал весь `BC.config`; теперь он сверяет только ключи PRD 1 (значения те же), константы PRD 2 — в новом тесте. `onChange` вызывается из `save()`: при замене сеанса в другой вкладке слушатель получит два вызова — `off` (`user`), затем `on`. Текст `TranscriptSegment.text` проверка допускает пустым. **Проверка кода 02.12.2026 (Opus 5.5 high, commit 34f1636).** Тест «config constants» был ослаблен под код: сверял только ключи PRD 1, лишний ключ или опечатка в имени константы не ловились. Вернул сверку всего `BC.config` (PRD 1 + PRD 2) одним `deepEqual`. `onChange` теперь передаёт третий аргумент `prev` — состояние до изменения: при выключении слушатель знает вкладку и `callId` закончившегося сеанса (нужно task 7 для `TranscriberStatus stopped`, в том числе после пробуждения). Каждый слушатель получает свои копии. Добавлены тесты: `prev` при выключении, замена сеанса в другой вкладке (`off` старой вкладки, потом `on`), изоляция копий; каждый проверен поломкой кода. Отклонено: проверки не запрещают пустой `text` и `endMs < startMs` — архитектура этого не требует. **Для task 7:** сеанс не ждёт слушателя, поэтому `off` и `on` при замене вкладки приходят подряд; управление записью ставит действия в свою очередь синхронно, прямо в слушателе, иначе закрытие старой скрытой страницы и снятие будильника пересекутся с запуском новой. `npm test` 143, e2e 119, privacy 19 — зелёные. |
| 2 | Soniox: стартовое сообщение и разбор ответов | Opus 5.5 high | ☑ | 02.12.2026. `npm test` 155 (из них `soniox.test.mjs` 12), e2e 119, privacy 19 — зелёные. Формат ответов сверен с [документацией Soniox](https://docs.soniox.com/api-reference/stt/websocket-api) 02.12.2026: поля совпадают с дизайном; у `<end>` и `<fin>` нет `start_ms/end_ms`, во времени фразы они не участвуют; ответ `finished` приходит с пустым `tokens`. **Дополнение к интерфейсу:** `feed` и `flush` возвращают ещё `finals: [{track, text, startMs, endMs, lagMs}]` — запись журнала `transcript/final` на каждый чистовик; `lagMs` — целые мс, `null`, если у токенов нет времени. Решил сам: ответ без черновиков стирает прошлый черновик — парсер отдаёт черновик с пустым `text` (Soniox каждый раз шлёт все текущие черновики). 403 с любым типом, кроме `temp_api_key_session_expired`, → `bad_key` без повтора; коды вне таблицы → повтор, `other`. **Для task 3:** после `finished` вызывать `flush()` — он отдаст чистовые токены, которые пришли без `<end>`; `for (const f of finals) log('transcript/final', f)`. **Проверка кода 02.12.2026 (Opus 5.5 high, commit 8493f51).** Код соответствует дизайну, ошибок в разборе не нашёл; тесты считают ожидания независимо от кода (медиану `lagMs` сверил вручную). Документация Soniox перечитана: коды ошибок, `<end>`/`<fin>`, ключ в протоколах, пустой `tokens` у `finished` — совпадают. Не подтвердилось «перед `finished` Soniox переводит всё в чистовые»: документация этого не обещает. Убрал из заметки и комментария теста; код от этого не зависит — `flush()` закрывает и черновик. Найдено: отдельные массивы `segments` и `utteranceEnds` теряют порядок — ответ «чистовик + `<end>` + черновик» task 3 мог бы отдать как «чистовик, черновик, `UtteranceEnd`», а `UtteranceEnd` закрывает свою фразу. Интерфейс не менял: в task 2 закрепил соответствие по номеру (i-й чистовик ↔ `utteranceEnds[i]` ↔ `finals[i]`), в task 3 — порядок вызовов и пункт проверки, там же — когда создавать парсер (`wall0` известен с первым куском). Добавлены тесты: две фразы в одном ответе — соответствие чистовиков, `utteranceEnds` и `finals`; исчезнувший черновик → черновик с пустым `text` (решение автора не было покрыто). Каждый проверен поломкой кода. `npm test` 157 — зелёный; e2e и privacy не перезапускал: код плагина не менялся, только тест и документ. |
| 3 | Соединение одной дорожки | Opus 5.5 high | ☐ | |
| 4 | Проверка на настоящем Soniox | Opus 5.5 high | ☐ | Нужен аккаунт Soniox владельца |
| 5 | Скрытая страница: звук и две дорожки | Opus 5.5 high | ☐ | |
| 6 | Фоновая часть: текст, лента, счётчик минут | Sonnet 5.5 high | ☐ | |
| 7 | Фоновая часть: управление записью | Opus 5.5 high | ☐ | |
| 8 | Вкладка Meet: микрофон | Opus 5.5 high | ☐ | |
| 9 | Вкладка Meet: статус расшифровки и сообщения о выключении | Opus 5.5 high | ☐ | |
| 10 | Меню значка: запуск записи, ключ, микрофон | Opus 5.5 high | ☐ | |
| 11 | Страницы: настройки, памятка, микрофон, живая лента, инструкция | Sonnet 5.5 high | ☐ | |
| 12 | Проверка кода и подготовка к звонку | Opus 5.5 high | ☐ | |
