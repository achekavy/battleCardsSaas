# База знаний об игроках рынка

Локальный пакет профиля одного продукта. Требуется Node.js 24 или новее.

```sh
cd apps/server
npm ci
npm test -- test/fixtures.test.mjs
npm test
```

Контрольные страницы синтетические. `test/fixtures/pages.json` хранит исходные тексты, `test/fixtures/expected.json` — ожидаемые результаты и ссылки на опоры. Тесты контрольных данных работают без ключей и внешних вызовов.

## PostgreSQL

Для тестов базы нужны PostgreSQL 17 и команды `initdb`, `pg_ctl` в `PATH`. Команды установки и проверки на macOS с Homebrew.

```sh
brew install postgresql@17
export PATH="$(brew --prefix postgresql@17)/bin:$PATH"
pg_ctl --version
npm test -- test/access.test.mjs
```

Тест поднимает отдельный кластер во временной папке с Unix-сокетом и завершает его после прогона. На macOS ограничения песочницы могут мешать PostgreSQL выделить разделяемую память. В таком случае запустите тест из терминала с доступом к локальным процессам и сокетам.

Для подготовки пустой базы оператора вызовите `migrate(pool)` из `src/db/migrate.mjs`. Передайте пул `createPool("migration", config)` с явным пользователем-владельцем базы и правом создавать роли. Приложение подключается отдельными пулами `kb_writer`, `ws_worker`, `impact_reader` и `ops_worker`. Настройки аутентификации и пароли ролей задаёт оператор вне git.

Ожидания записаны вручную по PRD, архитектуре и исходным выдержкам. В `sectionExamples` по одному контрольному вопросу на раздел. `source.fragment` проверяет происхождение ответа из раздела 7.

Счётчики шести чтений прайса в `delivery` относятся к цене US Starter при годовой оплате. Сценарий `dated` использует эти чтения и дальнейшие опоры из истории цен. Запоздалое чтение проверяется отдельно в `delivery.retries`.

Для проверок с базой нужен PostgreSQL 17. Добавьте каталог с `initdb` и `pg_ctl` в `PATH`. Тест `fixtures` проверяет файлы и работает без базы.

## Профиль продукта: команды оператора

Команды работают с базой через роли `kb_writer` и `ops_worker`. Подключение задают переменные `PGHOST`, `PGPORT`, `PGDATABASE` и пароли `PGPASSWORD_KB_WRITER`, `PGPASSWORD_OPS_WORKER`. Значения хранятся вне git.

```sh
npm run profile -- add https://example.com/product            # найти продукт или поставить задание
npm run profile -- research https://example.com/product --live
npm run profile -- show <productId> 2026-03-01                # профиль на дату
npm run profile -- research --product <productId> --sections 2,4 --live
npm run profile -- question <productId> <questionId> --live
npm run profile -- recheck <productId> <sourceId> --live
npm run profile -- history <productId>                         # решения реестра, изменения и расходы, без ключа API
npm run profile -- evidence <evidenceId>                       # откуда взята опора
npm run profile -- work --live                                 # обработать очередь
```

Платный вызов Claude бывает только с `--live`. Кроме того, нужны модель, лимит ответа и тариф:

