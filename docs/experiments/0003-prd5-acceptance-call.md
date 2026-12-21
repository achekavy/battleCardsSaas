# 0003. Приёмка PRD «Режим показа» на звонке: Mac, Google Meet, «лид» в том же звонке

> **Статус:** в работе, 09.12.2026. Пройдены проверки 1, 2, 3, 5 и первая половина 7. Осталось: 4 голосом «лида», 6, вторая половина 7, 8. Проверки — [PRD «Режим показа»](../prd/chrome-extension/presentation-mode.md), раздел «Definition of Done»; порядок — [технический дизайн PRD «Режим показа»](../design/05-presentation-mode.md), «Как владелец проверяет на звонке».
>
> Звонок: менеджер — Mac, Chrome, плагин 0.4.0, тестовый режим; «лид» — в том же звонке.

## Главное: Meet не вытеснил окно подсказок

Вопрос 1 из «Ответов на вопросы PRD» дизайна. При показе всего экрана в режиме показа окно подсказок осталось на экране само, Show hints не понадобился: за весь показ в журнале нет `window/closed`. «Лид» видел окно и карточки у себя.

## Итоги по проверкам

| № | Результат | Где в журнале |
|---|---|---|
| 1 | ок по ответу владельца: в меню значка переключатель с пояснением, по умолчанию выключен | — |
| 2 | ок: режим дошёл до вкладки за 1 мс; красная полоса в окне — по ответу владельца | журнал 1, стр. 12–13 |
| 3 | ок: гейт ответил сразу (`presentation: true`, `waitedMs: 0`), окно за весь показ не закрывалось, «лид» видел окно | журнал 1, стр. 14–16 |
| 4 | частично: 10 карточек из тестового меню во время показа, «лид» их видел. На слова «лида» — не проверено: в журнале нет ни одной фразы | журнал 1, стр. 17–36 |
| 5 | ок: скрытого периода не было (нет `share/hidden`), поэтому нет и сообщения «скрыто подсказок» | журнал 1, стр. 37 |
| 6 | не проверено | — |
| 7 | первая половина ок: выход из звонка выключил помощника и режим. Новый звонок и показ без режима — не проверено | журнал 1, стр. 42–44 |
| 8 | не проверено | — |

**Окно закрылось при выходе из звонка** (`window/closed`, `byUs: false`, стр. 38): Meet сам закрывает наше окно при выходе, как в [приёмке PRD «Показ подсказки и скрытие при демонстрации экрана»](0002-prd1-acceptance-call.md), «Известное ограничение».

## Журнал 1: режим показа, показ всего экрана, карточки, выход

Строки из `chrome.storage.local.diagLog`, как их выгрузил Copy в Options.

