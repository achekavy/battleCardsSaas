# 0002. Приёмка PRD «Показ подсказки и скрытие при демонстрации экрана» на звонке: Mac, Google Meet, телефон «лид»

> **Статус:** пройдено, 02.12.2026. Результат — в [PRD «Показ подсказки и скрытие при демонстрации экрана»](../prd/chrome-extension/hint-display.md), раздел «Definition of Done».
>
> Звонок: менеджер — Mac, Chrome, плагин из `apps/chrome-extension/extension`; «лид» — телефон в том же звонке; вторая вкладка — демо.

## Итоги по шагам

| № | Результат | Где в журнале |
|---|---|---|
| 1 | ок, установка в срок | — |
| 2–4, 9–13, 15–17 | ок по ответу владельца | — |
| 5 | ок: карточка во время показа вкладки, окно не закрывалось | журнал 1, стр. 4–7 |
| 6 | ок после повтора (см. ниже): карточка во время показа окна скрыта, на телефоне ничего | журнал 2 |
| 7 | ок: окно закрыто до картинки экрана | журнал 1, стр. 24–33 |
| 8 | ок: карточка во время показа экрана скрыта, после показа — сообщение и возврат кнопкой | журнал 1, стр. 34–38 |
| 14 | ок: выход из звонка выключает помощника | журнал 1, стр. 66–67 |

**Шаг 6, первый прогон.** Журнал показал, что карточка во время показа окна не отправлялась, поэтому прогон был пустым. Повторили шаг 6 с карточкой во время показа окна (журнал 2): карточка отправлена, скрыта, на телефоне ничего не было.

**Перезагрузка вкладки Meet.** Во втором сеансе помощник выключился как `call_ended` без `call/left`: вкладку перезагружали или закрывали браузер. Поведение ожидаемое.

**Известное ограничение (записано в технический дизайн, task 14).** При выходе из звонка Meet сам закрывает наше окно. До выключения помощника (около 3 с) на плашке может мелькнуть «The hint window was closed». Лид этого не видит.

## Журнал 1: показ вкладки, окна, экрана, карточки, выход

Строки из `chrome.storage.local.diagLog`, как их выгрузил Copy в Options.

