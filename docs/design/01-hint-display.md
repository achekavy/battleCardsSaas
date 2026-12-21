# Технический дизайн Показ подсказки и скрытие при демонстрации экрана

> **Статус:** реализован, 02.12.2026: task 1–14 готовы, ждёт приёмки владельца на звонке. Решения 1–3 выбрал владелец.
>
> Что и зачем — [PRD «Показ подсказки и скрытие при демонстрации экрана»](../prd/chrome-extension/hint-display.md) вместе с [обзором эпика](../prd/chrome-extension/00-overview.md). Договорённости между частями — [архитектура плагина](00-architecture.md): дизайн их соблюдает и не меняет. Опора — [эксперимент 0001](../experiments/0001-hint-window.md) и его [тестовый плагин](../../apps/experiments/0001-hint-window/README.md). Почему плагин устроен так — [решение 0003](../decisions/0003-extension-structure.md).
>
> **Модели:** у каждого task своя строка «Модель», она же — в разделе «Прогресс». В конце весь код проверяет Opus (task 14).

## Коротко

- Плагин — новая папка `apps/chrome-extension/`. Код тестового плагина эксперимента — образец: берём то, что сработало на звонке. Варианты B–D и чек-лист не переносим.
- Менеджер в звонке нажимает значок BC → Turn on. Открывается окно подсказок поверх всех окон.
- Карточки пока вызывает тестовое меню. В PRD «Распознавание момента» распознавание будет отдавать ту же команду `ShowCard`.
- Пока менеджер выбирает, что показать, окно пустое. Выбрал вкладку — карточки возвращаются. Выбрал окно или весь экран — плагин закрывает окно и придерживает картинку экрана для Meet, пока окно не закроется, плюс 0,25 с. После показа предлагает вернуть окно одним кликом и говорит, сколько подсказок было скрыто.
- 14 task. У каждого автоматическая проверка: тесты логики в Node и проверки в настоящем Chrome на поддельной странице Meet. Настоящий звонок — приёмка владельца по Definition of Done PRD «Показ подсказки и скрытие при демонстрации экрана».

## Решения

### Выбрал владелец, 30.11.2026

| № | Вопрос | Решение | Цена |
|---|---|---|---|
| 1 | Как включать помощника | Значок BC → кнопка Turn on в меню значка. Там же — выключить, вернуть окно, памятка, настройки, тестовые карточки | Два клика вместо одного. Зато способ проверен на звонке, и в PRD «Расшифровка звонка» тот же клик запустит запись звука. Один клик — в [бэклоге](../backlog.md) |
| 2 | Куда ставить новую карточку | Под уже развёрнутые: старые сверху, новые снизу | Когда приходит третья, сворачивается та, о которой дольше всех не говорили (уточнено 01.12.2026), и оставшаяся карточка поднимается на её место. PRD «Показ подсказки и скрытие при демонстрации экрана» уточнён |
| 3 | Язык инструкции для менеджеров | Английский, как интерфейс | — |

### Принял сам

| № | Решение | Что ещё рассматривал | Почему так |
|---|---|---|---|
| 4 | Окно подсказок — плавающее окно Chrome (Document Picture-in-Picture), открываем со страницы Meet | Боковая панель | [Решение 0001](../decisions/0001-hint-surface.md), подтверждено экспериментом |
| 5 | Плавающее окно Meet не трогаем: вариант A эксперимента | Не давать Meet открывать своё окно (B) | Пока наше окно открыто, Chrome сам не открывает окно Meet. B — в бэклоге |
| 6 | О демонстрации узнаём, перехватывая запрос Meet к экрану внутри кода страницы | Искать признаки в интерфейсе Meet | Перехват видит начало показа ещё до выбора и точно знает, что выбрали: 13 показов из 13. Интерфейс Meet меняется без предупреждения |
| 7 | Пока менеджер выбирает, окно пустое. При показе окна или экрана закрываем окно и придерживаем картинку для Meet, пока окно не закроется, плюс 0,25 с. Ниже это «гейт» | Закрывать окно сразу, как только начался выбор | Тогда при показе вкладки, главном сценарии демо, окно не вернулось бы без клика. Гейт проверен: 8 показов из 8, окно закрывалось за 0,17–0,25 с до того, как Meet получал картинку |
| 8 | Включать помощника можно только во вкладке Meet. В другой вкладке меню предлагает перейти в Meet | Включать из любой вкладки | В PRD «Расшифровка звонка» Chrome разрешит записать звук вкладки Meet, только если значок нажали на ней самой |
| 9 | Включать можно и до входа в звонок | Только в звонке | Не зависим от того, верно ли плагин понял, что звонок начался. Напоминание при входе всё равно появится, если помощник выключен |
| 10 | Плашка на странице Meet появляется, только когда есть что сказать. На время выбора и показа окна или экрана она скрыта, при показе вкладки видна | Плашка всегда на экране, как в эксперименте | Меньше шума. При показе вкладки лид видит только её. Предполагаем, что Meet не даёт показать саму вкладку Meet: в эксперименте такого не было |
| 11 | Значок: цветной — помощник включён, серый — выключен. Меняется только при включении и выключении | Надпись ON на значке, мигание | Менеджер видит, что помощник включён, даже когда окно закрыто. Во время показа значок сам не меняется |
| 12 | Крестик окна подсказок не выключает помощника: плагин предлагает вернуть окно | Крестик выключает | Окно закрывает и сам Meet (пункт «Картинка в картинке»), и это не выключение. Отличить одно от другого плагин не может. Выключают в меню значка. 01.12.2026, по проверке кода Opus: Clear писал `diagLog: []` в хранилище напрямую, и пачка, которую фоновая часть в это время записывала, возвращала старые записи (тест это прятал за `sleep` и `flush`). Теперь Clear — сообщение `log/clear` (добавлено в каталог), фоновая часть чистит через `BC.diagLog.clear()` в той же очереди и выбрасывает ждущие записи; принимает только от страницы настроек. Настройки открываются во вкладке (`options_page`), поэтому `logContext` узнаёт их по адресу, а не по `sender.tab` (раньше их записи помечались бы `page`). Поле журнала перезаписывается, только если текст изменился, с сохранением прокрутки и выделения. Если `testMode` не сохранился, переключатель возвращается к сохранённому значению. «1 event» вместо «1 events». Тест Clear теперь кликает, пока пачка ждёт записи, и падал на старом коде (4 записи вместо 0). `npm test`: 126 из 126, `npm run test:e2e`: 118 из 118 (вне песочницы) |
| 13 | Плагин поставили или обновили, когда вкладка Meet уже была открыта, — меню просит обновить вкладку | Подключаться к открытой вкладке на ходу | Перехват надёжен, только если запущен раньше кода Meet. Это пункт 7 раздела 5 PRD «Показ подсказки и скрытие при демонстрации экрана» |
| 14 | Журнал событий в тестовом режиме: окно, демонстрация, карточки, сеанс. Без текста звонка | Без журнала | В эксперименте журнал нашёл то, чего не видно глазами. Менеджеры тестовый режим не включают |
| 15 | Плагин без сборки: Chrome грузит файлы прямо из папки. Проверки — встроенный в Node запуск тестов и Chrome for Testing | TypeScript и сборщик | Меньше инструментов. Нельзя случайно пойти на звонок со старой сборкой |
| 16 | Лимит сеанса 2 часа и показ состояния расшифровки — в PRD «Расшифровка звонка» | Сделать сейчас | В PRD «Показ подсказки и скрытие при демонстрации экрана» нет расшифровки и расходов. Формат сообщений готов: `SessionState.stopReason = "time_limit"`, `TranscriberStatus` |

## Где живёт каждая часть

Архитектура оставила это на этот дизайн.

```mermaid
flowchart LR
  subgraph Meet["Вкладка Meet"]
    M["Перехват в коде Meet<br/>main-world.js"]
    C["Контент-скрипт<br/>слежение · окно · плашка · звонок"]
    M <-- "window.postMessage" --> C
  end
  W["Окно подсказок<br/>рисует контент-скрипт"]
  C --> W
  SW["Фоновая часть<br/>сеанс · маршрутизатор · набор карточек · журнал"]
  P["Меню значка"]
  O["Настройки, памятка"]
  C <-- "сообщения Chrome" --> SW
  P -- "включить, вернуть окно:<br/>нужен клик" --> C
  P <--> SW
  O <--> SW
  OFF["Скрытая страница плагина, PRD «Расшифровка звонка»<br/>звук · расшифровка"]
  SW <-.-> OFF
```

| Часть | Где живёт | Файлы | Почему |
|---|---|---|---|
| Сеанс помощника | Фоновая часть плагина (service worker). Состояние — в `chrome.storage.session` | `background/session.js` | Одна точка правды для вкладки Meet, меню и записи звука в PRD «Расшифровка звонка». Фоновая часть засыпает, хранилище сеанса это переживает |
| Слежение за демонстрацией | Вкладка Meet: перехват внутри кода Meet и обработка в контент-скрипте | `content/main-world.js`, `bridge.js`, `share-tracker.js` | Только изнутри кода Meet видно начало показа до выбора. Окно закрывается в той же вкладке, без пересылок — успеваем до трансляции |
| Окно подсказок | Контент-скрипт вкладки Meet рисует в плавающем окне | `content/card-list.js`, `hint-window.js`, `controller.js` | Окно открывается только со страницы Meet и живёт, пока жива вкладка |
| Тестовое меню | Меню значка. Отложенный показ — в фоновой части | `pages/popup.*`, `background/test-menu.js` | Меню закрывается, когда менеджер уходит во вкладку демо, и таймер в нём умер бы |
| Набор карточек | Файл `data/cardset.json`. Читает фоновая часть, вкладка получает его сообщением | `background/cardset.js` | Контент-скрипт прочитает файл плагина, только если открыть этот файл всем сайтам |
| Плашка на странице, вход и выход из звонка (не части архитектуры) | Контент-скрипт | `content/page-panel.js`, `call-detector.js` | Им нужна страница Meet |
| Меню значка, настройки, памятка | Страницы плагина | `pages/` | — |
| Звук и расшифровка (PRD «Расшифровка звонка», 4) | Скрытая страница плагина (offscreen document) | `offscreen/` | Фоновая часть не работает со звуком. Подробно — [дизайн PRD «Расшифровка звонка»](02-transcription.md) |
| Распознавание (PRD «Распознавание момента») | Предварительно: рядом с расшифровкой или в фоновой части | — | Решит дизайн PRD «Распознавание момента». `ShowCard` отдаёт в маршрутизатор фоновой части |
| Журнал и счётчик минут (PRD «Расшифровка звонка», 3) | Фоновая часть | `background/diag-log.js` | Хранилище доступно только ей и страницам плагина |

## Как части обмениваются сообщениями

### Каналы

| Между кем | Чем | Зачем так |
|---|---|---|
| Перехват ↔ контент-скрипт | `window.postMessage` с меткой `__bcHints: 1`. Из вложенного фрейма — в `window.top`, ответ — в `event.source` | Это два «мира» одной вкладки, другого канала у них нет |
| Контент-скрипт → фоновая часть | `chrome.runtime.sendMessage` | — |
| Фоновая часть → контент-скрипт | `chrome.tabs.sendMessage(tabId, m, {frameId: 0})` | Только главный фрейм вкладки сеанса |
| Меню значка → контент-скрипт | `chrome.tabs.sendMessage` напрямую, первой строкой обработчика клика | Окно открывается только по клику. Клик в меню Chrome передаёт странице Meet вместе с сообщением (эксперимент 0001, вопрос 5) |
| Меню, настройки → фоновая часть | `chrome.runtime.sendMessage` | — |

### Конверт

Все сообщения внутри плагина: `{ to, type, payload }`.

- `to` — кто обрабатывает: `"sw"` — фоновая часть, `"page"` — контент-скрипт. Остальные слушатели сообщение пропускают. В PRD «Расшифровка звонка» появится скрытая страница, которая тоже слушает сообщения, — `to` не даст ответить не тому.
- `type` договорённостей из архитектуры совпадает с их именем: `ShowCard`, `CardUserEvent`, `SessionState`, `ShareState`, `TranscriberStatus`. `payload` — сам объект. У команд `type` вида `область/действие`.
- Ответ — через `sendResponse`.

### Каталог сообщений PRD 1

| type | Кто → кому | payload | Ответ |
|---|---|---|---|
| `session/turn-on` | меню → page | `{}` | `{ok, reason?: "tracking"}` |
| `window/open` | меню → page | `{}` | `{ok, reason?: "off" \| "tracking" \| "sharing"}` |
| `page/status` | меню → page | `{}` | `{pageId, meeting, tracking: "ok" \| "starting" \| "broken", inCall, windowOpen, share: ShareState, sessionOn}` |
| `ShowCard` | sw → page | `ShowCard` | `{ok}` |
| `SessionState` | sw → page | `SessionState` | — |
| `page/hello` | page → sw | `{pageId}` | `SessionState` этой страницы |
| `session/start` | page → sw | `{pageId}` | `SessionState` |
| `session/stop` | page, меню → sw | `{reason: "user" \| "call_ended"}` | `SessionState` |
| `session/get` | меню → sw | `{}` | `{session: SessionState, tabId}` |
| `cardset/get` | page, меню → sw | `{}` | `CardSet` |
| `CardUserEvent` | page → sw | `CardUserEvent` | `{ok}` |
| `test/show-cards` | меню → sw | `{cardIds, delayMs}` | `{ok}` |
| `log/append` | все → sw | `{entries: [{t, type, data}]}` | — |
| `log/clear` | настройки → sw | `{}` | `{ok}`. Только со страницы настроек: очистка встаёт в очередь записи журнала и выбрасывает ещё не записанные записи |

`ShareState` в PRD «Показ подсказки и скрытие при демонстрации экрана» не покидает вкладку Meet. `TranscriberStatus` появится в PRD «Расшифровка звонка»: фоновая часть перешлёт его во вкладку.

### Перехват ↔ контент-скрипт

Сообщение: `{ __bcHints: 1, from: "main" | "page", frameKey, frame: "top" | "sub", type, data }`. `frameKey` — случайный id копии перехвата в фрейме.

| type | Кто | data | Когда |
|---|---|---|---|
| `main/ping` | page → main | `{}` | Старт контент-скрипта |
| `main/ready` | main → page | `{hooks: {gdm, pc}}` | В ответ на ping и при своём старте |
| `share/snapshot` | main → page | `{pending, tracks: [{key, surface, live}]}` | Любое изменение: запрос, выбор, отмена, конец, смена источника |
| `gate/request` | main → page | `{id, surface}` | Выбрали не вкладку; картинку держим |
| `gate/ack` | page → main | `{id, closedWindow}` | Окно закрыто или его не было |
| `hook/lost` | main → page | `{}` | Перехват кто-то заменил |
| `call/pc` | main → page | `{connected, total}` | Изменились соединения звонка; только главный фрейм |

