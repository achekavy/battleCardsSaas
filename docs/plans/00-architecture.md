# Архитектура плагина и договорённости между частями

> **Статус:** действует, 29.11.2026. Где физически живёт каждая часть внутри плагина Chrome, решает техплан PRD 1 по итогам эксперимента 0001. Сами договорённости от этого не зависят.
>
> Эпик — [«Подсказки на звонках в Google Meet»](../prd/chrome-extension/00-overview.md).

## Зачем

Плагин собирается из частей, которые делаются в разных PRD и, возможно, в разных тредах и разными моделями. Этот документ фиксирует, какие есть части и в каком виде они передают друг другу данные. Каждый техплан эпика соблюдает эти договорённости.

Правила:

1. Части обмениваются данными только в виде, описанном здесь. Одна часть не лезет во внутренности другой.
2. Каждую часть можно проверить отдельно, подав ей на вход данные в этом формате: распознаванию — текст, окну — карточки.
3. Нужно поменять договорённость — сначала правим этот документ, потом код. Если это меняет поведение продукта, сначала согласуем с владельцем и правим PRD.

## Части

| Часть | PRD | Получает | Отдаёт |
|---|---|---|---|
| Сеанс помощника | 1 | Действие менеджера «включить» или «выключить», конец звонка, лимит 2 часа | `SessionState` |
| Слежение за демонстрацией | 1 | Начало и конец демонстрации в Meet | `ShareState` |
| Окно подсказок | 1 | `ShowCard`, `ShareState`, `SessionState`, `TranscriberStatus` | `CardUserEvent` |
| Тестовое меню | 1 | Клик по карточке в меню | `ShowCard` с `source: "test"` |
| Набор карточек | 1, 3 | — (лежит в плагине; в SaaS придёт с сервера) | `CardSet` |
| Звук | 2 | `SessionState`, выключение микрофона в Meet | Две дорожки звука: `lead` и `rep` |
| Расшифровка | 2, 4 | Звук, названия конкурентов из `CardSet` | `TranscriptSegment`, `UtteranceEnd`, `TranscriberStatus`, `UsageRecord` |
| Распознавание момента | 3 | `TranscriptSegment`, `UtteranceEnd`, `CardUserEvent`, `CardSet` | `ShowCard`, записи журнала |
| Журнал и счётчик минут | 2, 3 | `TranscriptSegment`, `UsageRecord`, решения распознавания | Файл журнала, цифры в настройках |

Цепочка на звонке: звук → расшифровка → распознавание → окно подсказок. Окно отвечает распознаванию событиями «менеджер свернул карточку».

## Договорённости

Имена полей — на английском, как будут в коде. Время — в миллисекундах с начала эпохи Unix (`Date.now()`).

### CardSet — набор карточек одной компании

```
CardSet {
  companyId: string                 // "own" в пилоте
  competitors: [{
    id: string                      // "optimove"
    name: string                    // "Optimove"
    aliases: string[]               // как может написать движок: "opti move", "optimo"
    blocked: string[]               // обычные слова, которые не ловим: "optimal"
    featureKeywords: string[]       // слова фичи этого конкурента: "AI", "predictive"
  }]
  topicKeywords: {
    price: string[]
    integrations: string[]
  }
  cards: [{
    id: string                      // "<competitorId>.<topic>", например "optimove.price"
    competitorId: string
    topic: "summary" | "price" | "integrations" | "feature"
    title: string
    body: string                    // до 5 строк
  }]
}
```

`summary` — карточка «Кратко». Набор хранится отдельным файлом данных, а не в коде (обзор эпика, «Задел на SaaS»).

### TranscriptSegment — кусок расшифровки

```
TranscriptSegment {
  track: "lead" | "rep"
  text: string
  isFinal: boolean                  // false — текст ещё может измениться, true — больше не изменится
  startMs: number                   // когда начали говорить этот кусок
  endMs: number
  receivedAt: number                // когда текст пришёл от движка
  engine: "soniox" | "deepgram" | "assemblyai" | "meet-captions"
}
```

### UtteranceEnd — говорящий договорил фразу

```
UtteranceEnd {
  track: "lead" | "rep"
  at: number
}
```

По нему PRD 3 понимает, что можно решать. Если движок сам не сообщает конец фразы, расшифровка вычисляет его по паузе. Как именно — решает техплан PRD 2.

### TranscriberStatus — работает ли расшифровка

```
TranscriberStatus {
  state: "connecting" | "live" | "reconnecting" | "error" | "stopped"
  error?: "bad_key" | "no_funds" | "network" | "other"
  engine: string
  since: number
}
```

### UsageRecord — сколько звука ушло в движок

```
UsageRecord {
  callId: string
  engine: string
  track: "lead" | "rep"
  audioSeconds: number
}
```

### ShowCard — показать карточку

```
ShowCard {
  cardId: string
  source: "trigger" | "test"
  reason?: {                        // для журнала; у тестового меню может не быть
    phrase: string
    competitorId: string
    topic: "summary" | "price" | "integrations" | "feature"
  }
  at: number
}
```

Распознавание и тестовое меню отдают одну и ту же команду. Окно не знает и не должно знать, кто её прислал.

### CardUserEvent — что менеджер сделал с карточкой

```
CardUserEvent {
  cardId: string
  action: "collapsed" | "expanded"
  at: number
}
```

Нужно распознаванию для правила PRD 3: свёрнутая карточка 2 минуты не разворачивается снова.

### ShareState — что сейчас показывает менеджер

```
ShareState {
  state: "none" | "choosing" | "tab" | "window" | "screen" | "unknown"
  at: number
}
```

- `choosing` — менеджер начал демонстрацию, но ещё не выбрал, что показывать.
- `unknown` — плагин не может надёжно следить за демонстрацией.
- Окно показывает подсказки только при `none` и `tab`. При любом другом состоянии подсказки скрыты (обзор эпика, «Приватность»).

### SessionState — включён ли помощник

```
SessionState {
  state: "off" | "on"
  callId?: string                   // новый на каждое включение
  startedAt?: number
  stopReason?: "user" | "call_ended" | "time_limit" | "error"
}
```

## Что не закреплено здесь

- Где физически живёт каждая часть: на странице Meet, в фоновой части плагина или в окне подсказок. Это техплан PRD 1 по итогам эксперимента 0001.
- Как именно части передают сообщения внутри Chrome — тоже техплан PRD 1.
- Подробности работы с Soniox — техплан PRD 2.
