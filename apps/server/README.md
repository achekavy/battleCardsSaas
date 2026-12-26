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
npm run profile -- add https://example.com/product --live     # исследовать сейчас (платно)
npm run profile -- show <productId> --as-of 2026-03-01        # профиль на дату
npm run profile -- research <productId> --sections 2,4 --live # узкое исследование
npm run profile -- question <productId> <questionId> --live
npm run profile -- recheck <productId> <sourceId> --live
npm run profile -- history <productId>                         # решения реестра, изменения и расходы, без ключа API
npm run profile -- trace <evidenceId>                          # откуда взята опора
npm run profile -- work --live                                 # обработать очередь
```

Платный вызов Claude бывает только с `--live`. Кроме того, нужны модель, лимит ответа и тариф:

- `ANTHROPIC_API_KEY`;
- `PROFILE_MODEL`, например `claude-opus-5-5`;
- `PROFILE_MAX_TOKENS`;
- `PROFILE_TARIFF_FILE` — JSON со ставками в USD и датой `effectiveOn` по [тарифам Claude](https://platform.claude.com/docs/en/about-claude/pricing).

Чего-то не хватает — задание остаётся в очереди, вызова нет.

Лимиты запуска задают флаги `--max-searches`, `--max-fetches` и `--minutes`. После `identify` исследование нового продукта получает только доказанный остаток лимитов. Если исполнитель упал после записи приёма, повторный `work` берёт результат из квитанции и API не вызывает. Если расход вызова неизвестен (обрыв связи), запуск остаётся неполным и вслепую не повторяется.