`surface` — значение Chrome `displaySurface`: `browser` (вкладка), `window`, `monitor` (весь экран). Нет значения — `unknown`.

### Включение

```mermaid
sequenceDiagram
  actor R as Менеджер
  participant P as Меню значка
  participant C as Вкладка Meet
  participant S as Фоновая часть
  R->>P: значок → Turn on
  P->>C: session/turn-on, несёт клик
  C->>C: открыть окно подсказок
  C->>S: session/start
  S-->>C: SessionState on
  S->>S: значок цветной
  Note over C: окно: Assistant is on
```

### Показ окна или всего экрана

```mermaid
sequenceDiagram
  participant Meet as Код Meet
  participant M as Перехват
  participant C as Контент-скрипт
  Meet->>M: getDisplayMedia()
  M->>C: share/snapshot, pending 1
  C->>C: choosing: окно пустое, плашка скрыта
  Note over Meet: менеджер выбрал весь экран
  M->>C: gate/request, monitor
  C->>C: закрыть окно, дождаться
  C->>M: gate/ack, closedWindow true
  M->>M: ещё 250 мс
  M->>Meet: картинка экрана
  M->>C: share/snapshot, monitor
  Note over Meet: лид видит экран без окна
```

## Правила

### ShareState: как считаем

Перехват присылает по каждому фрейму Meet снимок: сколько запросов к экрану ждут выбора (`pending`) и какие картинки экрана идут (`tracks`). Контент-скрипт складывает снимки всех фреймов и берёт первое подходящее:

1. Слежение ненадёжно → `unknown`. Ненадёжно, пока главный фрейм не ответил `main/ready` с `hooks.gdm: true` (ждём до 3 с), и навсегда после `hook/lost` — до перезагрузки вкладки.
2. Есть живая картинка `monitor` → `screen`.
3. Есть живая `window` → `window`.
4. Есть живая картинка не `browser` → `unknown`.
5. Есть запрос, ждущий выбора → `choosing`.
6. Есть живая `browser` → `tab`.
7. Иначе → `none`.

### Что делает плагин при каждом ShareState

| ShareState | Окно подсказок | Плашка | Новые карточки |
|---|---|---|---|
| `none`, `tab` | Показывает карточки | Видна, если есть что сказать | Видны сразу |
| `choosing` | Пустое: серый фон, ни текста, ни кнопок | Скрыта | Копятся в списке |
| `window`, `screen`, `unknown` | Закрыто | Скрыта | Копятся в списке |

- Подсказки видны только при `none` и `tab` — правило архитектуры.
- Скрытый период — от ухода из `none`/`tab` до возврата. За него считаем, сколько разных карточек пришло.
- Если в скрытом периоде был `window`, `screen` или `unknown`, при возврате плашка предлагает вернуть окно: сообщение «после показа» со счётчиком. Если был только `choosing`, окно не закрывалось, и сообщения «после показа» нет.
- Окно не открывается, пока ShareState не `none`/`tab`. Включили помощника во время показа — сеанс включается, а окно предложит плашка после показа. Если показ начался, пока окно открывалось: при `window`, `screen`, `unknown` закрываем сразу; при `choosing` окно остаётся пустым, как в таблице выше, и после выбора вкладки показывает карточки без клика. Клиент окна не видит в обоих случаях: при выборе Meet ещё ничего не транслирует, а окно или экран ждут гейта. Владелец, 01.12.2026.
- Во время показа ни окно, ни плашка, ни значок сами не меняются.
- Код приватности не зависит от фоновой части и `chrome.runtime`: после обновления плагина они недоступны, а окно ещё открыто.

### Гейт

Гейт (gate) — придержать картинку окна или всего экрана, пока не закрыто окно подсказок, чтобы оно не попало в первые кадры, которые Meet шлёт лиду. В коде — `gate/request`, `gate/ack`, константы `GATE_*` в `main-world.js`.

1. Перехват: Meet получил картинку, и это не вкладка → `gate/request {id, surface}`. Картинку Meet пока не отдаём.
2. Контент-скрипт: окно открыто или открывается → закрывает его и ждёт закрытия до 450 мс. Отвечает `gate/ack {id, closedWindow}`.
3. Перехват: `closedWindow: false` → отдаёт картинку сразу. `closedWindow: true` или нет ответа за 500 мс → ждёт ещё 250 мс и отдаёт.
4. Картинку вкладки (`browser`) не держим.

Гейт закрывает окно сам, не дожидаясь нового ShareState: снимок и запрос могут прийти в любом порядке.

### Сеанс

- Включается только сообщением `session/start` из вкладки Meet после Turn on. Каждое включение — новый `callId`.
- Выключается:
  - Turn off в меню — `user`;
  - выход из звонка — `call_ended`, замечает вкладка;
  - перезагрузка вкладки или переход на другую страницу в ней — `call_ended`: новая страница Meet присылает `page/hello` с новым `pageId`; уход на другой сайт замечает `chrome.tabs.onUpdated`: адрес не Meet или Chrome его скрыл (у плагина нет прав на этот сайт);
  - закрытие вкладки — `call_ended`, по `chrome.tabs.onRemoved`.
- Сеанс один. Turn on в другой вкладке Meet выключает прежний сеанс (`user`).
- Фоновая часть хранит `{...SessionState, tabId, pageId}` в `chrome.storage.session` и читает его при каждом пробуждении. Наружу отдаёт только поля `SessionState` из архитектуры.
- Включение: значок цветной, во вкладку уходит `SessionState`. Вкладка начинает новый пустой список карточек, прячет напоминание, окно показывает Assistant is on.
- Выключение: значок серый. Вкладка закрывает окно, очищает список и предложения на плашке.

### Список карточек

- У карточки звонка есть: развёрнута или нет, место среди развёрнутых, время последней активности — когда пришла или когда менеджер её развернул.
- Пришла новая или свёрнутая карточка → развёрнута и встаёт последней, внизу. Пришла уже развёрнутая → остаётся на своём месте.
- Развёрнутых больше двух → сворачиваем ту, у которой самая давняя последняя активность: о ней дольше всех не говорили. Владелец, 01.12.2026: на экране остаются упомянутые последними, а не появившиеся последними. `CardUserEvent` не отправляем: это сделал не менеджер.
- Кнопка × сворачивает карточку → `CardUserEvent collapsed`. Клик по строке разворачивает её, как пришедшую заново → `CardUserEvent expanded`.
- Сверху — развёрнутые в порядке разворота. Под ними строки свёрнутых: самые свежие первыми, не больше пяти, остальные — по ссылке «N more». После клика видны все до конца сеанса.
- Самая новая развёрнутая отмечена цветной полосой слева: менеджер сразу видит, что пришло.
- На карточке: «Конкурент · Тема» (имя из `CardSet.competitors`, тема — английское название), заголовок, текст целиком.

### Плашка на странице Meet

- Слева сверху страницы, поверх Meet. Одно сообщение за раз, новое заменяет старое. У каждого крестик.
- Напоминание: менеджер вошёл в звонок, помощник выключен. Исчезает через 15 с, по крестику и при включении.
- Предложения вернуть окно, с кнопкой Show hints:
  - после показа окна или экрана;
  - окно закрыл не плагин;
  - окно не открылось при включении;
  - пришла карточка, а окно закрыто.
- Предложения исчезают, когда окно открылось или помощник выключен.
- Show hints открывает окно: это клик по странице Meet, Chrome разрешает.
- При `choosing`, `window`, `screen`, `unknown` плашка скрыта. Сообщение не теряется и появляется после показа.

### Меню значка

| Что видит меню | Текст | Кнопки |
|---|---|---|
| Активная вкладка — не звонок Meet | Open your Google Meet call and click the BC icon there. | Go to Meet tab, если есть вкладка звонка |
| Вкладка Meet не отвечает: открыта до установки или обновления плагина | Reload the Meet tab to use the assistant. | Reload Meet tab |
| Слежение не работает (PRD «Показ подсказки и скрытие при демонстрации экрана», раздел 5, пункт 7) | Hints are off on this page: the assistant can't watch screen sharing. Reload the Meet tab, then turn the assistant on. | Reload Meet tab; Turn off, если включён |
| Выключен | Assistant is off. | Turn on |
| Включён здесь, окно открыто или идёт показ | Assistant is on. | Turn off |
| Включён здесь, окно закрыто, ShareState `none`/`tab` | Assistant is on. | Show hint window, Turn off |
| Включён в другой вкладке Meet | The assistant is on in another Meet tab. | Turn off |

Всегда внизу: How to avoid awkward moments (памятка), Settings, номер версии. В тестовом режиме — тестовые карточки.

### Тексты интерфейса

Интерфейс плагина — по-английски (обзор эпика). Русский — для владельца.

| Где | По-русски | В плагине |
|---|---|---|
| Плашка: напоминание | Включите помощника: нажмите значок BC в панели Chrome | Turn on the assistant: click the BC icon in the Chrome toolbar. |
| Плашка: после показа, N > 0 | Пока вы показывали экран, скрыто подсказок: N. Показывайте вкладку — тогда подсказки увидите только вы | While you were sharing your screen, N hints were hidden. Share a tab instead — then only you see hints. При N = 1: 1 hint was hidden |
| Плашка: после показа, N = 0 | Пока вы показывали экран, подсказки были скрыты. Показывайте вкладку… | While you were sharing your screen, hints were hidden. Share a tab instead — then only you see hints. |
| Плашка: окно закрыто | Окно подсказок закрыто | The hint window was closed. |
| Плашка: окно не открылось | Чтобы открыть окно, нужен ещё один клик | The hint window needs one more click. |
| Плашка: карточка при закрытом окне | Новая подсказка, окно закрыто | New hint. The hint window is closed. |
| Плашка: кнопка | Показать подсказки | Show hints |
| Окно: шапка | Помощник включён | Assistant is on |
| Окно: совет при первом включении | Показывайте вкладку, а не окно или весь экран, — тогда подсказки увидите только вы | Share a tab, not a window or your entire screen — then only you see hints. Кнопка: Got it |
| Карточка: кнопка × | Закрыть | подсказка Close |
| Окно: ссылка | Ещё N | N more |
| Темы | Цена, Интеграции, Фича, Кратко | Price, Integrations, Feature, Summary |
| Значок: подсказка | Помощник включён / выключен | BC assistant: on / BC assistant: off |
| Меню | см. «Меню значка» | Turn on, Turn off, Show hint window, Go to Meet tab, Reload Meet tab, How to avoid awkward moments, Settings |
| Меню: тестовые карточки | — | Test hints; у карточки Show и In 5 s; Two at once, Two in 5 s. Выключен: Turn the assistant on to test hints. |
| Настройки | Тестовый режим; журнал | Test mode — Test hints in the BC menu and a diagnostic log. Managers don't need it. Diagnostic log: N events, Copy, Clear |

**Памятка** — заголовок BC assistant: how to avoid awkward moments. Пункты 1–5 — из PRD «Показ подсказки и скрытие при демонстрации экрана», 6–7 — из обзора эпика, «Что честно говорим менеджеру». Пункт про наушники добавит PRD «Расшифровка звонка».

1. Share a tab, not a window or your entire screen. Then only you see hints.
2. When you share a window or your entire screen, hints hide. That's by design.
3. Turn on the assistant at the start of every call: click the BC icon in the Chrome toolbar, then Turn on.
4. Put the hint window right under your camera: while you read a hint, you're almost looking at the camera. If it jumps back to a corner after you share a window or your screen, drag it back.
5. While the hint window is open, Meet's small video window won't appear. Meet's "Picture-in-picture" menu item closes the hint window — you can bring it back with one click.
6. Hints hide only when you share through Meet. If you share your screen with another app (Zoom, Loom, a screen recorder), close the hint window first.
7. Works only with Google Meet in Chrome on a Mac.

## Данные

Дополняет таблицу «Где хранятся данные» в архитектуре.

| Данные | Где | Сколько живут | Кто пишет |
|---|---|---|---|
| Сеанс: `SessionState`, `tabId`, `pageId` | `chrome.storage.session`, ключ `session` | Пока помощник включён. Сбрасывается при перезапуске Chrome и обновлении плагина | Сеанс |
| Тестовый режим | `chrome.storage.local`, `testMode` | Пока не переключат | Настройки |
| Совет закрыт | `chrome.storage.local`, `tipDismissed` | Всегда | Окно |
| Журнал событий | `chrome.storage.local`, `diagLog`, последние 3000 записей | Пока не очистят | Все части, только в тестовом режиме |
| Карточки звонка, ShareState, счётчик скрытых | Память контент-скрипта | До выключения помощника или перезагрузки вкладки | Окно, слежение |

## Структура кода

```
apps/chrome-extension/
  README.md                 для ИИ: устройство, правила кода, команды
  INSTALL.md                инструкция для менеджеров, по-английски
  package.json              только команды, без зависимостей
  extension/                то, что грузит Chrome и что уходит в архив
    manifest.json
    data/cardset.json       набор карточек, CardSet
    icons/                  bc-on-*.png, bc-off-*.png: 16, 32, 48, 128
    shared/contracts.js     конверт, имена сообщений, проверки договорённостей, константы
    background/
      sw.js                 importScripts(...) и BC.router.start()
      cardset.js            загрузка и проверка набора карточек
      session.js            сеанс помощника и значок
      router.js             приём и пересылка сообщений
      test-menu.js          тестовые карточки с задержкой
      diag-log.js           журнал событий тестового режима
    content/
      main-world.js         перехват в коде Meet: мир страницы, все фреймы
      bridge.js             связь с main-world.js
      share-tracker.js      ShareState и самопроверка
      call-detector.js      вход в звонок и выход
      card-list.js          правила списка карточек, без DOM
      hint-window.js        окно подсказок: открыть, закрыть, нарисовать
      page-panel.js         плашка на странице Meet
      controller.js         связывает части во вкладке; правила приватности
    pages/
      popup.html, popup.css, popup.js   меню значка
      options.html, options.js          настройки
      welcome.html                      памятка
      pages.css                         общий стиль страниц
  test/
    helpers/                load-scripts.mjs, fake-chrome.mjs
    unit/*.test.mjs         логика в Node
    e2e/                    harness.mjs, fake-meet.html, demo-tab.html, *.test.mjs
  tools/                    make-icons.mjs, pack.mjs
```

### Правила кода

- Файлы в `extension/` — обычные скрипты, без `import`/`export`. Каждый файл: `(() => { 'use strict'; const BC = (globalThis.BC = globalThis.BC || {}); … BC.имя = {…}; })();`.
- Порядок загрузки задают manifest, `importScripts` в `sw.js` и `<script>` на страницах. `shared/contracts.js` всегда первый.
- Модули отдают фабрики `create(...)` или наборы функций и ничего не делают при загрузке. Действуют при загрузке только `controller.js` во вкладке и `sw.js` в фоновой части.
- `main-world.js` живёт в мире страницы Meet: без `BC`, без `chrome.*`, без глобальных имён.
- Текст в DOM — только через `textContent`. Никаких `focus()`.
- Любой вызов `chrome.*` во вкладке — в `try/catch`: после обновления плагина он бросает исключение.
- Константы — `BC.config` в `contracts.js`. Константы гейта — в `main-world.js`.
- Имена и комментарии в коде — по-английски.

