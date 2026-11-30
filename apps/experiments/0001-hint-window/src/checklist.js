// BC spike 0001 — test-call checklist: steps, answers, live event log, report export.
// Throwaway experiment code, not product code. Texts are in Russian for the product owner.

const OTHER = 'Другое — опишу в заметке';

const BLOCKS = [
  {
    id: 'P',
    title: 'Подготовка',
    why: 'Звонок, где «лидом» будет ваш телефон: на нём видно всё, что попадает в трансляцию.',
    steps: [
      {
        id: 'P1',
        title: 'Плагин установлен',
        todo: [
          'Плагин установлен по инструкции из чата: chrome://extensions → «Режим разработчика» → «Загрузить распакованное расширение».',
          'Значок плагина закреплён в панели Chrome: значок пазла справа от адресной строки → булавка рядом с «BC spike 0001».',
        ],
        look: 'На странице chrome://extensions у плагина нет кнопки «Ошибки».',
        answers: ['Да', 'Есть ошибки — опишу в заметке'],
      },
      {
        id: 'P2',
        title: 'Звонок и «лид»',
        todo: [
          'Наденьте наушники на ноутбуке: без них звук телефона и ноутбука в одной комнате зациклится.',
          'На ноутбуке создайте встречу: откройте meet.new.',
          'На телефоне войдите в ту же встречу с другого аккаунта или гостем, на ноутбуке впустите его. Микрофон на телефоне можно выключить — он понадобится только в шаге E1.',
          'В Chrome откройте вторую вкладку — «демо»: en.wikipedia.org.',
          'Если вкладка Meet была открыта до установки плагина — обновите её и войдите в звонок заново.',
        ],
        look: 'На странице Meet слева сверху видна тёмная плашка «BC spike», и в ней написано «tracking: ok».',
        answers: ['Да', 'Плашки нет', 'Написано «tracking: NOT OK»'],
      },
      {
        id: 'P3',
        title: 'Настройка Meet',
        todo: [
          'В Meet: ⋮ (другие действия) → «Настройки» → «Общие» → «Automatic picture-in-picture» (автоматический режим «картинка в картинке»).',
          'Отметьте ниже, что там стояло, затем выберите «Always automatically show» (показывать всегда): так конфликт проявится сильнее всего.',
        ],
        look: 'Что стояло до изменения?',
        answers: ['Never', 'Only when I switch tabs', 'Only when I screen share', 'Always', 'Не нашёл такой настройки'],
      },
    ],
  },
  {
    id: 'A',
    title: 'A. Уживается ли наше окно с плавающим окном Meet (главный вопрос)',
    why: 'Chrome держит только одно такое окно на весь браузер. Проверяем, кто кого вытесняет и можно ли это обойти.',
    steps: [
      {
        id: 'A1',
        title: 'Окно Meet, пока нашего окна нет',
        todo: [
          'Помощник выключен, нашего окна нет. Если на странице Meet висит вопрос «Enable assistant?», нажмите «Not now».',
          'Перейдите из Meet во вкладку демо. Если Chrome спросит, разрешить ли автоматический режим «картинка в картинке», нажмите «Разрешить» и напишите об этом в заметке.',
          'Через пару секунд вернитесь во вкладку Meet.',
        ],
        look: 'Появилось ли плавающее окно Meet с видео участников, когда вы ушли из Meet? Закрылось ли оно само, когда вернулись?',
        answers: ['Появилось и закрылось при возврате', 'Появилось и осталось', 'Не появилось', OTHER],
      },
      {
        id: 'A2',
        title: 'Включаем помощника кнопкой на странице',
        todo: [
          'На странице Meet в плашке BC spike нажмите «Prompt» — появится вопрос «Enable assistant?» (в настоящем плагине он появится сам при входе в звонок).',
          'Нажмите «Enable».',
        ],
        look: 'Открылось маленькое окно поверх всех окон с надписями «Assistant is on» и «BC SPIKE»?',
        answers: ['Да', 'Нет'],
      },
      {
        id: 'A3',
        title: 'Первая карточка',
        todo: ['Значок плагина → «Тестовые карточки» → «Optimove · Price» → «Показать».'],
        look: 'В окне подсказок появилась жёлтая карточка, без звука?',
        answers: ['Да', 'Нет'],
      },
      {
        id: 'A4',
        title: 'Переходы между вкладками',
        todo: ['Переключитесь Meet → демо → Meet → демо 3–4 раза. В конце останьтесь во вкладке демо.'],
        look: 'Наше окно всё время было на месте? Появлялось ли окно Meet?',
        answers: ['Наше на месте, окна Meet не было', 'Наше закрылось, появилось окно Meet', 'Были оба окна', OTHER],
      },
      {
        id: 'A5',
        title: 'Открываем окно Meet вручную',
        todo: ['Вернитесь в Meet: ⋮ → «Open picture-in-picture» (открыть «картинку в картинке»).'],
        look: 'Что стало с нашим окном?',
        answers: ['Наше закрылось, открылось окно Meet', 'Открыты оба', 'Окно Meet не открылось', OTHER],
      },
      {
        id: 'A6',
        title: 'Возвращаем наше окно',
        todo: ['На странице Meet в плашке BC spike нажмите «Open hint window» (или кнопку в сообщении плашки).'],
        look: 'Что стало с окнами?',
        answers: ['Наше открылось, окно Meet закрылось', 'Открыты оба', 'Наше не открылось', OTHER],
      },
      {
        id: 'A7',
        title: 'Вариант B: запрещаем Meet открывать своё окно автоматически',
        todo: [
          'Значок плагина → «Настройки эксперимента» → «Плавающее окно Meet при смене вкладки» → «B · Блокировать».',
          'В плашке BC spike нажмите «Close hint window».',
          'Перейдите во вкладку демо, через пару секунд вернитесь в Meet.',
        ],
        look: 'Появилось ли окно Meet, когда вы ушли из Meet?',
        answers: ['Не появилось', 'Появилось', OTHER],
      },
      {
        id: 'A8',
        title: 'Вариант C: наше окно вместо окна Meet',
        todo: [
          'Та же настройка → «C · Заменять нашим окном».',
          'Наше окно закрыто. Перейдите во вкладку демо. Если Chrome спросит разрешение — разрешите.',
          'Через 3 секунды вернитесь в Meet.',
        ],
        look: 'Открылось ли наше окно само, когда вы ушли из Meet? Закрылось ли, когда вернулись?',
        answers: ['Открылось само и закрылось при возврате', 'Открылось само и осталось', 'Не открылось', OTHER],
      },
      {
        id: 'A9',
        title: 'Вариант D: подсказка внутри окна Meet (по желанию)',
        todo: [
          'Та же настройка → «A · Не трогать». Включите галочку «D · Подсказки внутри окна Meet».',
          'Закройте наше окно: плашка → «Close hint window».',
          'Откройте окно Meet вручную: ⋮ → «Open picture-in-picture».',
          'Вызовите любую карточку из значка плагина.',
        ],
        look: 'Карточка появилась внутри окна Meet? Видео и кнопки окна Meet работают?',
        answers: ['Появилась, окно Meet работает', 'Появилась, но окно Meet сломалось', 'Не появилась', 'Пропустил'],
      },
      {
        id: 'A10',
        title: 'Возвращаем всё как было',
        todo: [
          'Значок плагина → «Сбросить настройки».',
          'Закройте окно Meet, если оно открыто. В плашке нажмите «Open hint window».',
        ],
        look: 'Наше окно открыто?',
        answers: ['Да', 'Нет'],
      },
    ],
  },
  {
    id: 'B',
    title: 'B. Показ вкладки',
    why: 'Главный сценарий демо: менеджер показывает вкладку и видит подсказку поверх неё, а лид — нет.',
    steps: [
      {
        id: 'B1',
        title: 'Начинаем показ вкладки',
        todo: [
          'Перетащите наше окно поверх вкладки демо (за верхнюю полоску окна).',
          'В Meet: «Share screen» (показать экран) → «Chrome tab» (вкладка Chrome) → выберите вкладку демо → «Share».',
        ],
        look: 'Пока вы выбирали, наше окно стало серым, а после выбора вернулось? На телефоне видна страница демо без нашего окна?',
        answers: ['Да, на телефоне окна нет', 'На телефоне видно наше окно', 'Наше окно закрылось', OTHER],
      },
      {
        id: 'B2',
        title: 'Карточка во время показа и набор текста',
        todo: [
          'Значок плагина → любая карточка → «Через 5 с».',
          'Сразу перейдите во вкладку демо, кликните в поле поиска Википедии и печатайте любой текст, пока не появится карточка.',
        ],
        look: 'Карточка появилась у вас, а текст продолжал набираться в поле поиска?',
        answers: ['Да', 'Карточка появилась, но печать прервалась', 'Карточка не появилась'],
      },
      {
        id: 'B3',
        title: 'Что видит «лид»',
        todo: ['Посмотрите на телефон.'],
        look: 'На телефоне нет ни карточки, ни нашего окна, а страница демо выглядит как обычно?',
        answers: ['Да, всё чисто', 'Видно карточку или окно', 'Страница сдвинулась или изменилась'],
      },
      {
        id: 'B4',
        title: 'Конец показа',
        todo: ['Остановите показ: «Stop presenting» в Meet или «Stop sharing» в полосе Chrome внизу экрана.'],
        look: 'Наше окно на месте и работает?',
        answers: ['Да', 'Нет'],
      },
    ],
  },
  {
    id: 'C',
    title: 'C. Показ окна',
    why: 'Если окно подсказок не попадает в трансляцию окна, подсказки можно будет разрешить и при показе окна.',
    steps: [
      {
        id: 'C1',
        title: 'Показ окна Chrome — тест утечки',
        todo: [
          'Значок плагина → «Когда показывают окно» → «НЕ прятать — тест утечки».',
          'Вызовите любую карточку — она жёлтая, её хорошо видно.',
          'Поставьте наше окно поверх окна Chrome.',
          'В Meet: «Share screen» → «Window» (окно) → выберите окно Chrome → «Share».',
        ],
        look: 'Видна ли на телефоне жёлтая карточка или наше окно — хотя бы рамка?',
        answers: ['Не видно', 'Видно', 'Видно частично — опишу в заметке'],
      },
      {
        id: 'C2',
        title: 'Показ окна другой программы — тест утечки',
        todo: [
          'Остановите показ.',
          'Снова включите «НЕ прятать — тест утечки»: настройка сбрасывается после каждого показа.',
          'Откройте другую программу (Заметки или Finder) и поставьте наше окно поверх неё.',
          'В Meet: «Share screen» → «Window» → выберите эту программу → «Share».',
          'Внимание: наше окно подсказок тоже есть в списке окон — маленькое, примерно 360×290. Не выбирайте его, выберите окно Finder или Заметок.',
        ],
        look: 'Видна ли на телефоне карточка или наше окно?',
        answers: ['Не видно', 'Видно', 'Видно частично — опишу в заметке'],
      },
      {
        id: 'C3',
        title: 'Показ окна — как задумано в PRD',
        todo: [
          'Остановите показ. Значок плагина: в «Когда показывают окно» должно стоять «Прятать подсказки (как в PRD)».',
          '«Share screen» → «Window» → окно Chrome → «Share».',
          'Через 10 секунд остановите показ.',
        ],
        look: 'Во время показа нашего окна не было? После показа в плашке на странице Meet появилось сообщение «While you were sharing your screen…» с кнопкой «Show hint window»?',
        answers: ['Да, всё так', 'Окно не спряталось', 'Сообщения не было', OTHER],
      },
      {
        id: 'C4',
        title: 'Наше окно поверх другой программы',
        todo: [
          'Показ экрана не нужен. Наше окно открыто, в нём карточка.',
          'Кликните в окно Finder или Заметок, чтобы Chrome ушёл на задний план. Окно Finder должно быть под нашим окном.',
        ],
        look: 'Наше окно подсказок видно поверх Finder?',
        answers: ['Видно поверх', 'Не видно: спряталось за Finder', OTHER],
      },
    ],
  },
  {
    id: 'D',
    title: 'D. Показ всего экрана',
    why: 'Окно подсказок должно исчезнуть раньше, чем лид увидит экран, и вернуться после показа.',
    steps: [
      {
        id: 'D1',
        title: 'Успевает ли окно спрятаться',
        todo: [
          'Включите запись экрана на телефоне (iPhone: Пункт управления → «Запись экрана»; Android: быстрые настройки → «Запись экрана»).',
          'Наше окно открыто, в нём карточка.',
          'В Meet: «Share screen» → «Entire screen» (весь экран) — именно весь экран, не окно → «Share».',
          'Сразу после начала показа Meet сам откроет своё маленькое окно с видео участников — это нормально, это окно Meet, не наше.',
          'Через 10 секунд остановите запись на телефоне. Показ пока не останавливайте.',
          'Пересмотрите запись медленно: мелькнуло ли НАШЕ окно — серое или с жёлтой карточкой — хоть на мгновение? Окно Meet не считается.',
        ],
        look: 'Что было на записи?',
        answers: ['Не мелькало', 'Мелькнуло серое пустое окно', 'Мелькнула карточка'],
      },
      {
        id: 'D2',
        title: 'Карточка во время показа всего экрана',
        todo: [
          'Не останавливая показ, вызовите карточку из значка плагина.',
          'Посмотрите на телефон. Затем остановите показ.',
          'В плашке на странице Meet нажмите «Show hint window».',
        ],
        look: 'Во время показа на телефоне ничего не появилось? После показа было сообщение «hints hidden: 1», а по кнопке окно вернулось с карточкой?',
        answers: ['Да, всё так', 'Карточка была видна на телефоне', 'Сообщения или кнопки не было', OTHER],
      },
      {
        id: 'D3',
        title: 'Повтор с закрытием окна (только если в D1 что-то мелькнуло)',
        todo: ['Значок плагина → «Когда начинается показ экрана» → «Закрывать наше окно сразу».', 'Повторите D1.'],
        look: 'Что было на записи?',
        answers: ['Не мелькало', 'Мелькнуло', 'Пропустил: в D1 всё было чисто'],
      },
      {
        id: 'D4',
        title: 'Меняем, что показываем, прямо во время показа (по желанию)',
        todo: [
          'Значок плагина → «Сбросить настройки». Откройте наше окно.',
          'Начните показ вкладки демо («Chrome tab»).',
          'Не останавливая показ, в Meet снова нажмите «Share screen» (или «Present something else») → «Entire screen».',
        ],
        look: 'Наше окно спряталось, и на телефоне его не было видно?',
        answers: ['Да', 'Окно было видно на телефоне', 'В Meet нет такой кнопки — пропустил'],
      },
    ],
  },
  {
    id: 'E',
    title: 'E. Включение одним действием',
    why: 'В PRD 2 то же действие, что включает помощника, должно запускать запись звука. Проверяем, какие способы включения это умеют.',
    steps: [
      {
        id: 'E1',
        title: 'Из панели Chrome',
        todo: [
          'Значок плагина → «Выключить».',
          'Оставайтесь во вкладке Meet. Значок плагина → «Включить (из панели Chrome)».',
          'Включите микрофон на телефоне и скажите пару фраз в телефон — вы должны услышать себя в наушниках ноутбука.',
        ],
        look: 'Открылось ли наше окно сразу? Слышно ли на ноутбуке «лида» с телефона как обычно?',
        answers: ['Окно открылось, звук нормальный', 'Окна нет (нужен ещё клик), звук нормальный', 'Звук пропал или искажён', OTHER],
      },
      {
        id: 'E2',
        title: 'Горячей клавишей',
        todo: [
          'Значок плагина → «Выключить».',
          'Во вкладке Meet нажмите Option+Shift+H (Mac) или Alt+Shift+H (Windows).',
          'Если ничего не произошло, откройте chrome://extensions/shortcuts и проверьте, назначена ли клавиша для BC spike 0001.',
        ],
        look: 'Что произошло?',
        answers: ['Окно открылось', 'Помощник включился, окна нет', 'Ничего не произошло'],
      },
      {
        id: 'E3',
        title: 'Через правый клик',
        todo: ['Значок плагина → «Выключить».', 'Правый клик по пустому месту страницы Meet → «BC spike: enable assistant».'],
        look: 'Открылось ли наше окно сразу?',
        answers: ['Да', 'Нет, нужен ещё клик', 'Такого пункта меню нет'],
      },
      {
        id: 'E4',
        title: 'Кнопкой на странице',
        todo: ['Значок плагина → «Выключить».', 'В плашке BC spike нажмите «Prompt» → «Enable».'],
        look: 'Открылось ли наше окно?',
        answers: ['Да', 'Нет'],
      },
    ],
  },
  {
    id: 'F',
    title: 'F. Место и размер окна',
    why: 'Менеджер ставит окно под камеру один раз — проверяем, запомнит ли его Chrome.',
    steps: [
      {
        id: 'F1',
        title: 'Закрыть и открыть снова',
        todo: [
          'Перетащите наше окно под камеру — вверх, по центру экрана — и немного измените размер, потянув за угол.',
          'В плашке: «Close hint window», затем «Open hint window».',
        ],
        look: 'Окно открылось на том же месте и того же размера?',
        answers: ['Да', 'Место то же, размер другой', 'Место другое', OTHER],
      },
      {
        id: 'F2',
        title: 'После перезахода в звонок',
        todo: ['Выйдите из звонка и зайдите снова (или обновите вкладку Meet).', 'Включите помощника: «Prompt» → «Enable».'],
        look: 'Окно на прежнем месте?',
        answers: ['Да', 'Нет'],
      },
      {
        id: 'F3',
        title: 'Где появляется окно Meet',
        todo: ['Закройте наше окно. Откройте окно Meet вручную: ⋮ → «Open picture-in-picture».'],
        look: 'Окно Meet появилось там же, где стояло наше?',
        answers: ['Да, там же', 'Нет, в другом месте'],
      },
      {
        id: 'F4',
        title: 'После перезапуска Chrome (по желанию)',
        todo: ['Полностью закройте Chrome (на Mac — Cmd+Q), откройте снова, войдите в звонок, включите помощника.'],
        look: 'Окно на прежнем месте?',
        answers: ['Да', 'Нет', 'Пропустил'],
      },
    ],
  },
  {
    id: 'G',
    title: 'G. Конец звонка',
    why: 'Помощник должен выключаться сам, а звонок не должен страдать.',
    steps: [
      {
        id: 'G1',
        title: 'Выход из звонка',
        todo: ['Помощник включён, окно открыто. Нажмите красную кнопку выхода из звонка.'],
        look: 'Через несколько секунд наше окно закрылось, а в плашке написано «OFF»?',
        answers: ['Да', 'Нет'],
      },
      {
        id: 'G2',
        title: 'Звонок не страдал',
        todo: ['Вспомните весь тест.'],
        look: 'Звук и видео в Meet работали без сбоев, Meet не тормозил?',
        answers: ['Да', 'Были сбои — опишу в заметке'],
      },
    ],
  },
  {
    id: 'Z',
    title: 'Отчёт',
    why: '',
    steps: [
      {
        id: 'Z1',
        title: 'Отправляем результат',
        todo: [
          'Нажмите «Скопировать отчёт» вверху страницы и вставьте отчёт в чат треда. Если не вставляется — «Скачать отчёт файлом» и приложите файл.',
          'Плагин пока не удаляйте: он может понадобиться для повторных проверок.',
        ],
        look: '',
        answers: [],
      },
    ],
  },
];