```json
{"ctx":"page","data":{"cardId":"mindbox.price","delayMs":1,"source":"test"},"t":1796211512677,"type":"card"}
{"ctx":"sw","data":{"cardId":"mindbox.price","ok":true,"source":"test"},"t":1796211512678,"type":"ShowCard/sent"}
{"ctx":"page","data":{"state":"choosing"},"t":1796211547459,"type":"share"}
{"ctx":"page","data":{"state":"tab"},"t":1796211554158,"type":"share"}
{"ctx":"page","data":{"hiddenCards":0,"ms":6699,"offer":false},"t":1796211554158,"type":"share/hidden"}
{"ctx":"page","data":{"cardId":"smartico.price","delayMs":1,"source":"test"},"t":1796211567411,"type":"card"}
{"ctx":"sw","data":{"cardId":"smartico.price","ok":true,"source":"test"},"t":1796211567413,"type":"ShowCard/sent"}
{"ctx":"page","data":{"state":"none"},"t":1796211639892,"type":"share"}
{"ctx":"page","data":{"state":"choosing"},"t":1796211643555,"type":"share"}
{"ctx":"page","data":{"state":"window"},"t":1796211653629,"type":"share"}
{"ctx":"page","data":{"byUs":true,"reason":"gate"},"t":1796211653690,"type":"window/closed"}
{"ctx":"page","data":{"closed":true,"closedWindow":true,"id":"1x3zqhe8-1","surface":"window","waitedMs":96},"t":1796211653691,"type":"gate"}
{"ctx":"page","data":{"state":"none"},"t":1796211684358,"type":"share"}
{"ctx":"page","data":{"hiddenCards":0,"ms":40804,"offer":true},"t":1796211684359,"type":"share/hidden"}
{"ctx":"page","data":{"reason":"offer"},"t":1796211692578,"type":"window/open"}
{"ctx":"page","data":{"state":"choosing"},"t":1796211698068,"type":"share"}
{"ctx":"page","data":{"state":"window"},"t":1796211703176,"type":"share"}
{"ctx":"page","data":{"byUs":true,"reason":"gate"},"t":1796211703209,"type":"window/closed"}
{"ctx":"page","data":{"closed":true,"closedWindow":true,"id":"1x3zqhe8-2","surface":"window","waitedMs":35},"t":1796211703209,"type":"gate"}
{"ctx":"page","data":{"state":"none"},"t":1796211764910,"type":"share"}
{"ctx":"page","data":{"hiddenCards":0,"ms":66842,"offer":true},"t":1796211764910,"type":"share/hidden"}
{"ctx":"page","data":{"reason":"offer"},"t":1796211770570,"type":"window/open"}
{"ctx":"page","data":{"state":"choosing"},"t":1796212520122,"type":"share"}
{"ctx":"page","data":{"state":"screen"},"t":1796212528942,"type":"share"}
{"ctx":"page","data":{"byUs":true,"reason":"gate"},"t":1796212529004,"type":"window/closed"}
{"ctx":"page","data":{"closed":true,"closedWindow":true,"id":"1x3zqhe8-3","surface":"monitor","waitedMs":69},"t":1796212529004,"type":"gate"}
{"ctx":"page","data":{"state":"none"},"t":1796212540389,"type":"share"}
{"ctx":"page","data":{"hiddenCards":0,"ms":20268,"offer":true},"t":1796212540390,"type":"share/hidden"}
{"ctx":"page","data":{"reason":"offer"},"t":1796212544673,"type":"window/open"}
{"ctx":"page","data":{"state":"choosing"},"t":1796212589158,"type":"share"}
{"ctx":"page","data":{"state":"screen"},"t":1796212594694,"type":"share"}
{"ctx":"page","data":{"byUs":true,"reason":"gate"},"t":1796212594773,"type":"window/closed"}
{"ctx":"page","data":{"closed":true,"closedWindow":true,"id":"1x3zqhe8-4","surface":"monitor","waitedMs":86},"t":1796212594773,"type":"gate"}
{"ctx":"page","data":{"cardId":"optimove.integrations","delayMs":0,"source":"test"},"t":1796212618788,"type":"card"}
{"ctx":"sw","data":{"cardId":"optimove.integrations","ok":true,"source":"test"},"t":1796212618789,"type":"ShowCard/sent"}
{"ctx":"page","data":{"state":"none"},"t":1796212627093,"type":"share"}
{"ctx":"page","data":{"hiddenCards":1,"ms":37935,"offer":true},"t":1796212627093,"type":"share/hidden"}
{"ctx":"page","data":{"reason":"offer"},"t":1796212703331,"type":"window/open"}
{"ctx":"page","data":{"cardId":"optimove.integrations"},"t":1796212733950,"type":"card/collapsed"}
{"ctx":"sw","data":{"action":"collapsed","at":1796212733949,"cardId":"optimove.integrations"},"t":1796212734043,"type":"CardUserEvent"}
{"ctx":"page","data":{"cardId":"optimove.integrations"},"t":1796212735216,"type":"card/expanded"}
{"ctx":"sw","data":{"action":"expanded","at":1796212735216,"cardId":"optimove.integrations"},"t":1796212735217,"type":"CardUserEvent"}
{"ctx":"page","data":{"cardId":"optimove.integrations","delayMs":1,"source":"test"},"t":1796212760068,"type":"card"}
{"ctx":"sw","data":{"cardId":"optimove.integrations","ok":true,"source":"test"},"t":1796212760069,"type":"ShowCard/sent"}
{"ctx":"page","data":{"cardId":"smartico.price","delayMs":0,"source":"test"},"t":1796212766199,"type":"card"}
{"ctx":"sw","data":{"cardId":"smartico.price","ok":true,"source":"test"},"t":1796212766200,"type":"ShowCard/sent"}
{"ctx":"page","data":{"cardId":"optimove.integrations","delayMs":0,"source":"test"},"t":1796212768382,"type":"card"}
{"ctx":"sw","data":{"cardId":"optimove.integrations","ok":true,"source":"test"},"t":1796212768383,"type":"ShowCard/sent"}
{"ctx":"page","data":{"cardId":"mindbox.feature","delayMs":0,"source":"test"},"t":1796212788815,"type":"card"}
{"ctx":"sw","data":{"cardId":"mindbox.feature","ok":true,"source":"test"},"t":1796212788816,"type":"ShowCard/sent"}
{"ctx":"page","data":{"cardId":"mindbox.integrations","delayMs":1,"source":"test"},"t":1796212795499,"type":"card"}
{"ctx":"sw","data":{"cardId":"mindbox.integrations","ok":true,"source":"test"},"t":1796212795499,"type":"ShowCard/sent"}
{"ctx":"page","data":{"cardId":"smartico.feature","delayMs":1,"source":"test"},"t":1796212800282,"type":"card"}
{"ctx":"sw","data":{"cardId":"smartico.feature","ok":true,"source":"test"},"t":1796212800282,"type":"ShowCard/sent"}
{"ctx":"page","data":{"cardId":"mindbox.feature","delayMs":0,"source":"test"},"t":1796212802981,"type":"card"}
{"ctx":"sw","data":{"cardId":"mindbox.feature","ok":true,"source":"test"},"t":1796212802982,"type":"ShowCard/sent"}
{"ctx":"page","data":{"cardId":"smartico.price","delayMs":0,"source":"test"},"t":1796212806048,"type":"card"}
{"ctx":"sw","data":{"cardId":"smartico.price","ok":true,"source":"test"},"t":1796212806048,"type":"ShowCard/sent"}
{"ctx":"page","data":{"cardId":"mindbox.feature","delayMs":1,"source":"test"},"t":1796212812665,"type":"card"}
{"ctx":"sw","data":{"cardId":"mindbox.feature","ok":true,"source":"test"},"t":1796212812665,"type":"ShowCard/sent"}
{"ctx":"page","data":{"cardId":"mindbox.integrations","delayMs":0,"source":"test"},"t":1796212814831,"type":"card"}
{"ctx":"sw","data":{"cardId":"mindbox.integrations","ok":true,"source":"test"},"t":1796212814831,"type":"ShowCard/sent"}
{"ctx":"page","data":{"cardId":"mindbox.price","delayMs":0,"source":"test"},"t":1796212816631,"type":"card"}
{"ctx":"sw","data":{"cardId":"mindbox.price","ok":true,"source":"test"},"t":1796212816631,"type":"ShowCard/sent"}
{"ctx":"page","data":{"byUs":false,"reason":null},"t":1796212828429,"type":"window/closed"}
{"ctx":"page","data":{},"t":1796212831835,"type":"call/left"}
{"ctx":"sw","data":{"callId":"45a909bf-b1c8-47e1-81d3-e80699f95e36","reason":"call_ended"},"t":1796212831859,"type":"session/off"}
{"ctx":"page","data":{"state":"none"},"t":1796212844309,"type":"share"}
{"ctx":"page","data":{"state":"none"},"t":1796212850082,"type":"share"}
{"ctx":"page","data":{},"t":1796212850809,"type":"call/joined"}
{"ctx":"page","data":{},"t":1796212870787,"type":"session/turn-on"}
{"ctx":"page","data":{"reason":"turn-on"},"t":1796212870788,"type":"window/open"}
{"ctx":"sw","data":{"callId":"a4232db5-9b88-4554-b015-e288e5de0777"},"t":1796212870839,"type":"session/on"}
{"ctx":"page","data":{"byUs":false,"reason":null},"t":1796212880914,"type":"window/closed"}
{"ctx":"page","data":{"state":"none"},"t":1796212883105,"type":"share"}
{"ctx":"sw","data":{"callId":"a4232db5-9b88-4554-b015-e288e5de0777","reason":"call_ended"},"t":1796212883141,"type":"session/off"}
{"ctx":"page","data":{},"t":1796212884246,"type":"call/joined"}
{"ctx":"page","data":{"state":"none"},"t":1796212889797,"type":"share"}
{"ctx":"page","data":{},"t":1796212890667,"type":"session/turn-on"}
{"ctx":"page","data":{"reason":"turn-on"},"t":1796212890669,"type":"window/open"}
{"ctx":"sw","data":{"callId":"6ad6701b-11e7-44a6-b89a-354e77905a21"},"t":1796212890724,"type":"session/on"}
{"ctx":"page","data":{"byUs":false,"reason":null},"t":1796212912511,"type":"window/closed"}
{"ctx":"page","data":{},"t":1796212918096,"type":"call/left"}
{"ctx":"sw","data":{"callId":"6ad6701b-11e7-44a6-b89a-354e77905a21","reason":"call_ended"},"t":1796212918120,"type":"session/off"}```