## Как проверяем

1. **Логика** — `npm test`: правила в Node, без браузера.
2. **Связка** — `npm run test:e2e`. Chrome for Testing без окна грузит плагин. Поддельная страница Meet ведёт себя как Meet: звонок, показ вкладки или всего экрана, своё плавающее окно, выход. Обычный Google Chrome не грузит плагин из командной строки. Показ окна так не проверить: его проверяют тесты логики и звонок.
3. **Приватность отдельно** — `npm run test:privacy`. Эпик требует перепроверять приватность в каждой следующей задаче, поэтому эту команду запускают в каждой следующей задаче эпика.
4. **Звонок** — владелец, по Definition of Done PRD «Показ подсказки и скрытие при демонстрации экрана».

Первый запуск: `npm run setup:chrome` скачивает Chrome for Testing в `.cache/chrome`. Нужны `registry.npmjs.org`, `googlechromelabs.github.io`, `storage.googleapis.com`. Если Chrome не найден, проверки падают с подсказкой, а не пропускаются. Команды запускаются из `apps/chrome-extension/`.

## Task

Пути — от `apps/chrome-extension/`.

**Что читать перед task.** Документ длинный, целиком его читать не нужно.

1. Всегда: раздел «Прогресс» этого документа, [PRD «Показ подсказки и скрытие при демонстрации экрана»](../prd/chrome-extension/hint-display.md), [обзор эпика](../prd/chrome-extension/00-overview.md), [архитектуру](00-architecture.md) и «Правила кода» (после task 1 — и `README.md` плагина).
2. Свой task целиком.
3. Разделы из строки «Прочитать» в task. Если нужного не хватает, сначала поищи в документе, потом спроси владельца; не выдумывай.

Начало task в новом треде: «Выполни task N из docs/design/01-hint-display.md. Порядок работы — в AGENTS.md, раздел «Как выполнять task».»

### Task 1. Каркас плагина и проверки логики

**Модель:** Sonnet 5.5 high — механическая работа по точному описанию.

**Прочитать:** «Структура кода», «Каталог сообщений PRD «Показ подсказки и скрытие при демонстрации экрана»», «Тексты интерфейса» (колонка «В плагине»: названия тем), в архитектуре — все договорённости (формат полей).

**Что сделать.** Папка плагина по разделу «Структура кода», manifest, файл договорённостей `contracts.js`, запуск тестов логики.

**Файлы.**

- Создать: `package.json`, `README.md`, `extension/manifest.json`, `extension/shared/contracts.js`, `test/helpers/load-scripts.mjs`, `test/unit/contracts.test.mjs`, `test/unit/manifest.test.mjs`.
- Создать заглушки: остальные `.js` из manifest и фоновой части — комментарий о назначении и `BC.<имя> = {}` по «Правилам кода». `background/sw.js` — `importScripts('/shared/contracts.js', '/background/cardset.js', '/background/session.js', '/background/diag-log.js', '/background/test-menu.js', '/background/router.js')`. Страницы `pages/popup.html`, `options.html`, `welcome.html` — пустые, с заголовком.
- Менять: корневой `.gitignore` — добавить `.cache/`.
- Не трогать: `apps/experiments/`.

`extension/manifest.json` — ровно такой, значки добавит task 2:

```json
{
  "manifest_version": 3,
  "name": "BC assistant",
  "version": "0.1.0",
  "description": "Battlecard hints for Google Meet calls. Pilot build.",
  "minimum_chrome_version": "130",
  "permissions": ["storage"],
  "host_permissions": ["https://meet.google.com/*"],
  "background": { "service_worker": "background/sw.js" },
  "action": { "default_title": "BC assistant: off", "default_popup": "pages/popup.html" },
  "options_page": "pages/options.html",
  "content_scripts": [
    {
      "matches": ["https://meet.google.com/*"],
      "js": ["content/main-world.js"],
      "world": "MAIN",
      "run_at": "document_start",
      "all_frames": true,
      "match_origin_as_fallback": true
    },
    {
      "matches": ["https://meet.google.com/*"],
      "js": [
        "shared/contracts.js",
        "content/bridge.js",
        "content/share-tracker.js",
        "content/call-detector.js",
        "content/card-list.js",
        "content/hint-window.js",
        "content/page-panel.js",
        "content/controller.js"
      ],
      "run_at": "document_start"
    }
  ]
}
```

`package.json`: `"private": true`, `"type": "module"`, без зависимостей.

```json
"scripts": {
  "test": "node --test \"test/unit/*.test.mjs\"",
  "test:e2e": "node --test --test-concurrency=1 \"test/e2e/*.test.mjs\"",
  "test:privacy": "node --test --test-concurrency=1 \"test/e2e/privacy-*.test.mjs\"",
  "setup:chrome": "npx --yes @puppeteer/browsers install chrome@stable --path .cache/chrome",
  "icons": "node tools/make-icons.mjs",
  "pack": "node tools/pack.mjs"
}
```

`extension/shared/contracts.js`:

- `BC.TO = { SW: 'sw', PAGE: 'page' }`.
- `BC.MSG` — все `type` из «Каталога сообщений» и `TRANSCRIBER_STATUS`.
- `BC.msg(to, type, payload = {}) → { to, type, payload }`.
- `BC.contracts`: `TOPICS`, `TOPIC_LABELS` (из «Текстов интерфейса»), `SHARE_STATES`, `hintsVisible(state)` — `true` только для `none` и `tab`, `makeShowCard({cardId, source, reason})` — ставит `at: Date.now()`, `check.ShowCard`, `check.CardUserEvent`, `check.ShareState`, `check.SessionState` → массив ошибок, пустой — всё верно. Поля и значения — из архитектуры.
- `BC.config`: `WINDOW_WIDTH: 400`, `WINDOW_HEIGHT: 460`, `MAX_EXPANDED: 2`, `MAX_ROWS: 5`, `REMINDER_MS: 15000`, `LEFT_CONFIRM_MS: 2500`, `READY_TIMEOUT_MS: 3000`, `WAIT_CLOSED_MS: 450`, `ALIVE_CHECK_MS: 2000`, `LOG_LIMIT: 3000`. С task 11 — `MEETING_PATH`: путь страницы звонка Meet (`/abc-defg-hij`), общий для вкладки и меню.

`test/helpers/load-scripts.mjs`: `loadScripts(paths)` читает файлы относительно `apps/chrome-extension/`, выполняет их `vm.runInThisContext` в процессе теста и возвращает `globalThis.BC`. `node --test` запускает каждый файл тестов в своём процессе, состояние между файлами не течёт.

`README.md` — для ИИ: зачем папка, ссылка на этот дизайн, структура, правила кода, команды. Каждый следующий task дополняет README, если меняет команды или структуру.

**Проверка.** `npm test` проходит:

- `contracts.test.mjs`: примеры из архитектуры проходят проверки; `source: "x"`, `state: "maybe"`, пропущенный `cardId` дают ошибки; `msg()` собирает конверт; `makeShowCard` ставит `at`; `hintsVisible` истинно только для `none` и `tab`.
- `manifest.test.mjs`: каждый файл из manifest, из `importScripts` в `sw.js` и из `<script src>` страниц существует; у `main-world.js` — `world: MAIN`, `document_start`, `all_frames`, `match_origin_as_fallback`; во втором наборе `contracts.js` первый, `controller.js` последний; разрешения — ровно `storage` и `https://meet.google.com/*`.

**Чего не делать.** Не добавлять npm-зависимостей. Не писать `import`/`export` в `extension/`. Не писать в заглушках логику других task. Не добавлять разрешений.

### Task 2. Проверки в настоящем Chrome и значки

**Модель:** Opus 5.5 high — на этой обвязке держатся проверки всех следующих task.

**Прочитать:** «Структура кода», «Как проверяем», «Каналы». Образец — файлы эксперимента, указанные ниже.

**Что сделать.** Обвязка e2e: запуск Chrome for Testing с плагином, поддельные страницы Meet и демо, помощники для проверок. Значки BC.

**Файлы.**

- Создать: `test/e2e/harness.mjs`, `test/e2e/fake-meet.html`, `test/e2e/demo-tab.html`, `test/e2e/loads.test.mjs`, `tools/make-icons.mjs`, `extension/icons/bc-{on,off}-{16,32,48,128}.png`.
- Менять: `manifest.json` — `icons` (вариант on) и `action.default_icon` (вариант off); `manifest.test.mjs` — значки существуют; `README.md`.
- Образец, не трогать: `apps/experiments/0001-hint-window/dev/smoke-test.mjs` и `dev/fake-meet.html` — запуск Chrome, ответы на запросы страниц, флаги выбора экрана.

`test/e2e/harness.mjs` — на этот API опираются следующие task:

```
launch({ picker: 'screen' | 'tab' | null }) → b
  b.extId, b.problems                        // ошибки и исключения в контекстах плагина
  b.evalSW(expr)                             // в фоновой части
  b.openMeet() → meet                        // https://meet.google.com/abc-defg-hij#t=<n> → fake-meet.html
  b.openDemo() → page                        // https://demo.bc-hints.test/ → demo-tab.html, заголовок BC Demo Tab
  b.openExtPage(path, { newWindow }) → ext   // страница плагина; ext.eval(expr, { userGesture })
  b.turnOn(meet) → 'gesture' | 'offer-click'
  b.setTestMode(on), b.diagLog()
  b.close()
meet.evalMain(expr)                          // мир страницы
meet.evalIso(expr, { userGesture })          // мир плагина во вкладке
meet.tabId()                                 // id вкладки для chrome.tabs, ищет по #t=<n>
meet.click({ x, y }), meet.clickPanelButton(label)   // настоящий клик мышью
meet.clickSelector(css)                      // клик мышью по видимому элементу страницы Meet, например '#presentScreen'
meet.pip()   → { open, ours, mode, text }    // окно «картинка в картинке» этой вкладки
meet.panel() → { visible, kind, text, buttons }
meet.reload()
```

- Chrome: `CHROME_PATH` или поиск файла `Google Chrome for Testing` в `.cache/chrome`. Не нашли — исключение с текстом `run npm run setup:chrome`.
- Флаги — как в образце. `picker: 'screen'` — `--use-fake-ui-for-media-stream --auto-select-desktop-capture-source=Entire screen`; `'tab'` — `--auto-select-tab-capture-source-by-title=BC Demo Tab`. Сеть закрыта, страницы отдаёт перехват запросов.
- Мир плагина во вкладке — по событию `Runtime.executionContextCreated`: `auxData.type === "isolated"`, `name` — имя плагина из manifest.
- Наше окно — по атрибуту `data-bc-hints` у `<html>` окна, режим — `data-mode` у `<body>` (ставит task 7). Плашка — хост `#bc-assistant-panel`, вид сообщения — его `data-kind` (task 8).
- `turnOn(meet)` повторяет меню значка: со страницы плагина в отдельном окне, с `userGesture: true`, отправляет вкладке `session/turn-on`. Если окно не открылось за 1 с, кликает Show hints на плашке и возвращает `'offer-click'`. Используется с task 9.
- `diagLog()` читает `diagLog` из `chrome.storage.local` через фоновую часть.

`fake-meet.html` — как образец: звонок через пару `RTCPeerConnection`, кнопки показа вкладки и всего экрана, `stopPresent()`, `leaveCall()`, кнопка `#meetpip` — своё окно Meet. Добавить `window.__presentedAt` — когда страница получила картинку, и `breakHook()` — подменяет `navigator.mediaDevices.getDisplayMedia` собственным свойством: так проверяем самопроверку перехвата.

`tools/make-icons.mjs` рисует значки в Chrome for Testing (canvas → PNG): скруглённый квадрат с белыми буквами BC; on — синий `#1a73e8`, off — серый `#80868b`. PNG коммитим, скрипт запускают только при смене значков.

**Проверка.** `npm run setup:chrome`, затем `npm run test:e2e` проходит `loads.test.mjs`: фоновая часть запущена; на поддельной Meet есть мир плагина и в нём `BC.contracts`; демо открывается; `b.problems` пуст. `npm test` проходит.

**Чего не делать.** Не пробовать обычный Google Chrome. Не пропускать тесты, если Chrome не найден, — падать с понятным сообщением. Не коммитить `.cache/`. Если Chrome не запускается из-за песочницы агента — запускать вне её, а не менять тесты.

### Task 3. Набор карточек и правила списка

**Модель:** Sonnet 5.5 high — данные и чистая логика, всё проверяют тесты.

**Прочитать:** «Список карточек», «Тексты интерфейса» (темы), «Данные»; в PRD «Показ подсказки и скрытие при демонстрации экрана» — разделы 4 и 7; в обзоре эпика — «Тестовые данные»; в архитектуре — `CardSet`, `CardUserEvent`.

**Что сделать.** Файл набора карточек по договорённости `CardSet` и его проверка. Правила списка карточек без отображения.

**Файлы.**

- Создать: `extension/data/cardset.json`, `test/unit/cardset.test.mjs`, `test/unit/card-list.test.mjs`.
- Заполнить: `extension/background/cardset.js`, `extension/content/card-list.js`.

`cardset.json` — `CardSet` из архитектуры:

- `companyId: "own"`.
- Конкуренты `mindbox` / Mindbox, `smartico` / Smartico, `optimove` / Optimove. `aliases` и `blocked` — из таблицы произношений обзора эпика: колонки «Что может написать движок» и «Не ловим», в нижнем регистре. `featureKeywords: []` и `topicKeywords: { "price": [], "integrations": [] }` заполнит PRD «Распознавание момента».
- 9 карточек: каждый конкурент × `price`, `integrations`, `feature`. `id` — `<competitorId>.<topic>`. Тексты — из `apps/experiments/0001-hint-window/data/cards.json`. Кроме Mindbox · Feature: по PRD «Распознавание момента» это программа лояльности. Заголовок `"Mindbox has a loyalty program"`, текст `Placeholder text. Ask which loyalty mechanics they run today: points, tiers or cashback. Show how the same program works in our product and what it takes to move it over. Offer to review their current program after the call.`

`background/cardset.js`:

- `BC.cardset.validate(obj) → string[]`: обязательные поля и типы по договорённости; `id` конкурентов и карточек уникальны; `competitorId` существует; `topic` из четырёх; `id` равен `<competitorId>.<topic>`; заголовок 1–120 символов; текст 1–400 символов и не больше 5 строк по `\n`.
- `BC.cardset.load() → Promise<CardSet>`: `fetch(chrome.runtime.getURL('data/cardset.json'))`, проверка, кэш. Есть ошибки — исключение со списком.