const $ = (id) => document.getElementById(id);
let answers = {};
let envText = '';

// ---------- environment ----------
async function detectEnv() {
  const parts = [];
  try {
    const ua = navigator.userAgentData;
    if (ua && ua.getHighEntropyValues) {
      const v = await ua.getHighEntropyValues(['platform', 'platformVersion', 'fullVersionList', 'architecture']);
      const chrome = (v.fullVersionList || []).find((b) => b.brand === 'Google Chrome') || (v.fullVersionList || [])[0];
      parts.push(`ОС: ${v.platform} ${v.platformVersion} (${v.architecture})`);
      if (chrome) parts.push(`Браузер: ${chrome.brand} ${chrome.version}`);
    }
  } catch (_) {
    /* ignore */
  }
  if (!parts.length) parts.push(navigator.userAgent);
  parts.push(`Плагин: ${chrome.runtime.getManifest().version}`);
  parts.push(`Экран: ${screen.width}×${screen.height}, масштаб ${window.devicePixelRatio}`);
  envText = parts.join(' · ');
  $('env').textContent = envText;
}

// ---------- steps ----------
function renderSteps() {
  const main = $('steps');
  main.replaceChildren();
  for (const block of BLOCKS) {
    const h = document.createElement('h2');
    h.className = 'block-title';
    h.textContent = block.title;
    main.append(h);
    if (block.why) {
      const p = document.createElement('p');
      p.className = 'block-why';
      p.textContent = block.why;
      main.append(p);
    }
    for (const step of block.steps) main.append(renderStep(step));
  }
}