- `ANTHROPIC_API_KEY`;
- `PROFILE_MODEL`, например `claude-opus-5-5`;
- `PROFILE_MAX_TOKENS`;
- `PROFILE_TARIFF_FILE` — JSON со ставками в USD и датой `effectiveOn` по [тарифам Claude](https://platform.claude.com/docs/en/about-claude/pricing).

Чего-то не хватает — задание остаётся в очереди, вызова нет.

Лимиты запуска задают флаги `--max-searches`, `--max-fetches` и `--minutes`. Если исходный адрес однозначно ведёт к новому продукту, после `identify` исследование получает только доказанный остаток лимитов и прежний срок. После сбоя `work` восстанавливает принятый результат из квитанции без повтора вызова. Неизвестный расход остаётся в журнале неполного запуска для сверки. Если расход записан, но квитанции нет, задание останавливается с `intake_unconfirmed`.

## Батлкарты из двух профилей

Команды запускаются из `apps/server` после миграций. Для `ws_worker` и `impact_reader` задаются свои пароли подключения, `PGPASSWORD_WS_WORKER` и `PGPASSWORD_IMPACT_READER`.

```sh
npm run pair -- create <sellerProductId>
npm run pair -- build <workspaceId> <competitorProductId>
npm run pair -- build <workspaceId> <competitorProductId> --context <localJson> --live
npm run pair -- work --live
npm run pair -- show <workspaceId>
npm run pair -- trace <workspaceId> <releaseN> <materialKey> <locator>
npm run pair -- export <workspaceId> <newDirectory>
npm run pair -- settle <workspaceId> <callId>                 # снять остановку после сверки расхода
```

Файл контекста лежит вне репозитория. Можно указать `leadTask`, `segment`, `market`, `plans` и `volume` (например, `1000 identified-company/month`). `--first-card-only` ограничивает выдачу одной карточкой. Выгрузка создаёт новый каталог вне репозитория.

Для платной сборки с `--live` нужны `ANTHROPIC_API_KEY`, `PAIR_MODEL`, `PAIR_MAX_TOKENS`, `PAIR_TIMEOUT_MS`, `PAIR_TARIFF_FILE` и `PAIR_BUDGET_USD`. `PAIR_EFFORT` задаёт глубину размышлений модели (`low`–`max`), без него действует настройка модели по умолчанию. `PAIR_QUESTION_MAX_FETCHES` и `PAIR_QUESTION_MAX_SEARCHES` задают лимиты публичных заданий по пробелам. Их выполняет отдельная очередь сборщика. Обычный `build` регистрирует пару и готовит запрос без вызовов модели.

Если вызов ушёл, а ответ не вернулся, платная работа этого пространства останавливается с `usage_unknown <callId>`, чтобы не заплатить дважды. Сверьте расход в кабинете Anthropic и выполните `settle`. Затем та же команда `build` продолжит с сохранённого места.

## Сервер пробы по домену

Из `apps/server` после установки зависимостей и миграций.

- `npm run preview -- serve --live` запускает HTTP на loopback. За прокси API отдаёт `POST /api/previews`, открытие `GET /api/previews/:previewId`, опрос `GET /api/previews/:previewId/status` и выбор `POST /api/previews/:previewId/choice`. Для личной ссылки передавай ключ в `Authorization: Bearer …`.
- `npm run preview -- work --live` непрерывно забирает работу из общей очереди. Остановка по SIGINT или SIGTERM прекращает новые захваты и даёт завершиться текущей работе.
- `npm run preview -- tick` проверяет задержки и очищает просроченный служебный учёт. Планировщик запускает команду каждую минуту и при перезапуске.
- `npm test -- --test-concurrency=1 test/preview-http.test.mjs` поднимает временную базу и использует локальные подставные ответы.

Настройки среды общие для трёх команд: `PGHOST`, `PGPORT`, `PGDATABASE`, `PREVIEW_POOL_SIZE`. Для TCP используется TLS с проверкой сертификата и пароль соответствующей роли в `PGPASSWORD_WS_WORKER`, `PGPASSWORD_OPS_WORKER`, `PGPASSWORD_KB_WRITER` или `PGPASSWORD_IMPACT_READER`. Для локальной базы можно указать каталог Unix-сокета в `PGHOST`.

- У HTTP есть `PREVIEW_PORT`, `PREVIEW_BIND` (по умолчанию `127.0.0.1`), точный `PREVIEW_ORIGIN`, `PREVIEW_ANTIBOT_SECRET`, `PREVIEW_ADDRESS_LIMIT` и `PREVIEW_ADDRESS_KEY` (от 32 байт в hex). При смене ключа предыдущий задаётся в `PREVIEW_PREVIOUS_ADDRESS_KEY` на время жизни старых записей. Для внешнего origin укажи `PREVIEW_TRUSTED_PROXIES` через запятую и `PREVIEW_ADDRESS_HEADER` в нижнем регистре. Прокси должен перезаписывать этот заголовок одним IP.
- У worker есть `PREVIEW_DAILY_CEILING`, `PREVIEW_WORK_LIMITS` (JSON формы из `test/fixtures/preview/limits.json`) и `PREVIEW_BUDGET_USD` на приватные модельные вызовы одной пробы. Для каждой группы `PREVIEW_PRIVATE` и `PREVIEW_COLLECTOR` обязательны суффиксы `_MODEL`, `_MAX_TOKENS` и `_TARIFF_FILE`. Для приватных вызовов также нужен `PREVIEW_PRIVATE_TIMEOUT_MS`. Ключ передаётся в `ANTHROPIC_API_KEY`.

`--live` открывает внешние транспорты. Для локального прогона используй тесты с подстановками. Значения стенда в тестовых fixtures предназначены для синтетических проверок.