`content/card-list.js` — `BC.cardList.create()` возвращает:

- `show(cardId, now) → { events: [] }`;
- `collapseByUser(cardId, now) → { events: [CardUserEvent] }`;
- `expandByUser(cardId, now) → { events: [CardUserEvent] }`;
- `showAllRows()`, `reset()`;
- `view() → { expanded: [cardId…] сверху вниз, rows: [cardId…], moreCount, newestId }`.

Правила — раздел «Список карточек». `MAX_EXPANDED`, `MAX_ROWS` — из `BC.config`.

**Проверка.** `npm test`:

- `cardset.test.mjs`: настоящий файл проходит `validate` и `load` (подставить `fetch`, который читает файл с диска); карточек 9; сломанные копии — повтор `id`, чужой `competitorId`, тема `pricing`, 6 строк текста — дают ошибки.
- `card-list.test.mjs` — сценарии DoD 9–13 и правила:
  - две подряд — обе развёрнуты, вторая ниже;
  - третья — первая свернулась, вторая и третья развёрнуты в этом порядке, событий нет;
  - повтор развёрнутой — порядок не изменился; следующая карточка сворачивает другую развёрнутую, а не повторённую;
  - повтор свёрнутой — развернулась последней;
  - × — `collapsed` с `cardId` и `at`;
  - клик по строке — `expanded`; если развёрнутых стало три, самая ранняя свернулась без события;
  - 8 свёрнутых — видно 5 самых свежих, `moreCount: 3`, после `showAllRows` — все;
  - `reset` очищает.

**Чего не делать.** Никакого DOM в `card-list.js`. Не отправлять `CardUserEvent` при автоматическом сворачивании. Не менять тексты карточек, кроме Mindbox · Feature.

### Task 4. Фоновая часть: сеанс, маршрутизатор, тестовые карточки, журнал

**Модель:** Opus 5.5 high — в PRD «Расшифровка звонка» сеанс будет управлять записью звука и расходами.

**Прочитать:** «Каналы», «Конверт», «Каталог сообщений PRD «Показ подсказки и скрытие при демонстрации экрана»», «Сеанс», «Данные»; в архитектуре — `SessionState`, `ShowCard`, `CardUserEvent`.

**Что сделать.** Фоновая часть: приём и пересылка сообщений, сеанс помощника и значок, тестовые карточки с задержкой, журнал событий.

**Файлы.**

- Заполнить: `extension/background/session.js`, `router.js`, `test-menu.js`, `diag-log.js`. В `sw.js` после `importScripts` — `BC.router.start()`.
- Создать: `test/helpers/fake-chrome.mjs`, `test/unit/session.test.mjs`, `test/unit/router.test.mjs`, `test/unit/test-menu.test.mjs`, `test/e2e/sw.test.mjs`.

Вход и выход — сообщения `to: "sw"` из «Каталога сообщений». Правила — «Сеанс».

- `router.js` — `BC.router.start()`: синхронно подписывается на `runtime.onMessage`, `tabs.onRemoved`, `runtime.onInstalled` (памятку добавит task 12), затем `BC.session.init()`. Обработчики ждут `init`. Сообщения не для `sw` не трогает и не отвечает на них. Неизвестный `type` → `{ok: false, error}`.
- `BC.router.deliverShowCard(showCard, {callId}?) → Promise<boolean>`: проверяет договорённость; сеанс включён → `ShowCard` во вкладку сеанса с `frameId: 0`; иначе не отправляет. С `callId` (добавлен в PRD «Распознавание момента») отправляет, только если включён этот звонок. Этот же вызов будет у распознавания в PRD «Распознавание момента». `CardUserEvent` пока только пишется в журнал: распознавание подключит PRD «Распознавание момента».
- `session.js`: `init()`, `start({tabId, pageId})`, `stop(reason)`, `get()`, `onPageHello({tabId, pageId})`, `onTabRemoved(tabId)`, `publicState()`. Хранение — `chrome.storage.session`, ключ `session`. Значок и подсказка значка — при каждом изменении и при `init`: включён — `icons/bc-on-*.png` и BC assistant: on, выключен — `bc-off-*` и BC assistant: off. `session/start` принимается только от вкладки `https://meet.google.com/`.
- `test-menu.js` — `BC.testMenu.showCards({cardIds, delayMs})`: проверяет `id` по набору; через `delayMs` (0–10000) отправляет по порядку `ShowCard` с `source: "test"` через `deliverShowCard`.
- `diag-log.js`: `append(entries, ctx)` — только при `testMode` в `chrome.storage.local`; к записи добавляет `ctx` (`page`, `popup`, `options`, `sw`); пишет пачками раз в 250 мс в `diagLog`, хранит последние `LOG_LIMIT`. `read()`, `clear()`.
- `fake-chrome.mjs`: `storage.local` и `storage.session` в памяти с `onChanged`; `runtime.onMessage` — тест вызывает `dispatch(msg, sender)` и получает ответ; `runtime.getURL`; `tabs.sendMessage`, `tabs.onRemoved`, `tabs.create`; `action.setIcon`, `action.setTitle`. Все вызовы записываются.

**Проверка.** `npm test`:

- `session.test.mjs`: включение даёт `callId` и `startedAt`, значок on, `SessionState` уходит во вкладку; выключение с каждой причиной; `page/hello` с другим `pageId` той же вкладки выключает (`call_ended`), с тем же — нет; закрытие вкладки сеанса выключает, чужой — нет; включение во второй вкладке выключает первую; после «перезапуска» — файлы загружены заново с тем же хранилищем — состояние на месте; `publicState()` без `tabId` и `pageId`.
- `router.test.mjs`: чужой `to` пропускается; `cardset/get` отдаёт 9 карточек; `ShowCard` уходит только при включённом сеансе, только во вкладку сеанса, с `frameId: 0`; `session/start` не от Meet отклоняется.
- `test-menu.test.mjs` с `mock.timers` из `node:test`: карточки уходят через 5000 мс, не раньше; две — по порядку; неизвестный `id` — ошибка.

`npm run test:e2e` проходит `sw.test.mjs`: в настоящем Chrome со страницы плагина `session/get` — выключен, `cardset/get` — 9 карточек, подсказка значка BC assistant: off.

**Чего не делать.** Не держать сеанс только в переменных: фоновая часть засыпает. Не подписываться на события после `await`. Не отвечать на сообщения для других получателей. Не слать `ShowCard` во все вкладки Meet.

### Task 5. Перехват демонстрации в коде Meet

**Модель:** Opus 5.5 high — ошибка здесь показывает подсказку лиду.

**Прочитать:** «Перехват ↔ контент-скрипт», «Показ окна или всего экрана», «Гейт», «ShareState: как считаем»; в PRD «Показ подсказки и скрытие при демонстрации экрана» — раздел 5; в обзоре эпика — «Приватность».

**Что сделать.** `main-world.js`: перехват запроса Meet к экрану, слежение за картинками экрана, гейт, самопроверка, признак звонка.

**Файлы.**

- Заполнить: `extension/content/main-world.js`.
- Создать: `test/e2e/main-world.test.mjs`.
- Образец: `apps/experiments/0001-hint-window/src/main-world.js`, части «Screen sharing», «Call state» и самопроверка. Не переносить: обёртки `DocumentPictureInPicture` и `MediaSession`, `openOurs`, настройки эксперимента.

Вход и выход — таблица «Перехват ↔ контент-скрипт». Гейт — раздел «Гейт».

- Обёртка `MediaDevices.prototype.getDisplayMedia`: тот же `this` и аргументы, та же картинка (`stream`), ошибки Meet пробрасываются как были.
- Картинки экрана: видеодорожки из ответа, их `clone()` и `MediaStream.clone()`. Конец — событие `ended`, вызов `stop()` и опрос `readyState` раз в 250 мс. Смена `displaySurface` на ходу. При любом изменении — `share/snapshot`.
- `CaptureController.setFocusBehavior`: ошибку «опоздали» глотать. Гейт задерживает картинку, и Meet не успевает выбрать фокус; в эксперименте так было каждый раз, сбоев не заметили.
- Самопроверка раз в 3 с: обёртка на месте и в прототипе, и у `navigator.mediaDevices`. Нет — один раз `hook/lost`.
- `RTCPeerConnection` — только главный фрейм, как в образце.
- Константы гейта — в этом файле: 500 мс ждём ответа, 250 мс после закрытия окна.
- В глобальном пространстве Meet — только неперечисляемый флаг от двойного запуска.

**Проверка.** `npm run test:e2e` проходит `main-world.test.mjs`. Тест слушает сообщения `__bcHints` в мире страницы, поддельная Meet записывает `__presentedAt`.

- На `main/ping` приходит `main/ready` с `hooks.gdm` и `hooks.pc`.
- Весь экран (`picker: 'screen'`): `share/snapshot` с `pending: 1`, затем `gate/request` с `surface: "monitor"`. Картинка получена: не раньше ответа + 250 мс, если `closedWindow: true`; не раньше ответа, если `false`; не раньше запроса + 750 мс, если ответа нет. Тест верен и сейчас, когда контент-скрипт молчит, и после task 10, когда он отвечает.
- Вкладка (`picker: 'tab'`): `surface: "browser"`, `gate/request` нет, картинка — меньше чем через 100 мс после выбора.
- `stopPresent()` → снимок без живых картинок не позже чем через 1 с.
- `breakHook()` → `hook/lost` не позже чем через 4 с.
- В звонке `call/pc` с `connected > 0`; после `leaveCall()` — `connected: 0` не позже чем через 3 с.
- `b.problems` пуст.

**Чего не делать.** Не менять поведение Meet, кроме задержки картинки окна или экрана. Не бросать исключений из обёрток. Не держать картинку вкладки. Не пользоваться `BC` и `chrome.*`: файл живёт в мире страницы.

### Task 6. Слежение за демонстрацией: ShareState

**Модель:** Opus 5.5 high — приватность.

**Прочитать:** «Каналы», «Перехват ↔ контент-скрипт», «ShareState: как считаем», «Что делает плагин при каждом ShareState»; в архитектуре — `ShareState`.

**Что сделать.** Связь с перехватом (`bridge.js`) и сборка ShareState с самопроверкой (`share-tracker.js`).

**Файлы.**

- Заполнить: `extension/content/bridge.js`, `extension/content/share-tracker.js`.
- Создать: `test/unit/share-tracker.test.mjs`, `test/e2e/share-tracking.test.mjs`.

`BC.bridge.create(handlers) → { start(), ping() }`. `handlers`: `onReady(frameKey, {frame, hooks})`, `onSnapshot(frameKey, data)`, `onGateRequest(frameKey, {id, surface}, reply)`, `onHookLost(frameKey)`, `onCallPc(data)`. Принимает только `__bcHints === 1`, `from: "main"`, `event.origin === "https://meet.google.com"`. `reply({closedWindow})` отправляет `gate/ack` в `event.source` — тому фрейму, который спросил.

`BC.shareTracker.create({ now, readyTimeoutMs })` → `{ onReady, onSnapshot, onHookLost, tick(), current() → ShareState, isReliable(), trackingStatus() → 'ok' | 'starting' | 'broken', subscribe(fn) }`. Правила — «ShareState: как считаем». `fn` вызывается только при смене `state`. `tick()` проверяет срок готовности; контроллер вызывает его раз в секунду.

**Проверка.**

- `npm test`, `share-tracker.test.mjs`, синтетические последовательности:
  - до готовности `unknown`, после — `none`;
  - запрос → `choosing` → вкладка → `tab` → конец → `none`;
  - запрос → окно → `window`; запрос → экран → `screen`; отмена выбора → `none`;
  - вкладка и новый запрос → `choosing`;
  - смена `browser` на `monitor` в снимке → `screen`;
  - картинки во фреймах `top` и `sub`, `monitor` во `sub` → `screen`;
  - неизвестный `surface` → `unknown`;
  - `hook/lost` → `unknown` навсегда;
  - нет `main/ready` 3 с → `broken`; готовность засчитывается только от главного фрейма.
- `npm run test:e2e`, `share-tracking.test.mjs`: в мире плагина создать `bridge` и `tracker` и подписаться. Весь экран — `none → choosing → screen → none` после `stopPresent()`. Вкладка — `none → choosing → tab → none`. `breakHook()` → `unknown`.

**Чего не делать.** Не доверять сообщениям не с `meet.google.com`. Не считать слежение надёжным по ответу вложенного фрейма. Никаких `chrome.*` в этих файлах.

### Task 7. Окно подсказок

**Модель:** Opus 5.5 high — окно не должно попасть к лиду и мешать демо.

**Прочитать:** «Список карточек» (что на карточке), «Что делает плагин при каждом ShareState», «Тексты интерфейса»; в PRD «Показ подсказки и скрытие при демонстрации экрана» — раздел 4.

**Что сделать.** `hint-window.js`: открыть, закрыть, заметить закрытие, нарисовать шапку, совет и карточки.

**Файлы.**

- Заполнить: `extension/content/hint-window.js`.
- Создать: `test/e2e/hint-window.test.mjs`.
- Образец: в `apps/experiments/0001-hint-window/src/content.js` — `openPip`, `adoptPip`, `closePip`, `onPipHide`, `renderPip`, `PIP_CSS`.

`BC.hintWindow.create({ onCollapse, onExpand, onShowAll, onTipDismiss, onClosed })` → `{ open(), close(reason), isOpen(), isShown(), waitClosed(ms), render(model) }`.

- `open() → Promise<boolean>`. Вызывать синхронно, в обработчике клика или сообщения с кликом: `documentPictureInPicture.requestWindow({ width: WINDOW_WIDTH, height: WINDOW_HEIGHT, disallowReturnToOpener: true, preferInitialWindowPlacement: false })`. Без клика Chrome откажет — вернуть `false`, не бросать исключение. Открылось — `<html data-bc-hints>`, `document.title = 'BC hints'`, стили, подписка на `pagehide`.
- `close(reason)` — закрыть и запомнить, что закрыл плагин. Вызван, пока окно открывается, — закрыть сразу после открытия. `isOpen()` истинно и пока окно открывается.
- `isShown()` — окно на экране: от `open()` до `pagehide`. В отличие от `isOpen()`, истинно и для окна, которое уже закрывается: `w.closed` встаёт при `close()`, а окно уходит позже. По нему решает гейт.
- `onClosed({ byUs, reason })` — при любом закрытии; `byUs: false`, если закрыл менеджер или Meet.
- `waitClosed(ms) → Promise<boolean>` — закрыто ли окно к сроку.
- `render(model)`, где `model = { mode: 'normal' | 'blank', tip, expanded: [Card], rows: [Card], moreCount, newestId }`, `Card = { id, label, title, body }`. У `<body>` — `data-mode`.
  - `blank` — серый фон `#4a4f57`, ни текста, ни кнопок.
  - `normal`: шапка — зелёная точка и Assistant is on; совет с кнопкой Got it; развёрнутые карточки — подпись, заголовок, текст целиком, кнопка × с подсказкой Close; строки «▸ подпись — заголовок» в одну строку с многоточием; ссылка «N more». У самой новой — полоса слева `#1a73e8`.
  - Стиль: фон окна `#1d2127`, карточки светлые `#fef7e0` с тёмным текстом, системный шрифт 13 px, подпись 11 px заглавными.