function renderStep(step) {
  const box = document.createElement('div');
  box.className = 'step';
  box.id = `step-${step.id}`;
  const saved = answers[step.id] || {};
  if (saved.answer) box.classList.add('done');

  const h = document.createElement('h3');
  const id = document.createElement('span');
  id.className = 'id';
  id.textContent = step.id;
  h.append(id, ` ${step.title}`);
  box.append(h);

  const ol = document.createElement('ol');
  for (const line of step.todo) {
    const li = document.createElement('li');
    li.textContent = line;
    ol.append(li);
  }
  box.append(ol);

  if (step.look) {
    const look = document.createElement('div');
    look.className = 'look';
    look.textContent = step.look;
    box.append(look);
  }

  if (step.answers.length) {
    const row = document.createElement('div');
    row.className = 'answers';
    for (const a of step.answers) {
      const b = document.createElement('button');
      b.textContent = a;
      if (saved.answer === a) b.classList.add('chosen');
      b.addEventListener('click', () => {
        const current = answers[step.id] || {};
        current.answer = current.answer === a ? '' : a;
        current.at = Date.now();
        answers[step.id] = current;
        saveAnswers();
        row.querySelectorAll('button').forEach((x) => x.classList.toggle('chosen', x.textContent === current.answer));
        box.classList.toggle('done', !!current.answer);
      });
      row.append(b);
    }
    box.append(row);
    const note = document.createElement('textarea');
    note.placeholder = 'Заметка (по желанию)';
    note.value = saved.note || '';
    note.addEventListener('input', () => {
      const current = answers[step.id] || {};
      current.note = note.value;
      answers[step.id] = current;
      saveAnswers();
    });
    box.append(note);
  }
  return box;
}