## Журнал 2: повтор шага 6 (показ окна, карточка во время показа)

```json
{"ctx":"page","data":{"state":"none"},"t":1796214197823,"type":"share"}
{"ctx":"page","data":{},"t":1796214198658,"type":"call/joined"}
{"ctx":"page","data":{},"t":1796214315507,"type":"session/turn-on"}
{"ctx":"page","data":{"reason":"turn-on"},"t":1796214315508,"type":"window/open"}
{"ctx":"sw","data":{"callId":"9965bfe2-6965-4769-a5da-ac4de4a47b20"},"t":1796214315555,"type":"session/on"}
{"ctx":"page","data":{"state":"choosing"},"t":1796214352982,"type":"share"}
{"ctx":"page","data":{"state":"window"},"t":1796214364365,"type":"share"}
{"ctx":"page","data":{"byUs":true,"reason":"gate"},"t":1796214364461,"type":"window/closed"}
{"ctx":"page","data":{"closed":true,"closedWindow":true,"id":"p669fetu-1","surface":"window","waitedMs":101},"t":1796214364462,"type":"gate"}
{"ctx":"page","data":{"cardId":"mindbox.price","delayMs":2,"source":"test"},"t":1796214387245,"type":"card"}
{"ctx":"sw","data":{"cardId":"mindbox.price","ok":true,"source":"test"},"t":1796214387246,"type":"ShowCard/sent"}
{"ctx":"page","data":{"state":"none"},"t":1796214401791,"type":"share"}
{"ctx":"page","data":{"hiddenCards":1,"ms":48809,"offer":true},"t":1796214401791,"type":"share/hidden"}
{"ctx":"page","data":{"reason":"offer"},"t":1796214412389,"type":"window/open"}
```