**Проверка.** `npm run test:e2e`, `hint-window.test.mjs`, в мире плагина на поддельной Meet:

- `open()` без клика → `false`, окна нет; с `userGesture: true` → `true`, `meet.pip()` — наше, около 400×460.
- `render` с 2 развёрнутыми и 6 свёрнутыми → в окне 2 карточки с подписью, заголовком и текстом, 5 строк и «1 more»; у новой — отметка.
- Клики (`element.click()` в окне) → `onCollapse(id)`, `onExpand(id)`, `onShowAll()`, `onTipDismiss()`.
- `blank` → текста нет.
- `close('test')` → `onClosed({byUs: true})`; `close()` самого окна из теста → `onClosed({byUs: false})`.
- Окно Meet (`#meetpip`) вытесняет наше → `onClosed({byUs: false})`.

**Чего не делать.** Только `textContent`, никакого `innerHTML` с данными. Никаких `focus()`: карточка не должна прерывать набор текста в демо. Не открывать окно из мира страницы. Не обрезать текст карточки по строкам: в узком окне он переносится.

### Task 8. Плашка на странице Meet и вход в звонок

**Модель:** Sonnet 5.5 high — простые части по образцу эксперимента, всё проверяют тесты.

**Прочитать:** «Плашка на странице Meet», «Что делает плагин при каждом ShareState», «Тексты интерфейса»; в PRD «Показ подсказки и скрытие при демонстрации экрана» — разделы 3 и 5; в обзоре эпика — «Приватность».

**Что сделать.** `page-panel.js` — плашка на странице Meet. `call-detector.js` — вход в звонок и выход из него.

**Файлы.**

- Заполнить: `extension/content/page-panel.js`, `extension/content/call-detector.js`.
- Создать: `test/unit/call-detector.test.mjs`, `test/e2e/page-panel.test.mjs`.
- Образец: в `content.js` эксперимента — `mountUi`, `showPrompt`, `showToast`, `LEAVE_SELECTOR`, `updateInCall`.

`BC.pagePanel.create({ hostId = 'bc-assistant-panel' })` → `{ mount(), showReminder({ text, timeoutMs, onClose }), showOffer({ kind, text, actionLabel, onAction }), hide(kind?), setSuppressed(bool), current() → { kind, text, visible } }`. Правила — «Плашка на странице Meet». Хост: `position: fixed`, слева сверху, `z-index` максимальный, открытый shadow root, атрибут `data-kind` — вид текущего сообщения. `mount()` ждёт `document.body`.

`BC.callDetector.create({ queryLeaveButton, now, confirmLeftMs })` → `{ onPc({connected, total}), tick(), inCall(), subscribe({ onJoined, onLeft }) }`. В звонке — `connected > 0` или видна кнопка выхода (селекторы из образца). Вышел — оба признака пропали и не вернулись за `LEFT_CONFIRM_MS`. `tick()` раз в секунду вызывает контроллер.

**Проверка.**

- `npm test`, `call-detector.test.mjs`: вход по соединению; вход по кнопке; выход через 2,5 с, не раньше; короткий провал соединения — не выход; повторный вход после выхода снова даёт `onJoined`.
- `npm run test:e2e`, `page-panel.test.mjs`, в мире плагина с `hostId: 'bc-test-panel'`: напоминание видно и пропадает через `timeoutMs: 300`; крестик прячет; у предложения настоящий клик по кнопке вызывает `onAction`, и в нём `navigator.userActivation.isActive === true`; `setSuppressed(true)` прячет, `false` возвращает то же сообщение; новое сообщение заменяет старое.

**Чего не делать.** Только `textContent`. Не трогать DOM Meet, кроме своего хоста. Не показывать плашку при `setSuppressed(true)`, даже если пришло новое сообщение.

### Task 9. Вкладка Meet: сеанс и карточки

**Модель:** Opus 5.5 high — связывает все части вкладки.

**Прочитать:** «Где живёт каждая часть», «Конверт», «Каталог сообщений PRD «Показ подсказки и скрытие при демонстрации экрана»», «Включение», «Сеанс», «Список карточек», «Плашка на странице Meet», «Тексты интерфейса», «Данные».

**Что сделать.** Первая половина `controller.js`: старт вкладки, сообщения от меню и фоновой части, сеанс, показ карточек, действия менеджера, напоминание, выход из звонка. Правила приватности — task 10, но `tracker` подключить уже здесь.

**Файлы.**

- Заполнить: `extension/content/controller.js`.
- Создать: `test/e2e/session-flow.test.mjs`.

Вход и выход — сообщения `to: "page"` из «Каталога сообщений». Правила — «Сеанс», «Список карточек», «Плашка на странице Meet».

- Старт: `pageId = crypto.randomUUID()`; `page/hello` → `SessionState`; `cardset/get`; `tipDismissed` из `chrome.storage.local`; создать `bridge`, `tracker`, `callDetector`, `hintWindow`, `pagePanel`, `cardList`; таймер раз в секунду — `tracker.tick()` и `callDetector.tick()`; `pagePanel.mount()`.
- `session/turn-on`: слежение ненадёжно → `{ok: false, reason: "tracking"}`, сеанс не включать. Иначе первой строкой `openWindow('turn-on')`, затем `session/start`, ответ `{ok: true}`.
- `openWindow(reason)` — единственный путь к `hintWindow.open()`, синхронный: сеанс выключен и это не `turn-on` → `off`; слежение ненадёжно → `tracking`; ShareState не `none`/`tab` → `sharing`; окно уже открыто → нарисовать. `open()` вернул `false` или включение пришло во время показа (`sharing`) → предложение «окно не открылось». Если плашка скрыта, оно покажется после показа.
- `window/open` от меню → `openWindow('menu')`, ответ — результат.
- `page/status` — по каталогу. `meeting` — путь страницы вида `/abc-defg-hij`, как в эксперименте.
- `SessionState` `on` → новый список (только при новом `callId`: состояние приходит и ответом на `session/start`, и отдельным сообщением), спрятать напоминание, нарисовать. `off` → закрыть окно, очистить список и предложения.
- `ShowCard`: проверить договорённость и `cardId` по набору; помощник выключен — пропустить. `cardList.show`, нарисовать. Окно закрыто при `none`/`tab` → предложение «карточка при закрытом окне».
- Карточки для окна: `cardList.view()` и `CardSet` → `Card = { id, label: 'Optimove · Price', title, body }`; `label` — имя конкурента и `TOPIC_LABELS`.
- Действия менеджера в окне → `cardList` → `CardUserEvent` в фоновую часть.
- `callDetector`: вошёл, помощник выключен → напоминание на `REMINDER_MS`; вышел, включён → `session/stop {reason: "call_ended"}`.
- Совет — пока `tipDismissed` не `true`; Got it → записать.
- Журнал: `log(type, data)` → `log/append` в `try/catch`. Записывать включение, открытие и закрытие окна, карточку (`cardId`, задержка `Date.now() - at`), действия менеджера, вход и выход.

**Проверка.** `npm run test:e2e`, `session-flow.test.mjs`, на поддельной Meet:

- В звонке — напоминание; через 15 с его нет.
- `b.turnOn(meet)` → окно открыто, Assistant is on, совет виден; `session/get` — включён для этой вкладки. В вывод теста — каким путём открылось: `gesture` или `offer-click`.
- Got it → совета нет и после повторного включения.
- `BC.testMenu.showCards` в фоновой части: одна, две, третья — порядок по «Списку карточек»; повтор не задваивает.
- Тестовый режим, клик × в окне → в журнале `CardUserEvent collapsed` из фоновой части.
- `leaveCall()` → не позже чем через 5 с сеанс выключен (`call_ended`), окно закрыто.
- Новое включение, `meet.reload()` → сеанс выключен (`call_ended`).
- Turn off из фоновой части → окно закрыто, список пуст.
- `b.problems` пуст.

**Чего не делать.** Никаких `await` до `openWindow` в `session/turn-on`: клик пропадёт. Не включать сеанс при ненадёжном слежении. Не показывать карточки при выключенном помощнике.

### Task 10. Вкладка Meet: приватность

**Модель:** Opus 5.5 high — главное требование эпика.

**Прочитать:** «Показ окна или всего экрана», «ShareState: как считаем», «Что делает плагин при каждом ShareState», «Гейт», «Плашка на странице Meet», «Тексты интерфейса»; в PRD «Показ подсказки и скрытие при демонстрации экрана» — раздел 5; в обзоре эпика — «Приватность».

**Что сделать.** Вторая половина `controller.js`: правила при каждом ShareState, гейт, счётчик скрытых карточек, предложения вернуть окно, защита при обновлении плагина. Набор проверок приватности, который перезапускают в следующих задачах эпика.

**Файлы.**

- Менять: `extension/content/controller.js`.
- Создать: `test/e2e/privacy-screen.test.mjs`, `privacy-tab.test.mjs`, `privacy-misc.test.mjs`.

Правила — «Что делает плагин при каждом ShareState», «Гейт», «Плашка на странице Meet».

- `tracker.subscribe`: окно — карточки, пустое или закрыто (`close('privacy')`); `pagePanel.setSuppressed(!hintsVisible)`; скрытый период — начало, счётчик разных `cardId`, был ли `window`/`screen`/`unknown`; при возврате — предложение «после показа».
- `onGateRequest`: окно на экране (`isShown()`: открыто, открывается или ещё закрывается) → `close('gate')`, `waitClosed(WAIT_CLOSED_MS)`, `reply({closedWindow: true})`; нет → `reply({closedWindow: false})`. ShareState не ждать.
- Окно открылось, а ShareState уже `window`, `screen` или `unknown` → закрыть сразу. `choosing` → оставить открытым и пустым (правило в «Что делает плагин при каждом ShareState»).
- `onClosed({byUs: false})` при включённом помощнике → предложение «окно закрыто». Если плашка скрыта, оно покажется после показа.
- Плагин обновили или выключили — `chrome.runtime?.id` пропал. Проверять раз в 2 с (`ALIVE_CHECK_MS`) и при ошибке любого вызова `chrome.*`. Тогда закрыть окно, убрать плашку, остановить таймеры и связь с перехватом.
- Журнал: каждая смена ShareState; гейт — `id`, `surface`, сколько ждали, `closedWindow`; итог скрытого периода.

**Проверка.** `npm run test:privacy` и весь `npm run test:e2e`:

- `privacy-screen` (`picker: 'screen'`), помощник включён, карточка на экране:
  - начали показ → пока идёт выбор, окно пустое, плашка скрыта;
  - выбрали экран → окно закрыто; в ответе гейта `closedWindow: true`, поддельная Meet получила картинку не раньше чем через 250 мс после ответа;
  - карточка во время показа → окна нет, плашки нет; `window/open` → `sharing`;
  - `stopPresent()` → плашка: 1 hint was hidden и Show hints; клик → окно с этой карточкой.
- `privacy-tab` (`picker: 'tab'`): во время выбора окно пустое, после — снова карточки; картинка не задержана; карточка во время показа видна сразу; плашка видна; после показа сообщений нет.
- `privacy-misc`:
  - `#meetpip` вытесняет наше окно → предложение «окно закрыто» → клик → наше вернулось;
  - `breakHook()` → окно закрыто, `page/status.tracking` — `broken`, `session/turn-on` отвечает `tracking`;
  - Turn on во время выбора → сеанс включён, окна нет, плашки нет; выбрали вкладку → на плашке The hint window needs one more click;
  - `session/turn-on` без клика (`userGesture: false`) → предложение «окно не открылось»;
  - `chrome.runtime.reload()` в фоновой части → не позже чем через 3 с старое окно закрыто, плашки нет.
- `b.problems` пуст.

**Чего не делать.** Не открывать окно ни по какой причине при `choosing`, `window`, `screen`, `unknown`. Не зависеть от ответа фоновой части в коде приватности. Ничего не показывать на плашке и в окне во время показа окна или экрана. Не ослаблять проверки: падает тест приватности — это ошибка в коде или вопрос владельцу.

### Task 11. Меню значка и тестовые карточки

**Модель:** Opus 5.5 high — включение и возврат окна держатся на передаче клика.

**Прочитать:** «Каналы», «Каталог сообщений PRD «Показ подсказки и скрытие при демонстрации экрана»», «Включение», «Меню значка», «Тексты интерфейса»; в PRD «Показ подсказки и скрытие при демонстрации экрана» — разделы 3 и 6.

**Что сделать.** Меню значка: состояние, Turn on, Turn off, Show hint window, переход во вкладку Meet, ссылки, тестовые карточки.

**Файлы.**

- Заполнить: `extension/pages/popup.html`, `popup.css`, `popup.js`, `pages.css`.
- Создать: `test/e2e/popup.test.mjs`.

Состояния — «Меню значка», тексты — «Тексты интерфейса».

- При открытии меню: `page/status` и `session/get`. `tracking: "starting"` → повторить через 500 мс, не дольше 3 с. Вкладка не ответила → «Reload the Meet tab…».
- Turn on и Show hint window: первой строкой обработчика `chrome.tabs.sendMessage(tab.id, BC.msg('page', …), {frameId: 0})`, до неё никаких `await`. По ответу: `ok` → закрыть меню; `tracking` → состояние «слежение не работает».
- Turn off → `session/stop {reason: "user"}`.
- Go to Meet tab → `chrome.tabs.update(id, {active: true})` и `chrome.windows.update(windowId, {focused: true})`. Вкладка — та, где включён сеанс, иначе первая вкладка звонка.
- Reload Meet tab → `chrome.tabs.reload(id)`.
- Тестовые карточки — только при `testMode`: 9 строк «Конкурент · Тема» с Show и In 5 s, ниже Two at once (`optimove.price` + `smartico.integrations`) и Two in 5 s (`mindbox.feature` + `optimove.integrations`). Отправка — `test/show-cards`. Помощник выключен → кнопки неактивны, подсказка.
- Для проверок: `BC.popup = { refresh(tab?), turnOn(tabId), showWindow(tabId), turnOff() }`. `refresh()` без аргумента берёт активную вкладку текущего окна.

**Проверка.** `npm run test:e2e`, `popup.test.mjs`. Меню открыто как страница плагина в отдельном окне, вкладка Meet передаётся в `refresh(tab)`:

- Вкладка демо → текст про звонок и Go to Meet tab.
- Вкладка без контент-скрипта: `refresh({ id: <вкладка демо>, url: 'https://meet.google.com/abc-defg-hij' })` → Reload the Meet tab…
- Выключен → Turn on. `turnOn(tabId)` с `userGesture: true` → окно открыто; если открылось через плашку — записать в вывод теста.
- Включён, окно закрыто → Show hint window; `showWindow(tabId)` с `userGesture: true` → окно открыто.
- `breakHook()` → «слежение не работает», Turn on нет.
- Тестовый режим: 9 строк и две пары. In 5 s и сразу закрыть страницу меню → карточка в окне через 5 ± 1 с.

**Чего не делать.** Никаких `await` и проверок до отправки команд, которым нужен клик. Не показывать тестовые карточки без тестового режима. Не включать помощника не во вкладке Meet.

### Task 12. Памятка, настройки, журнал

**Модель:** Sonnet 5.5 high — статичные страницы и простая логика.

**Прочитать:** «Тексты интерфейса» (памятка, настройки), «Данные», «Каталог сообщений PRD «Показ подсказки и скрытие при демонстрации экрана»» (`log/append`); в PRD «Показ подсказки и скрытие при демонстрации экрана» — раздел 2.

**Что сделать.** Памятка: открывается после установки и из меню. Настройки: тестовый режим и журнал событий.

**Файлы.**

- Заполнить: `extension/pages/welcome.html`, `extension/pages/options.html`, `options.js`. В `router.js`: `runtime.onInstalled` с `reason: "install"` → открыть памятку.
- Создать: `test/e2e/pages.test.mjs`.

- Памятка — текст «Памятка» из «Текстов интерфейса», 7 пунктов.
- Настройки: переключатель Test mode — `chrome.storage.local.testMode`; журнал — число записей, поле только для чтения с записями по одной JSON-строке, Copy и Clear (`log/clear`); версия плагина.

**Проверка.** `npm run test:e2e`, `pages.test.mjs`: на новом профиле после загрузки открылась вкладка памятки с 7 пунктами; переключатель меняет `testMode`; в тестовом режиме после показа экрана в журнале есть смены ShareState и гейт; Clear очищает; без тестового режима журнал не растёт.

**Чего не делать.** Не писать в журнал текст карточек и ничего о собеседниках: только события, `cardId`, время. Не открывать памятку при обновлении плагина.

### Task 13. Инструкция для менеджеров и архив

**Модель:** Sonnet 5.5 high — текст и скрипт архива.

**Прочитать:** «Структура кода», «Как проверяем» (первый запуск); в PRD «Показ подсказки и скрытие при демонстрации экрана» — раздел 1; в обзоре эпика — «Пилот».

**Что сделать.** Инструкция по установке и обновлению, по-английски. Сборка архива для менеджеров.

**Файлы.**

- Создать: `INSTALL.md`, `tools/pack.mjs`, `test/unit/pack.test.mjs`.
- Менять: `README.md` — как собрать архив и куда он ложится.

- `INSTALL.md` — для Mac, не дольше 5 минут:
  - распаковать `bc-assistant-<version>.zip`, перенести папку `bc-assistant` в домашнюю папку (не в Documents, Desktop, Downloads: iCloud и запрос доступа macOS) и не удалять: Chrome грузит плагин из неё;
  - `chrome://extensions` → Developer mode → Load unpacked → выбрать `bc-assistant`;
  - откроется памятка;
  - закрепить значок: значок пазла → булавка у BC assistant;
  - обновить открытые вкладки Meet.
  - Обновление: заменить папку новой на том же месте → в `chrome://extensions` кнопка обновления на карточке плагина → обновить вкладки Meet.
  - Удаление.
  - Названия пунктов Chrome — английские.
- `tools/pack.mjs` → `dist/bc-assistant-<version из manifest>.zip` в корне репозитория. Внутри одна папка `bc-assistant/` с содержимым `extension/`. Утилита Mac: `ditto -c -k --keepParent`. Ключ `--out <папка>` — для теста.

**Проверка.** `npm test`, `pack.test.mjs`: архив собран во временную папку; `unzip -l` показывает `bc-assistant/manifest.json`, все файлы из manifest и ничего из `test/`, `tools/`, `.cache/`.

**Чего не делать.** Не коммитить архив: `dist/` в `.gitignore`. Не класть в архив служебные файлы.

### Task 14. Проверка кода и подготовка к звонку

**Модель:** Opus 5.5 high — проверка кода после Sonnet и последняя проверка приватности.

**Прочитать:** весь этот документ, включая «Как владелец проверяет на звонке»; весь PRD «Показ подсказки и скрытие при демонстрации экрана»; в эксперименте 0001 — «Результаты» и «Что узнали сверх вопросов».

**Что сделать.** Свежим взглядом проверить весь код плагина, исправить найденное, дважды прогнать все проверки, собрать архив для звонка.

**Файлы.** Любые в `apps/chrome-extension/` — по находкам. В этом дизайне — заметки.

1. `/code-review high` по изменениям с коммита этого дизайна. Особое внимание: гейт и закрытие окна; правила ShareState; нет `await` перед открытием окна; нет `innerHTML` и `focus()`; работа после засыпания фоновой части и после обновления плагина.
2. Исправить найденное, на каждую ошибку — тест.
3. `npm test` и `npm run test:e2e` — два раза подряд без падений.
4. `npm run pack`. Сверить раздел «Как владелец проверяет на звонке» с тем, что получилось.

**Проверка.** Все проверки зелёные два прогона подряд, архив собран, в заметках — что нашла проверка кода.

**Чего не делать.** Не менять поведение продукта без правки PRD. Не ослаблять тесты.

## Как владелец проверяет на звонке

После task 14.

1. Удалите тестовый плагин BC spike 0001: `chrome://extensions` → «Удалить». Иначе два плагина будут одновременно перехватывать показ экрана.
2. Поставьте плагин из архива по `INSTALL.md` и засеките время: это проверка 1.
3. Настройки плагина → Test mode: в меню значка появятся тестовые карточки.
4. «Лид» — телефон в том же звонке. Вторая вкладка — демо, любой сайт.
5. Пройдите таблицу Definition of Done PRD «Показ подсказки и скрытие при демонстрации экрана».
6. После звонка: настройки → Copy, журнал и ответы — в чат треда.

## Что передаём расшифровке и распознаванию момента

- **PRD «Расшифровка звонка».**
  - Тот же клик Turn on: меню получает `chrome.tabCapture.getMediaStreamId({targetTabId})` в том же обработчике, после отправки `session/turn-on`.
  - Запись звука запускает и останавливает фоновая часть по изменению сеанса. Лимит 2 часа — `session.stop('time_limit')`.
  - `TranscriberStatus` идёт через маршрутизатор во вкладку, в шапку окна.
  - Сообщения во время показа откладывает вкладка: у неё есть ShareState. Если ShareState понадобится фоновой части, например чтобы не менять значок при лимите во время показа, вкладка начнёт его присылать.
  - Пункт про наушники — в памятку. Тестовый режим — тот же переключатель.
- **PRD «Распознавание момента».**
  - Распознавание отдаёт `ShowCard` через `BC.router.deliverShowCard`.
  - `CardUserEvent` уже приходит в маршрутизатор — подключить к распознаванию.
  - Три карточки `summary` — в `cardset.json`; подпись Summary в окне уже есть. Словари — поля `featureKeywords` и `topicKeywords`.

## Прогресс

☐ не начат · ◐ в работе · ☑ готов, проверка прошла.