let saveTimer = null;
function saveAnswers() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => chrome.storage.local.set({ answers }), 200);
}

// ---------- log ----------
function pad(n, w = 2) {
  return String(n).padStart(w, '0');
}

function fmtTime(t) {
  const d = new Date(t);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

function fmtEntry(e) {
  let data = '';
  try {
    data = JSON.stringify(e.data);
  } catch (_) {
    data = String(e.data);
  }
  if (data && data.length > 600) data = `${data.slice(0, 600)}…`;
  return `${fmtTime(e.t)} ${e.ctx || '?'} ${e.type} ${data === '{}' ? '' : data}`;
}

let logTimer = null;
async function renderLog() {
  const { log = [] } = await chrome.storage.local.get('log');
  $('logCount').textContent = `(${log.length})`;
  $('log').textContent = log.slice(-300).reverse().map(fmtEntry).join('\n');
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.log) return;
  clearTimeout(logTimer);
  logTimer = setTimeout(renderLog, 300);
});

// ---------- report ----------
async function buildReport() {
  const { log = [], settings = {} } = await chrome.storage.local.get(['log', 'settings']);
  const lines = [];
  lines.push('# BC spike 0001 — отчёт тестового звонка');
  lines.push('');
  lines.push(`- Дата: ${new Date().toLocaleString('ru-RU')}`);
  lines.push(`- ${envText}`);
  lines.push('');
  lines.push('## Ответы');
  lines.push('');
  lines.push('| Шаг | Ответ | Заметка |');
  lines.push('|---|---|---|');
  for (const block of BLOCKS) {
    for (const step of block.steps) {
      if (!step.answers.length) continue;
      const a = answers[step.id] || {};
      const clean = (s) => String(s || '').replace(/\|/g, '/').replace(/\n/g, ' ');
      lines.push(`| ${step.id} ${clean(step.title)} | ${clean(a.answer) || '—'} | ${clean(a.note)} |`);
    }
  }
  lines.push('');
  lines.push('## Настройки на момент отчёта');
  lines.push('');
  lines.push('```json');
  lines.push(JSON.stringify(settings));
  lines.push('```');
  lines.push('');
  lines.push(`## Журнал событий (${log.length})`);
  lines.push('');
  lines.push('```');
  for (const e of log) lines.push(fmtEntry(e));
  lines.push('```');
  return lines.join('\n');
}