```json
{"ctx":"page","data":{},"t":1796836992003,"type":"session/turn-on"}
{"ctx":"page","data":{"reason":"turn-on"},"t":1796836992003,"type":"window/open"}
{"ctx":"sw","data":{"callId":"cefb92c9-bf28-4274-b90f-8aea53dce8cd"},"t":1796836992016,"type":"session/on"}
{"ctx":"offscreen","data":{"callId":"cefb92c9-bf28-4274-b90f-8aea53dce8cd","lead":"tab"},"t":1796836992047,"type":"audio/start"}
{"ctx":"offscreen","data":{"since":1796836992047,"state":"connecting","track":"lead"},"t":1796836992047,"type":"track/state"}
{"ctx":"offscreen","data":{"found":true,"sending":true},"t":1796836992156,"type":"mic/sending"}
{"ctx":"offscreen","data":{"since":1796836992156,"state":"connecting","track":"rep"},"t":1796836992156,"type":"track/state"}
{"ctx":"offscreen","data":{"attempt":0,"track":"rep"},"t":1796836992473,"type":"track/open"}
{"ctx":"offscreen","data":{"attempt":0,"track":"lead"},"t":1796836992534,"type":"track/open"}
{"ctx":"offscreen","data":{"since":1796836993194,"state":"live","track":"rep"},"t":1796836993194,"type":"track/state"}
{"ctx":"offscreen","data":{"since":1796836993249,"state":"live","track":"lead"},"t":1796836993249,"type":"track/state"}
{"ctx":"sw","data":{"callId":"cefb92c9-bf28-4274-b90f-8aea53dce8cd","on":true},"t":1796836997637,"type":"session/presentation"}
{"ctx":"page","data":{"on":true},"t":1796836997638,"type":"presentation"}
{"ctx":"page","data":{"state":"choosing"},"t":1796837004622,"type":"share"}
{"ctx":"page","data":{"closedWindow":false,"id":"7dmrygm0-1","presentation":true,"surface":"monitor","waitedMs":0},"t":1796837009239,"type":"gate"}
{"ctx":"page","data":{"state":"screen"},"t":1796837009239,"type":"share"}
{"ctx":"page","data":{"cardId":"mindbox.feature","delayMs":1,"source":"test"},"t":1796837022252,"type":"card"}
{"ctx":"sw","data":{"cardId":"mindbox.feature","ok":true,"source":"test"},"t":1796837022253,"type":"ShowCard/sent"}
{"ctx":"page","data":{"cardId":"smartico.feature","delayMs":1,"source":"test"},"t":1796837024302,"type":"card"}
{"ctx":"sw","data":{"cardId":"smartico.feature","ok":true,"source":"test"},"t":1796837024303,"type":"ShowCard/sent"}
{"ctx":"page","data":{"cardId":"optimove.price","delayMs":1,"source":"test"},"t":1796837025363,"type":"card"}
{"ctx":"sw","data":{"cardId":"optimove.price","ok":true,"source":"test"},"t":1796837025363,"type":"ShowCard/sent"}
{"ctx":"page","data":{"cardId":"smartico.price","delayMs":1,"source":"test"},"t":1796837027712,"type":"card"}
{"ctx":"sw","data":{"cardId":"smartico.price","ok":true,"source":"test"},"t":1796837027713,"type":"ShowCard/sent"}
{"ctx":"page","data":{"cardId":"mindbox.feature","delayMs":0,"source":"test"},"t":1796837028566,"type":"card"}
{"ctx":"sw","data":{"cardId":"mindbox.feature","ok":true,"source":"test"},"t":1796837028567,"type":"ShowCard/sent"}
{"ctx":"page","data":{"cardId":"mindbox.price","delayMs":1,"source":"test"},"t":1796837029688,"type":"card"}
{"ctx":"sw","data":{"cardId":"mindbox.price","ok":true,"source":"test"},"t":1796837029689,"type":"ShowCard/sent"}
{"ctx":"page","data":{"cardId":"optimove.integrations","delayMs":0,"source":"test"},"t":1796837032700,"type":"card"}
{"ctx":"sw","data":{"cardId":"optimove.integrations","ok":true,"source":"test"},"t":1796837032701,"type":"ShowCard/sent"}
{"ctx":"page","data":{"cardId":"optimove.feature","delayMs":1,"source":"test"},"t":1796837037005,"type":"card"}
{"ctx":"sw","data":{"cardId":"optimove.feature","ok":true,"source":"test"},"t":1796837037005,"type":"ShowCard/sent"}
{"ctx":"page","data":{"cardId":"mindbox.feature","delayMs":0,"source":"test"},"t":1796837040499,"type":"card"}
{"ctx":"sw","data":{"cardId":"mindbox.feature","ok":true,"source":"test"},"t":1796837040500,"type":"ShowCard/sent"}
{"ctx":"page","data":{"cardId":"smartico.integrations","delayMs":0,"source":"test"},"t":1796837045764,"type":"card"}
{"ctx":"sw","data":{"cardId":"smartico.integrations","ok":true,"source":"test"},"t":1796837045765,"type":"ShowCard/sent"}
{"ctx":"page","data":{"state":"none"},"t":1796837054416,"type":"share"}
{"ctx":"page","data":{"byUs":false,"reason":null},"t":1796837058039,"type":"window/closed"}
{"ctx":"page","data":{"detail":{"mics":[{"enabled":false,"readyState":"ended"},{"enabled":false,"readyState":"ended"}],"senders":[]},"label":"","sending":false},"t":1796837058253,"type":"mic/state"}
{"ctx":"offscreen","data":{"sending":false},"t":1796837058255,"type":"mic/sending"}
{"ctx":"offscreen","data":{"since":1796837058727,"state":"stopped","track":"rep"},"t":1796837058727,"type":"track/state"}
{"ctx":"page","data":{},"t":1796837061253,"type":"call/left"}
{"ctx":"sw","data":{"callId":"cefb92c9-bf28-4274-b90f-8aea53dce8cd","reason":"call_ended"},"t":1796837061271,"type":"session/off"}
{"ctx":"page","data":{"on":false},"t":1796837061271,"type":"presentation"}
```