| № | Task | Модель | Статус | Заметки |
|---|---|---|---|---|
| 1 | Каркас плагина и проверки логики | Sonnet 5.5 high | ☑ | 30.11.2026. `npm test`: 14 из 14. Заглушка `main-world.js` — только пустая обёртка, без `BC` (правило кода для мира страницы важнее общего шаблона заглушки). Страницы `pages/*.html` пока без скриптов; `popup.js`, `options.js`, `*.css` добавят их task. `SHARE_STATE` в `BC.MSG` нет: в каталоге PRD «Показ подсказки и скрытие при демонстрации экрана» такого сообщения нет |
| 2 | Проверки в настоящем Chrome и значки | Opus 5.5 high | ☑ | 30.11.2026. Делал Sonnet 5.5, не Opus: нужна проверка кода на Opus. `npm test`: 15 из 15, `npm run test:e2e`: 6 из 6 (Chrome for Testing 158). Chrome и скачивание в песочнице агента не работают: `setup:chrome`, `test:e2e`, `icons` запускать вне песочницы. `meet.clickSelector(css)` внесён в API обвязки 30.11.2026: клик по элементу страницы, чтобы task не считали координаты сами; прокручивает к элементу и падает, если его что-то перекрывает. `tools/make-icons.mjs` берёт `startBrowser` из harness и запускает Chrome без плагина: manifest со ссылкой на отсутствующие значки не грузится. Проверено руками: `problems` ловит ошибки плагина и не ловит ошибки страницы; `picker: screen` даёт `monitor`, `tab` — `browser`; `meet.pip()` видит окно Meet. `turnOn` не проверен до task 8–9. 01.12.2026, по проверке кода Opus: `turnOn` ждёт именно наше окно и падает с текстом ошибки, если сообщение не дошло или ответ `ok: false`; `panel()` берёт текст без `<style>`, подписи кнопок без лишних пробелов; после обрыва связи с Chrome вызовы сразу падают, а не висят; при ошибке запуска Chrome закрывается; `problems` ловит и страницы, которые плагин открыл сам, и вложенные фреймы Meet; из кэша берётся самый новый Chrome. Нашлось: без разрешения камеры звонок на поддельной Meet не соединялся (кроме `picker: screen`) — harness теперь разрешает камеру и микрофон для Meet, тест ждёт `connected` |
| 3 | Набор карточек и правила списка | Sonnet 5.5 high | ☑ | 01.12.2026. `npm test`: 32 из 32. Делал Sonnet 5.5: нужна проверка кода на Opus. Решения по мелочам: `newestId` — развёрнутая карточка с последней активностью (повтор уже развёрнутой не двигает её, но отмечает полосой); в `rows` порядок по времени последней активности (пришла или развёрнута менеджером; × и автосворачивание его не меняют); при равных временах порядок держит внутренний счётчик. `cardset.load()` кэширует только успешный результат. `cardset.json` собран скриптом из `apps/experiments/0001-hint-window/data/cards.json`, тексты не менялись, кроме Mindbox · Feature. 01.12.2026, по проверке кода Opus: третья карточка сворачивает ту, у которой самая давняя последняя активность (решение владельца, PRD «Показ подсказки и скрытие при демонстрации экрана» и «Список карточек» обновлены); `now` в `card-list` идёт только в `CardUserEvent.at`, порядок — по порядку вызовов. `validate`: слова в `aliases`, `blocked`, `featureKeywords`, `topicKeywords` — непустые, без пробелов по краям; `aliases` и `blocked` — в нижнем регистре (`featureKeywords` нет: в архитектуре пример `"AI"`); alias не повторяется у разных конкурентов и не совпадает с `blocked`; заголовок и текст не из одних пробелов; перевод строки в конце текста не считается строкой. Лимиты карточки — `BC.config.CARD_*`. `load()` отдаёт замороженный объект, параллельные вызовы делают один `fetch`, битый JSON даёт ошибку с именем файла. `npm test`: 36 из 36 |
| 4 | Фоновая часть: сеанс, маршрутизатор, тестовые карточки, журнал | Opus 5.5 high | ☑ | 01.12.2026. Делал Opus 5.5: нужна проверка кода в новом треде (правило CLAUDE.md). `npm test`: 68 из 68, `npm run test:e2e`: 12 из 12 (вне песочницы). Решения по мелочам: повторный `session/start` с той же вкладки и страницы — не новое включение, `callId` прежний; `page/hello` и `session/start` принимаются только из главного фрейма вкладки `https://meet.google.com`; `page/hello` чужой вкладки получает `{state: "off"}`; новая страница во вкладке сеанса выключает его (`call_ended`), `SessionState` во вкладку при этом не шлём — его несёт ответ на `page/hello`; `session/stop` из вкладки Meet действует только на её собственный сеанс (выход из звонка в другой вкладке не выключает помощника), из меню — всегда; извне принимаются только причины `user` и `call_ended`; изменения сеанса идут строго по очереди: два `session/start` одновременно дают один сеанс; сохранённый сеанс с неверным форматом считается выключенным; `deliverShowCard` → `true`, только если вкладка ответила `{ok: true}`; карточки тестового меню не уходят, если помощника выключили за время задержки; `log/append` отвечает `{ok: true}`, чтобы отправитель не получал ошибку «нет ответа»; `testMode` проверяется при записи пачки, записи без `t` или `type` отбрасываются; фоновая часть сама пишет в журнал `session/on`, `session/off`, `ShowCard/sent\|dropped\|failed\|invalid`, `CardUserEvent`. `BC.diagLog.flush()` — сверх описания, нужен `read()`. Лимит сеанса 2 часа (`time_limit`) не делал: по решению 16 он в PRD «Расшифровка звонка». 01.12.2026, по проверке кода Opus: `session/stop` из вкладки проверяет «сеанс мой» внутри очереди сеанса (`BC.session.stop(reason, {tabId})`), иначе включение в другой вкладке между проверкой и выключением выключалось бы поздним `call_ended` старой вкладки; чужая вкладка получает в ответ `{state: "off"}`, а не `SessionState` чужого сеанса; сохранённый сеанс `on` без `callId`, `startedAt`, `tabId` или `pageId` считается выключенным; упавший `session.init()` повторяется на следующем сообщении, а не ломает маршрутизатор до перезапуска; ошибки в таймерах тестовых карточек и журнала не дают необработанных rejection. `npm test`: 73 из 73, `npm run test:e2e`: 12 из 12 |
| 5 | Перехват демонстрации в коде Meet | Opus 5.5 high | ☑ | 01.12.2026. Делал Opus 5.5: нужна проверка кода в новом треде. `npm test`: 73 из 73, `npm run test:e2e`: 24 из 24 (вне песочницы). Решения по мелочам: гейт работает в любом фрейме: вложенный ждёт `gate/ack` от `window.top` (ответ в `event.source`, раздел «Каналы»); сообщения `from: "page"` принимаются только от `window.top` с `https://meet.google.com`; картинка без видеодорожек или без `displaySurface` считается «не вкладкой» и держится; при выборе сначала `gate/request`, потом снимок с картинкой (в любом порядке допустимо); `setFocusBehavior` глотает только `InvalidStateError` и только у `CaptureController`, чью картинку держал гейт, остальные ошибки доходят до Meet (проверено в Chrome 158: опоздание — `InvalidStateError` «window of opportunity for focus-decision is closed», неверное значение — `TypeError`); флаг от двойного запуска — `window.__bcHintsMain`; опрос соединений звонка идёт, только пока они есть. Тест: «слушатель» ставится после загрузки страницы и может пропустить соединение самой поддельной Meet, поэтому тест заводит своё соединение через `new RTCPeerConnection` и кладёт его в `__pcs`, чтобы `leaveCall()` закрыл и его. Для `picker: tab` тест жмёт `#presentScreen`: с `preferCurrentTab` (`#present`) Chrome не выбирает вкладку по названию и запрос висит — в README плагина. Время, увиденное «слушателем», сравнивается с допуском 15 мс: он слышит сообщение чуть позже перехвата. Проверено поломкой: без паузы 250 мс и с удержанием вкладки тест падает. 01.12.2026, по проверке кода Opus: ошибок в `main-world.js` не нашлось, расхождений с дизайном нет. Тест не подогнан, но пропускал две поломки — дописаны проверки: при `closedWindow: false` картинка уходит сразу (меньше 200 мс после ответа, «Гейт», шаг 3); копии картинки (`track.clone()`, `stream.clone()`) остаются в снимке живыми после `stopPresent()` и пропадают не позже 1 с после их `stop()`. Обе проверки падают на поломке (гейт всегда ждёт 250 мс; нет обёрток `clone`). Остаётся слабым: для вкладки «меньше 100 мс после выбора» отсчитывается от снимка, который шлёт сам перехват, — другой метки выбора у теста нет. `npm test`: 73 из 73, `npm run test:e2e`: 25 из 25 |
| 6 | Слежение за демонстрацией: ShareState | Opus 5.5 high | ☑ | 01.12.2026. Делал Opus 5.5: нужна проверка кода в новом треде. `npm test`: 108 из 108, `npm run test:e2e`: 30 из 30 (вне песочницы). Решения по мелочам: главный ли фрейм, `bridge` решает по `event.source === window`, а не по полю `frame` сообщения: вложенный фрейм не может выдать себя за главный (в Chrome 158 сравнение в изолированном мире работает — проверено поломкой); `reply` гейта отвечает один раз, и только явный `closedWindow: false` отпускает картинку без паузы, всё прочее уходит как `true`; `start()` сам шлёт `main/ping`, повторный `start()` ничего не делает; `call/pc` — только от главного фрейма; ошибка обработчика не ломает `bridge`, ошибка подписчика не мешает остальным. `main/ready` главного фрейма с `gdm: false` — сразу `broken` навсегда, как `hook/lost` (в том числе после `ok`); срок 3 с вышел — `broken` навсегда, поздний `main/ready` не засчитывается, даже если `tick()` между ними не звали; снимок, который не прочитать (нет `tracks`, `pending` не целое ≥ 0, дорожка не объект), считается живой картинкой `unknown` до следующего нормального снимка этого фрейма; дорожка без `live` считается живой, без `surface` — `unknown`; `subscribe` возвращает отписку. Тесты `bridge` (origin, `from`, подмена `top`, ответ гейта в спросивший фрейм) — в `share-tracker.test.mjs`, на поддельном `window`. Проверено поломкой: каждое правило из «ShareState: как считаем» и проверки `bridge` роняют хотя бы один тест. Не сделано: если вложенный фрейм с идущей картинкой исчезнет без последнего снимка, его картинка останется в расчёте и подсказки будут скрыты до перезагрузки вкладки (сторона безопасности; в поддельной Meet вложенных фреймов нет). 01.12.2026, по проверке кода Opus: ошибок и расхождений с дизайном в `bridge.js` и `share-tracker.js` нет, формат сообщений совпадает с `main-world.js`. Тесты не подогнаны: проверено поломками (главный фрейм по полю `frame`, поздний `main/ready` без `tick()`, без правила 4, ответ гейта не в спросивший фрейм, готовность от вложенного фрейма) — каждая роняет тесты. Дописан тест: срок ожидания `main/ready` по умолчанию — из `BC.config.READY_TIMEOUT_MS` (без теста переименование константы оставило бы слежение навсегда `starting`, а не `broken`). Ограничение про исчезнувший вложенный фрейм — в бэклоге. `npm test`: 109 из 109, `npm run test:e2e`: 30 из 30 |
| 7 | Окно подсказок | Opus 5.5 high | ☑ | 01.12.2026. Делал Opus 5.5: нужна проверка кода в новом треде. `npm test`: 109 из 109, `npm run test:e2e`: 43 из 43 (вне песочницы). Решения по мелочам: до первого `render` окно пустое (`blank`), любой `mode`, кроме `normal`, рисуется как `blank`; `tip` — флаг, текст совета постоянный; `open()` во время открытия отдаёт тот же Promise, при открытом окне — `true` без нового запроса; `close()` во время открытия закрывает окно сразу после открытия: `open()` → `false`, `onClosed({byUs: true, reason})`; повторный `close()` причину не меняет; при чужом закрытии `reason: null`; у каждого окна своя запись, поэтому поздний `pagehide` старого окна не путает, кто закрыл новое; окно, которое не удалось подготовить (метка, стили), закрывается сразу (`setup_failed`); `waitClosed` срабатывает по событию закрытия, без опроса (исправлено проверкой кода, см. ниже); `rows` рисуются как есть — режет `card-list`; переводы строк в тексте карточки сохраняются (`white-space: pre-line`). Нашлось: в headless Chrome любое окно PiP — 640×480, даже окно Meet с запросом 300×200, поэтому размер тест проверяет по параметрам `requestWindow` (шпион в мире плагина), а не по окну. Проверено поломкой: без закрытия во время открытия, с `innerHTML`, с `byUs` всегда `true`, без полосы у новой — каждая роняет тест. 01.12.2026, по проверке кода Opus: две ошибки. 1) `waitClosed` после `close()` отвечал «закрыто» сразу: флаг `w.closed` встаёт при `close()`, а окно уходит только к `pagehide` (в headless через 1,5–6,5 мс; гейт ждёт именно закрытия). Теперь `waitClosed` ждёт `pagehide`. 2) Окно закрыли (плагин или менеджер) и сразу открыли новое до `pagehide` старого — `onClosed` старого приходил, когда новое уже открыто, и task 9 показал бы плашку «окно закрыто» при открытом окне. Теперь закрытие окна, которое заменил новый `open()`, не сообщается. Тесты не подогнаны (поломки автора роняют их), но этих двух случаев не ловили — дописаны, обе проверки падают на старом коде. Дописана проверка исходника: нет `focus()` и вставки HTML. `npm test`: 109 из 109, `npm run test:e2e`: 45 из 45 |
| 8 | Плашка на странице Meet и вход в звонок | Sonnet 5.5 high | ☑ | 01.12.2026. Делал Sonnet 5.5: нужна проверка кода на Opus. `npm test`: 122 из 122, `npm run test:e2e`: 59 из 59 (вне песочницы). Решения по мелочам: `onClose` у напоминания — только по крестику, не по таймеру; таймер напоминания идёт и пока плашка скрыта (`setSuppressed`), истёк — сообщение пропало; кнопка предложения сама плашку не прячет — прячет контроллер, когда окно открылось; пока плашка скрыта, сообщения в DOM страницы нет совсем (хост `display: none`, содержимое убрано), `data-kind` и `current()` сообщение помнят; `hide(kind)` с другим видом ничего не делает; вид сообщения (`kind`) плашка не проверяет, виды предложений задаёт контроллер (task 9); выход — `>=` `confirmLeftMs` (ровно 2500 мс — выход); `tick()` читает кнопку выхода, `onPc` — только соединения; вход по кнопке виден на следующем `tick()`; `callDetector.LEAVE_SELECTOR` — наружу для проверок; если в странице уже есть элемент с тем же `hostId` (плашка старой версии плагина), `mount()` его убирает. Сверх описания: в e2e — проверка `callDetector` с настоящим селектором на поддельной Meet (кнопка есть → в звонке, `leaveCall()` → выход через `confirmLeftMs`) и проверка, что плашка добавляет в страницу только свой хост. Проверено поломкой: без сброса таймера при замене, показ при `setSuppressed`, `onClose` по таймеру, `hide` без вида, `innerHTML`, без ожидания `body`; в детекторе — `>` вместо `>=`, без сброса отсчёта при возврате соединения, без сброса `inCall`, без учёта кнопки, выход без паузы — каждая роняет тест. 01.12.2026, по проверке кода Opus: одна ошибка против дизайна. Таймер напоминания шёл и при скрытой плашке: менеджер вошёл в звонок и сразу начал показ — напоминание пропадало, не показавшись («Сообщение не теряется»). Теперь таймер идёт, только пока напоминание на экране, после показа — снова полные 15 с. `setSuppressed` с тем же значением ничего не делает: раньше плашка пересоздавалась, и клик по Show hints в этот момент мог пропасть (task 10 зовёт `setSuppressed` на каждой смене ShareState, в том числе `tab`→`none`). `callDetector` по умолчанию считает время по `performance.now()`, а не `Date.now()`: системные часы прыгают после сна и синхронизации, и это давало бы ложный выход. Тесты не подогнаны, но таймаут напоминания мерили от момента, когда плашка уже пропала, — теперь от показа (250–1000 мс). Дописаны проверки на все три исправления, каждая падает на старом коде. Не меняли: кнопка выхода засчитывается, если она есть в DOM, а не видна, — так в эксперименте 0001, проверено на настоящей Meet. `npm test`: 124 из 124, `npm run test:e2e`: 61 из 61 |
| 9 | Вкладка Meet: сеанс и карточки | Opus 5.5 high | ☑ | 01.12.2026. Делал Opus 5.5: нужна проверка кода в новом треде. `npm test`: 124 из 124, `npm run test:e2e`: 72 из 72 (вне песочницы). `turnOn` в headless открывает окно путём `gesture`. Решения по мелочам: при Turn on окно открывается пустым (`blank`) и показывает Assistant is on только после `SessionState on` — не обещаем «включён», пока фоновая часть не включила; окно рисуется пустым, если помощник выключен, слежение ненадёжно, ShareState не `none`/`tab` или набор карточек ещё не пришёл; `session/start` не удался — окно закрывается, ответ `{ok: false, error}`; виды предложений на плашке — `offer-closed`, `offer-failed`, `offer-card` (task 10 добавит своё после показа), окно открылось или помощник выключен — прячутся только они; ответ на `window/open` синхронный: `ok: true` — окно запрошено, если не открылось — на странице предложение «нужен ещё один клик»; `ShowCard` ждёт набор карточек; помощник выключен или `cardId` нет в наборе — `{ok: false}`; предложение «карточка при закрытом окне» — только если подсказки сейчас разрешены; при выходе из звонка напоминание прячется; `BC.controller = {pageId, cards()}` — только для проверок. Не сделано, по дизайну это task 10: ответ на `gate/request` (пока перехват сам отпускает картинку через 500 + 250 мс), `setSuppressed`, счётчик скрытых, закрытие окна при показе; подписка на ShareState пока только перерисовывает окно. Журнал вкладки: `session/turn-on`, `window/open {reason}`, `window/closed {byUs, reason}`, `card {cardId, source, delayMs}`, `card/collapsed\|expanded`, `call/joined`, `call/left`. Выход из звонка до выключения — 3,4 с в трёх прогонах; по расчёту худший случай ≈ 5,5 с (опрос соединений 2 с + 2,5 с + тик 1 с), а лимит теста 5 с — тест изредка может упасть. Проверено поломкой: карточка при выключенном помощнике, список не чистится при выключении, нет `call_ended`, совет не сохраняется, нет предложения при чужом закрытии окна — каждая роняет тест. 01.12.2026, по проверке кода Opus: три ошибки и одна нестабильная проверка. 1) Turn on не удался, а окно ещё открывалось: после закрытия окна на плашке оставалось «нужен ещё один клик» при выключенном помощнике, и Show hints ничего не делал. Теперь «окно не открылось» показывается, только если помощник включён или ответ на `session/start` ещё не пришёл. 2) Набор карточек не загрузился при старте вкладки — после Turn on окно оставалось пустым до первой карточки. Теперь включение запрашивает набор заново. 3) Повторный Turn on при включённом помощнике, фоновая часть ответила ошибкой — окно закрывалось, а помощник оставался включён. Теперь окно закрывается, только если помощник выключен. 4) Выход из звонка: худший случай был 5,5 с при лимите дизайна 5 с. Опрос соединений в `main-world.js` теперь раз в 1 с (`PC_POLL_MS`, дизайн его не задаёт): худший случай 4,5 с; лимит теста не менялся. Тесты не подогнаны, но этих случаев не ловили — дописаны три проверки в `session-flow`, все три падают на старом коде (для первой окно в тесте открывается на 300 мс дольше, иначе в headless отказ не успевает прийти раньше окна). Нашлось: напоминание из task 9 слева сверху перекрывало тестовую кнопку `#focusTest` в `main-world.test.mjs` — тест изредка падал (2 из 9 прогонов); кнопка перенесена в правый нижний угол. Не исправляли: при выходе из звонка `session/stop` упал — окно остаётся открытым до выключения из меню; это сбой фоновой части, лиду окно не видно. `npm test`: 124 из 124, `npm run test:e2e`: 75 из 75 |
| 10 | Вкладка Meet: приватность | Opus 5.5 high | ☑ | 01.12.2026. Делал Opus 5.5: нужна проверка кода в новом треде. `npm test`: 124 из 124, `npm run test:privacy`: 18 из 18, `npm run test:e2e`: 93 из 93 (вне песочницы). Решения по мелочам: окно, открытое до начала показа, при `choosing` остаётся открытым и пустым (таблица «Что делает плагин при каждом ShareState»); сразу после открытия закрываем, только если ShareState уже `window`/`screen`/`unknown` — пустое окно при `choosing` так же безопасно, а после выбора вкладки возвращается без клика. Сообщение «после показа» (`offer-after-share`) — если в скрытом периоде был `window`/`screen`/`unknown` или плагин закрыл окно ради приватности (гейтом или сразу после открытия), помощник включён, окно закрыто; N — разные `cardId`, пришедшие, пока подсказки скрыты. Плашка скрыта и до готовности слежения (старт вкладки, `broken`). Плагин пропал: гейту не отвечаем (перехват держит картинку 750 мс), обработчики `bridge` молчат, слушатель сообщений снят, таймеры остановлены; плашка — `hide` + `setSuppressed(true)`, её хост остаётся в DOM скрытым (новая версия убирает его в `mount()`). Окно после `chrome.runtime.reload()` закрывается за ~2 с. Журнал вкладки: `share {state}`, `gate {id, surface, waitedMs, closedWindow, closed}`, `share/hidden {ms, hiddenCards, offer}`. Попутно исправлено (task 9, поймал `privacy-misc`): Turn on пришёл раньше, чем вкладка заметила вход в звонок, — напоминание заменяло «нужен ещё один клик», включение прятало напоминание, и менеджер оставался без окна и без предложения; теперь напоминание не показывается, пока ждём ответ на включение. Тесты: общие помощники — `test/e2e/privacy-helpers.mjs` (сверх списка файлов task): запись событий в мире страницы (сообщения перехвата, перерисовки окна, плашка), по ней проверяется порядок «окно пустое → запрос гейта → окно закрыто → ответ гейта». `choosing` держится так: при `picker: tab` Chrome ждёт вкладку BC Demo Tab, пока её нет. Нашлось: при показе вкладки Chrome переключает на неё, Meet уходит в фон и открывает своё окно — тесты смотрят только на наше окно; клик CDP по фоновой вкладке висит ~5 с — перед кликом по плашке тест делает вкладку Meet активной; capture-слушатель `message`, добавленный тестом позже, срабатывает после слушателя плагина — чтобы скрыть снимок с экраном от контент-скрипта, тест подменяет `window.postMessage`. Проверено поломкой: гейт не закрывает окно; отвечает `closedWindow: false`; не отмечает скрытый период; нет пустого окна при `choosing`; нет `setSuppressed`; нет счётчика; сообщение после показа без условия; окно не закрывается при `unknown`; нет проверки раз в 2 с — каждая роняет тест. 01.12.2026, по проверке кода Opus: три ошибки и три мелочи. 1) Гейт отвечал `closedWindow: false`, если окно уже закрывалось по другой причине (Turn off, `unknown` от другого фрейма): `isOpen()` ложно с момента `close()`, а окно на экране до `pagehide` — картинка уходила лиду без паузы, с окном в первых кадрах. Теперь гейт смотрит `hintWindow.isShown()` (новое, «Окно подсказок»): от `open()` до `pagehide`. 2) Окно закрыто, пришла карточка во время `choosing`, выбрали вкладку — на плашке ничего, менеджер не знал о подсказке. Теперь после скрытого периода без `window`/`screen`/`unknown` с новыми карточками — «New hint. The hint window is closed.», если на плашке нет другого предложения вернуть окно. 3) Попутное исправление task 10 теряло напоминание: вкладка заметила звонок, пока ждала ответ на Turn on, включение не удалось — плашка пустая до конца звонка. Теперь пропущенное напоминание показывается после неудачного включения. Мелочи: счётчик скрытых обнуляется при новом сеансе (иначе в N попадали карточки прежнего сеанса); `checkAlive()` и при ошибке `chrome.storage` и `addListener` (дизайн: «при ошибке любого вызова `chrome.*`»); 2 с — `BC.config.ALIVE_CHECK_MS`. Тесты не подогнаны: выборочно проверено поломкой (гейт отвечает `closedWindow: false`, нет `setSuppressed`) — роняют. Пропусков три, дописаны проверки: `isShown()` после `close()` (`hint-window`), карточка при `choosing` и закрытом окне (`privacy-tab`), напоминание после неудачного включения (`session-flow`); каждая падает на старом коде. Без теста: обнуление счётчика при новом сеансе, `checkAlive()` в `catch`. Окно, открывшееся при `choosing`, остаётся пустым, а не закрывается, как сделал автор: текст task противоречил таблице «Что делает плагин при каждом ShareState». Владелец выбрал вариант таблицы 01.12.2026, текст task и правило поправлены. `npm test`: 124 из 124, `npm run test:privacy`: 19 из 19, `npm run test:e2e`: 95 из 95 |
| 11 | Меню значка и тестовые карточки | Opus 5.5 high | ☑ | 01.12.2026. Делал Opus 5.5: нужна проверка кода в новом треде. `npm test`: 124 из 124, `npm run test:e2e`: 107 из 107, `npm run test:privacy`: 19 из 19 (вне песочницы). Turn on и Show hint window в headless открывают окно путём `gesture`; In 5 s — карточка через ~5,03 с. Решения по мелочам: порядок проверок состояния — не звонок Meet (адрес не `meet.google.com` или `page/status.meeting: false`) → вкладка не ответила → слежение не `ok` → включён в другой вкладке → включён здесь → выключен; «включён» и «где» берём из `session/get` фоновой части, а не из `sessionOn` вкладки; `tracking: "starting"` дольше 3 с — как `broken` (Turn on не предлагаем); «Turn off, если включён» в состоянии `broken` — если сеанс включён в любой вкладке; Go to Meet tab не ведёт в активную вкладку; ответ на Turn on / Show hint window не `ok` и не `tracking` (`sharing`, `off`, ошибка включения, нет ответа) — меню просто перечитывает состояние, отдельного текста нет; Reload Meet tab, Go to Meet tab, памятка, Settings закрывают меню; тестовые карточки при выключенном помощнике — кнопки неактивны (сеанс в любой вкладке). `BC.popup.refresh()` отдаёт имя состояния, оно же в `body[data-state]` (README плагина). Попутно: регулярка «страница звонка» перенесена из `controller.js` в `BC.config.MEETING_PATH` — общая для вкладки и меню (тест `config constants` дополнен). Нашлось: фоновая часть считала `session/stop` «из вкладки Meet» по наличию `sender.tab`, а меню, открытое страницей во вкладке (так в e2e), — тоже вкладка: Turn off из него не выключал помощника. Теперь «из вкладки Meet» — только отправитель с `https://meet.google.com` (`router.js`, unit-тест дописан). Тест task 10 «turn on fails after the tab noticed the call meanwhile» в `session-flow` стал падать в 2 из 3 прогонов: он держится на том, что Turn on уйдёт раньше, чем вкладка заметит звонок, а `b.turnOn` открывает `popup.html`, которая теперь грузит скрипт меню. Ожидания не менял: страница меню открывается до перезагрузки вкладки, команда уходит сразу после неё — 3 из 3. Проверено поломкой: тестовые карточки без тестового режима, Show hint window при открытом окне — роняют тест. Без автоматической проверки: что до отправки команды нет `await` (в headless окно открылось бы и через плашку — тест принимает оба пути и пишет путь в вывод); повтор `page/status` при `starting` (зависит от времени). 01.12.2026, по проверке кода Opus: одна ошибка, одна дыра в проверке. 1) Страница Meet, которая не звонок (стартовая), открытая до установки плагина, давала «Reload the Meet tab…» вместо «Open your Google Meet call…»: без ответа вкладки меню не смотрело на адрес. Теперь без ответа «звонок или нет» решает адрес (`BC.config.MEETING_PATH`). 2) Главное правило task — команда, которой нужен клик, уходит до любого `await` — не проверялось: в headless окно открывается и через плашку. Дописано: тест нажимает настоящие кнопки Turn on и Show hint window и проверяет, что `chrome.tabs.sendMessage` вызван внутри клика. Проверено поломкой: `await` перед отправкой Turn on и прежнее условие «не звонок» — каждое роняет тест. Тесты не подогнаны: ожидания `popup.test.mjs` — из «Меню значка» и «Тексты интерфейса»; правка `session-flow` сохранила проверку, что звонок замечен после Turn on; новый случай в `router.test.mjs` падает на старом коде. `session/stop` в `router.js` верен: «только свой сеанс» — для отправителя с `https://meet.google.com`, страница плагина во вкладке выключает всегда, как меню; контент-скрипты есть только на Meet, другие вкладки сообщений не шлют. `npm test`: 124 из 124, `npm run test:e2e`: 107 из 107, `session-flow` ещё 2 из 2 |
| 12 | Памятка, настройки, журнал | Sonnet 5.5 high | ☑ | 01.12.2026. Делал Sonnet 5.5: нужна проверка кода на Opus. `npm test`: 125 из 125, `npm run test:e2e`: 117 из 117 (вне песочницы). Решения по мелочам: настройки читают и пишут `chrome.storage.local` (`testMode`, `diagLog`) напрямую, без сообщений фоновой части: каталог PRD «Показ подсказки и скрытие при демонстрации экрана» не менялся; страница следит за хранилищем (`storage.onChanged`), журнал и счётчик обновляются без перезагрузки; Clear ставит `diagLog: []`, запись, которая ещё ждёт в фоновой части (до 250 мс), может лечь после очистки; Copy — `navigator.clipboard.writeText`, в headless его подменяет шпион; пока хранилище не прочитано, переключатель неактивен; если памятку не удалось открыть при установке, ошибка идёт в `console.error` фоновой части. Сверх списка файлов: `pages/welcome.css`, `pages/options.css`; в `pages.css` — класс `body.page`; юнит-тест в `router.test.mjs` (памятка только при `install`). Текст карточек в журнал не пишется: проверка в `pages.test.mjs` ищет в строках журнала поля `text`, `title`, `body`, `transcript` (их быть не должно). Проверено поломкой: памятка не открывается при установке, открывается при обновлении, журнал игнорирует `testMode` — каждая роняет тест |
| 13 | Инструкция для менеджеров и архив | Sonnet 5.5 high | ☑ | 01.12.2026. Делал Sonnet 5.5: нужна проверка кода на Opus. `npm test`: 129 из 129 (e2e не запускал: код плагина не менялся). Решения по мелочам: `pack()` собирает архив из временной копии `extension/` без `.DS_Store` (иначе `ditto` кладёт их в архив), ключи `ditto` `--norsrc --noextattr --noqtn` — без записей `__MACOSX`; `pack({out, src})` — `src` нужен только тесту `.DS_Store`; повторная сборка заменяет архив. В архиве 34 файла, `npm run pack` кладёт его в `dist/bc-assistant-0.1.0.zip` (в git не попадает). В `INSTALL.md` сверх описания — короткий раздел «Something wrong?» из трёх строк. Проверено поломкой: без фильтра `.DS_Store` тест падает. Архив в настоящем Chrome не ставили — это проверка 1 на звонке (время установки по `INSTALL.md`) 01.12.2026, по проверке кода Opus: в архив попадали служебные папки Claude Code `.claude/.cc-writes/` (git их игнорирует, а `extension/` — нет); тест проверял только файлы, не записи папок, и это пропускал. Теперь `pack` не берёт ничего с точкой в начале имени и `Icon\r`, тест проверяет все записи архива и точный список на подставной папке (`.DS_Store`, `._*`, `.swp`, `.claude/`). Папка плагина у менеджеров — домашняя, не Documents: Documents часто синхронизируется с iCloud (файлы могут выгрузиться) и закрыта запросом доступа macOS — плагин тихо перестанет грузиться. Запуск через путь с symlink молча ничего не делал (сравнение `argv[1]` без `realpath`) — исправлено; `--out` разбирает `util.parseArgs` (`--out=<папка>`, ошибка на неизвестный ключ); не на Mac `pack` падает с понятной ошибкой, тесты пропускаются. Тест «повторная сборка» сравнивал только два одинаковых списка — теперь пакует другую папку в тот же архив и проверяет, что старых файлов нет. Проверено поломкой: старый `pack.mjs` роняет 3 из 4 тестов. `npm test`: 130 из 130 |
| 14 | Проверка кода и подготовка к звонку | Opus 5.5 high | ☑ | 02.12.2026. `/code-review high` по `1b2d5a5..HEAD` и своё чтение `controller.js`, `hint-window.js`, `main-world.js`, `popup.js`, `session.js`, `router.js`, `test-menu.js` по списку task. Гейт и закрытие окна, правила ShareState, нет `await` перед открытием окна, нет `innerHTML` и `focus()`, засыпание фоновой части (сеанс в `chrome.storage.session`, подписки синхронно в `start()`, отложенная карточка 5 с короче простоя фоновой части), обновление плагина (вкладка закрывает окно сама, без фоновой части) — ошибок не нашлось. Нашлась одна ошибка: во вкладке звонка перешли на другой сайт — помощник оставался включён до перезапуска Chrome. Значок цветной; в новом звонке меню писало «включён в другой вкладке» без Turn on, а Go to Meet tab вело на тот сайт. Причина: сеанс выключали только `page/hello` новой страницы Meet и закрытие вкладки, а на чужом сайте контент-скрипта нет. Теперь фоновая часть слушает `chrome.tabs.onUpdated`: вкладка сеанса загружает не Meet → `call_ended` (`BC.session.onTabLeftMeet`). Адрес чужого сайта Chrome плагину не отдаёт: нет адреса — тоже «не Meet». Меню ведёт во вкладку сеанса, только если там звонок. Тесты: `router.test.mjs` и `session-flow` (настоящий Chrome, вкладка Meet уходит на демо-сайт) — оба падают на старом коде. Без теста: проверка адреса в меню, её случай исправление больше не допускает. Мелочь: в `README.md` убрана устаревшая фраза про заглушки. Два прогона подряд: `npm test` 131 из 131, `npm run test:e2e` 119 из 119; `npm run test:privacy` 19 из 19 (вне песочницы). `npm run pack` → `dist/bc-assistant-0.1.0.zip`, служебных файлов нет. Раздел «Как владелец проверяет на звонке» совпадает с `INSTALL.md`, настройками (Test mode, Copy) и меню (Test hints). Известное ограничение, не исправляли: при выходе из звонка Meet сам закрывает наше окно, и до выключения помощника (около 3 с) на плашке может мелькнуть The hint window was closed. Лид этого не видит. 02.12.2026, по проверке кода Opus: `7169fcc` (выключение, когда вкладка сеанса уходит с Meet) — ошибок не нашлось, код не менялся. Посреди звонка помощник сам не выключится: `tab.url` в `onUpdated` — последний открытый адрес, и права Chrome проверяет по нему же. Пока переход на другой сайт не завершился, там Meet; при отмене, скачивании или «Leave site?» он остаётся Meet. Смена #hash и пути, переход между комнатами — адрес Meet. Подфреймы Meet меняют только status, адрес остаётся Meet. Заморозка (`frozen`) и выгрузка (`discarded`, адрес сохраняется) звонок не трогают: Chrome не замораживает и не выгружает вкладку с WebRTC. Редирект на accounts.google.com и страница ошибки — это уже новый документ: звонок и так закончился. Гонок нет: `endInTab` идёт через `serial`; события вкладки приходят по порядку, раньше `page/hello` новой страницы, а `session/start` бывает только после клика. Подписка синхронна в `start()`, а `sw.js` вызывает его сразу после `importScripts`. Тесты не подогнаны, проверено поломками в копии кода. `router.test.mjs` ловит 6 из 6: нет проверки status/url, адрес только из `changeInfo`, «нет адреса = Meet», нет подписки, выключение без проверки вкладки, не та причина. `session-flow` в настоящем Chrome падает без подписки и при «нет адреса = Meet»: значит, Chrome действительно прячет адрес чужого сайта. Цена решения: фоновая часть просыпается при загрузке страницы в любой вкладке и читает сеанс из `chrome.storage.session`. Это дёшево; фильтра для `onUpdated` в Chrome нет. Адреса чужих сайтов плагин не видит и не пишет. `npm test` 131 из 131, `npm run test:e2e` 119 из 119, `npm run test:privacy` 19 из 19 (вне песочницы). Архив не пересобирали: код не менялся |