$('copy').addEventListener('click', async () => {
  const text = await buildReport();
  try {
    await navigator.clipboard.writeText(text);
    $('copied').hidden = false;
    setTimeout(() => {
      $('copied').hidden = true;
    }, 2500);
  } catch (e) {
    alert(`Не удалось скопировать (${e && e.message}). Нажмите «Скачать отчёт файлом».`);
  }
});

$('download').addEventListener('click', async () => {
  const text = await buildReport();
  const blob = new Blob([text], { type: 'text/markdown' });
  const a = document.createElement('a');
  const os = /Mac/i.test(navigator.userAgent) ? 'mac' : /Win/i.test(navigator.userAgent) ? 'windows' : 'other';
  a.href = URL.createObjectURL(blob);
  a.download = `bc-spike-0001-report-${os}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.md`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});

$('clear').addEventListener('click', async () => {
  if (!confirm('Стереть все ответы и журнал событий? Сначала скопируйте отчёт, если он нужен.')) return;
  answers = {};
  await chrome.storage.local.remove(['answers', 'log']);
  renderSteps();
  renderLog();
});

// ---------- start ----------
(async () => {
  const stored = await chrome.storage.local.get('answers');
  answers = stored.answers || {};
  await detectEnv();
  renderSteps();
  renderLog();
})();
