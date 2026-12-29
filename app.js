/**
 * OSportMobile Lite — участник: выбрал событие в облаке, скачал, отметился, отправил.
 *
 * Главный экран повторяет приложение: карточки событий со вложенными дистанциями.
 * Создания, архива и фильтров нет — lite только проходит.
 */

const CONFIG = {
  // Хранилище, откуда берутся карты дистанций (как DEFAULT_BUCKET в приложении)
  mapBucketUrl: 'https://storage.yandexcloud.net/osport-mobile',
  functionUrl: 'https://functions.yandexcloud.net/d4eebmhdf007eak5nkbo',
};

const $ = (id) => document.getElementById(id);

const STORAGE = {
  event: 'osport.lite.event',
  history: 'osport.lite.events',
  group: 'osport.lite.group',
  marks: 'osport.lite.marks',
  identity: 'osport.lite.identity',
  settings: 'osport.lite.settings',
  active: 'osport.lite.active',
  screen: 'osport.lite.screen',   // какой экран был открыт
  vkNames: 'osport.lite.vkNames', // ник по каждому профилю ВК на этом устройстве
  pendingResults: 'osport.lite.pendingResults', // результаты, которые не удалось отправить
  cloudReverse: 'osport.lite.cloudReverse', // список облака перевёрнут
};

const state = {
  event: null,
  activeId: null,   // id активированной дистанции
  marks: [],
  // Результат уже рассчитан из трека: ручные отметки для него запрещены
  trackLocked: false,
  position: null,
  // Когда открыт экран отметки: позиции до этого момента к новой отметке
  // не относятся — иначе на 1 КП можно отметить старт старой координатой
  markOpenedAt: 0,
  heading: 0,
  headingSeen: false,
  lastHeadingAt: 0,
  headingAbsolute: false,
  hintBearing: null,
  watchId: null,
  candidate: null,
  // Буфер последних GPS-точек: на бегу отмечаем ближайшую, а не последнюю
  recentFixes: [],
  candidateFix: null,
  history: [],
  // Один обмен с облаком за раз: параллельные отправка/обновление теряют строки
  syncing: false,
  sending: false,
  flushing: false,
  // Экран отметки: подтверждение QR, отказы и аварийная отметка
  pendingQr: null,
  autoQrCode: null,
  outcomeHints: '',
  outcomeUntil: 0,
  autoMarked: null,
  manualRefused: false,
  outcomeTimer: null,
  emergencyKey: null,
  emergencyAt: 0,
  emergencyDismissed: false,
  emergencyPoint: null,
  // Возврат с отметки на полноэкранную карту
  returnToMap: false,
  autoReturnUsed: false,
  mapReturnTimer: null,
};

/* ─────────────────────────── хранилище ─────────────────────────── */

/* Screen Wake Lock: не даём экрану гаснуть на карте и отметке. */
let wakeLock = null;
let wakeLockPending = false;

function wakeLockNeeded() {
  const markVisible = $('markScreen') && !$('markScreen').classList.contains('hidden');
  const mapVisible = typeof mapState !== 'undefined' && mapState.fullscreen
    && $('detailScreen') && !$('detailScreen').classList.contains('hidden');
  return Boolean(markVisible || mapVisible);
}

async function requestWakeLock() {
  if (!('wakeLock' in navigator) || wakeLockPending || wakeLock) return;
  if (document.visibilityState !== 'visible') return;
  wakeLockPending = true;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => {
      wakeLock = null;
    });
  } catch (error) {
    wakeLock = null;
  } finally {
    wakeLockPending = false;
  }
}

function releaseWakeLock() {
  if (!wakeLock) return;
  const lock = wakeLock;
  wakeLock = null;
  try {
    lock.release();
  } catch (error) {
    // Браузер мог уже снять блокировку сам
  }
}

function syncWakeLock() {
  if (wakeLockNeeded()) {
    requestWakeLock();
  } else {
    releaseWakeLock();
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') syncWakeLock();
  else releaseWakeLock();
});

function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (error) {
    return fallback;
  }
}

function writeJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (error) {
    // Приватный режим может запретить запись — работаем без сохранения
  }
}

function marksKey(eventId) {
  return STORAGE.marks + '.' + eventId;
}

function hintTargetKey(eventId) {
  return 'osport.lite.hintTarget.' + eventId;
}

function clearHintTarget(eventId) {
  if (!eventId) return;
  try {
    localStorage.removeItem(hintTargetKey(eventId));
  } catch (error) {
    // приватный режим — просто не сохраняем
  }
}

function loadMarks(eventId) {
  return eventId ? readJson(marksKey(eventId), []) : [];
}

function saveMarks() {
  if (state.event) writeJson(marksKey(state.event.id), state.marks);
}

/** Скачанные события: список карточек на главном экране. */
function loadHistory() {
  return readJson(STORAGE.history, []);
}

function saveHistory() {
  writeJson(STORAGE.history, state.history);
}

function rememberEvent(event) {
  const index = state.history.findIndex((item) => item.id === event.id);
  const brief = {
    id: event.id,
    kind: event.kind,
    entry: event.entry,
    groupId: (event.entry && event.entry.groupId) || '',
  };
  if (index >= 0) {
    state.history[index] = brief;
  } else {
    state.history.push(brief);
  }
  saveHistory();
}

function activateEvent(id) {
  const saved = state.event && state.event.id === id
    ? state.event
    : readJson(STORAGE.event + '.' + id, null);
  if (!saved) return;
  state.event = saved;
  state.marks = loadMarks(id);
  updateSendState();
  showTab('mark');
}

/* ─────────────────────────── облако ─────────────────────────── */

/** Сообщение внизу — как Snackbar: само гаснет через 4 секунды. */
let statusTimer = null;

function setStatus(text, kind = '') {
  const node = $('status');
  node.textContent = text;
  node.className = 'status' + (kind ? ' ' + kind : '');

  if (statusTimer) {
    clearTimeout(statusTimer);
    statusTimer = null;
  }
  if (text) {
    statusTimer = setTimeout(() => {
      node.textContent = '';
      node.className = 'status';
      statusTimer = null;
    }, 4000);
  }
}

async function callFunction(query, body = null) {
  // Метка времени и no-store: иначе браузер отдаёт прошлый каталог,
  // и изменения в облаке видны не сразу
  const url = `${CONFIG.functionUrl}?${query}&t=${Date.now()}`;
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: body === null ? '{}' : JSON.stringify(body),
    });
  } catch (error) {
    throw new Error('Сервис не разрешил запрос из браузера (CORS).');
  }
  const text = await response.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    parsed = null;
  }
  if (!response.ok) {
    throw new Error(parsed && parsed.error ? parsed.error : `Ошибка ${response.status}`);
  }
  return parsed;
}

function formatDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (number) => String(number).padStart(2, '0');
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/* ─────────────────────────── вкладки ─────────────────────────── */

/**
 * Навигация между экранами.
 *
 * Каждый переход пишется в историю браузера, поэтому системная кнопка «назад»
 * возвращает на предыдущий экран, а не закрывает приложение.
 */
let navStack = ['events'];
let ignoreNextPop = false;   // выход из полного экрана кнопкой не меняет экран

function showTab(name, options = {}) {
  const push = options.push !== false;

  // Экран отметки без активной дистанции не открывается: сначала активируйте
  if (name === 'mark' && (!state.event || state.activeId !== state.event.id)) {
    setStatus('Сначала активируйте событие', 'error');
    return;
  }
  if (name === 'mark' && state.trackLocked) {
    setStatus('Результат по треку уже рассчитан, ручные отметки запрещены', 'error');
    return;
  }
  // Вне промежутка проведения отметка не открывается — как в приложении
  if (name === 'mark') {
    const source = (state.event && (state.event.entry || state.event.distance)) || {};
    const block = markingPeriodBlock(source);
    if (block) {
      showPeriodWarning(block.before, block.time);
      return;
    }
  }

  // Переход на другой экран убирает прошлое сообщение
  setStatus('');
  // Открытие экрана отметки: сначала чистим отметки по правилам старта и финиша
  if (name === 'mark') {
    sanitizeMarks();
    state.pendingQr = null;
    state.autoQrCode = null;
    state.manualRefused = false;
    state.emergencyKey = null;
    state.emergencyDismissed = false;
    state.recentFixes = [];
    state.candidateFix = null;
    state.markOpenedAt = Date.now();
  }
  $('homeScreen').classList.toggle('hidden', name !== 'events');
  $('groupScreen').classList.toggle('hidden', name !== 'group');
  $('participantScreen').classList.toggle('hidden', name !== 'participant');
  $('analysisScreen').classList.toggle('hidden', name !== 'analysis');
  $('settingsScreen').classList.toggle('hidden', name !== 'settings');
  $('detailScreen').classList.toggle('hidden', name !== 'detail');
  $('cloudScreen').classList.toggle('hidden', name !== 'cloud');
  $('markScreen').classList.toggle('hidden', name !== 'mark');
  $('profileScreen').classList.toggle('hidden', name !== 'profile');
  syncWakeLock();

  $('tabEvents').classList.toggle('active',
    name === 'events' || name === 'cloud' || name === 'detail' || name === 'group'
    || name === 'participant' || name === 'analysis');
  $('tabMark').classList.toggle('active', name === 'mark');
  $('tabProfile').classList.toggle('active', name === 'profile');

  if (push && navStack[navStack.length - 1] !== name) {
    navStack.push(name);
    history.pushState({ depth: navStack.length }, '');
  }

  // Запоминаем экран: после обновления приложения остаёмся там же, а не на главном
  writeJson(STORAGE.screen, { name, eventId: state.event && state.event.id });

  if (name === 'profile') {
    renderProfileState();
    renderVkOneTap();
  }

  if (name === 'mark') {
    if (qrMode()) {
      stopWatch();
      startQrScanner();
    } else {
      stopQrScanner();
      checkLocationAccess();
      startWatch();
    }
    renderMark();
  } else {
    stopQrScanner();
  }
  if (name === 'profile') updateSendState();
  if (name === 'events') renderHome();
}

/* ─────────────────────────── главный экран ─────────────────────────── */

/** Карточки скачанных событий: как на главном экране приложения. */
/**
 * Главный экран — карточка как в приложении.
 *
 * Одиночная запись (без groupId или одна в группе): сведения прямо в карточке,
 * ниже значки способа отметки и автор с именем. Несколько дистанций одной
 * группы: автор под сроками, а дистанции — вложенными рамками.
 */
function renderHome() {
  const list = $('eventsList');
  list.textContent = '';

  // Скачанное — это записи в истории. Сохранённая копия события, которой там
  // нет, считается сиротой (осталась от удалённой группы) и не показывается
  const downloadedIds = new Set((state.history || []).map((item) => item.id));

  const group = readJson(STORAGE.group, null);
  const groupItems = ((group && group.items) || [])
    .filter((item) => downloadedIds.has(item.id));

  const event = state.event;
  const singleItems = event && event.distance && downloadedIds.has(event.id)
    ? [{ id: event.id, kind: event.kind, entry: event.entry, distance: event.distance }]
    : [];

  const items = groupItems.length ? groupItems : singleItems;

  $('homeHint').classList.toggle('hidden', items.length > 0);
  if (!items.length) return;

  const first = items[0].entry || {};
  const card = document.createElement('div');
  card.className = 'event-card';

  const head = document.createElement('div');
  head.className = 'event-head';

  // Значок есть только у группы: у одиночной дистанции логотипа нет
  if (items.length > 1) {
    const icon = document.createElement('span');
    icon.className = 'event-icon';
    const mark = document.createElement('img');
    mark.src = 'icons/group.png';
    mark.alt = '';
    mark.className = 'event-icon-img';
    icon.append(mark);
    head.append(icon);
  }

  const title = document.createElement('span');
  title.className = 'event-title';
  const number = items.length > 1
    ? (group && group.number)
    : (items[0].entry && items[0].entry.number);
  title.textContent = (number ? `№ ${number} ` : '') + (first.name || 'Без названия');
  head.append(title);
  card.append(head);
  const activeId = state.activeId;

  if (items.length > 1) {
    // Вся карточка группы открывает группу, как в приложении
    card.style.cursor = 'pointer';
    card.addEventListener('click', () => {
    try {
      openGroup();
    } catch (error) {
      setStatus('Ошибка экрана группы: ' + error.message, 'error');
    }
  });
  }

  if (first.startTime) {
    const period = document.createElement('p');
    period.className = 'event-meta';
    period.textContent = formatDate(first.startTime) + ' - ' + formatDate(first.finishTime);
    card.append(period);
  }

  if (items.length > 1) {
    // Группа: автор один на всю карточку, дистанции — во вложенных рамках
    card.append(authorRow(first, true, false, items[0].distance));
    items.forEach((item) => {
      const inner = document.createElement('div');
      inner.className = 'distance-card';
      if (event && event.id === item.id) inner.classList.add('active');

      // Начатая дистанция внутри группы подсвечивается сама, а не вся карточка
      if (item.id === activeId) inner.classList.add('active-event');
      inner.append(detailsLine(item), iconsRow(false, item.entry, item.distance));
      if (pendingResultFor(item.id)) inner.append(pendingRow());
      if (item.entry && item.entry.mapExt) inner.append(mapLine());
      if (hintsAvailable(item)) inner.append(hintsLine());
      inner.addEventListener('click', (event) => {
        // Дистанция внутри карточки: не даём событию дойти до группы
        event.stopPropagation();
        activateItem(item);
      });
      card.append(inner);
    });
    list.append(card);
    return;
  }

  // Одиночная запись: сведения прямо в карточке
  const item = items[0];
  const distance = item.distance || {};
  const entry = item.entry || {};

  if (item.id === activeId) card.classList.add('active-event');

  // Вся карточка открывает событие: в приложении карточка кликабельна целиком
  card.style.cursor = 'pointer';
  card.addEventListener('click', () => activateItem(item));

  if (item.kind === 'rogaine') {
    const counts = [];
    if (distance.points) counts.push(`Количество КП: ${distance.points.length}`);
    if (entry.maxScore) counts.push(`Макс. балл: ${entry.maxScore}`);
    if (counts.length) card.append(plainRow(counts.join(' · ')));

    const control = [];
    if (distance.controlTimeMinutes) control.push(`Контр.время: ${distance.controlTimeMinutes} мин`);
    if (distance.penaltyPerMinute || entry.penaltyPerMinute) {
      control.push(`Штраф: ${distance.penaltyPerMinute || entry.penaltyPerMinute} балл/мин`);
    }
    if (control.length) card.append(plainRow(control.join(' · ')));

    card.append(plainRow(`Участников: ${participantCount(distance.results)}`));
  } else {
    card.append(detailsLine(item));
  }

  if (entry.mapExt) card.append(mapLine());
  if (hintsAvailable(item)) card.append(hintsLine());

  // Свой результат на карточке — как events_my_result в приложении
  const meCode = readJson(STORAGE.identity, { nick: '', code: '' }).code;
  if (meCode) {
    const mine = bestOwnProtocolRow(buildProtocol(distance), meCode, distance);
    if (mine) {
      const parts = [];
      if (mine.status === 'OK') parts.push(formatDuration(mine.elapsed));
      if (item.kind === 'rogaine') parts.push(`Баллы: ${mine.total}`);
      if (mine.status !== 'OK') {
        parts.push(mine.status);
      } else if (mine.place) {
        parts.push(`место ${mine.place}`);
      }
      card.append(plainRow(`Мой результат: ${parts.join(' · ')}`));
    }
  }
  if (pendingResultFor(item.id)) card.append(pendingRow());

  const authorLine = authorRow(entry, true, true, distance);
  const kindTag = document.createElement('span');
  kindTag.className = 'kind-tag';
  kindTag.textContent = item.kind === 'rogaine' ? 'РОГЕЙН' : '';
  if (kindTag.textContent) authorLine.append(kindTag);
  card.append(authorLine);

  list.append(card);
}

/**
 * Есть ли по записи неотправленный результат.
 *
 * Очередь хранит ключи вида `distances/<id>.osport`, поэтому сверяем по id.
 */
function pendingResultFor(id) {
  const list = readJson(STORAGE.pendingResults, []);
  return list.some((item) => String(item.key || '').includes('/' + id + '.'));
}

/**
 * Одинаковый результат: тот же участник, время и отметки.
 *
 * Ник и время записи не сравниваются — это подпись и служебное поле.
 * Порядок отметок важен: он и есть прохождение.
 */
function sameResult(a, b) {
  if (!a || !b) return false;
  if (String(a.userId) !== String(b.userId)) return false;
  if (Number(a.startTime) !== Number(b.startTime)) return false;
  if (Number(a.finishTime) !== Number(b.finishTime)) return false;
  const left = Array.isArray(a.marks) ? a.marks : [];
  const right = Array.isArray(b.marks) ? b.marks : [];
  if (left.length !== right.length) return false;
  return left.every((mark, index) =>
    String(mark && mark.code) === String(right[index] && right[index].code) &&
    Number(mark && mark.time) === Number(right[index] && right[index].time));
}

/** Сколько участников: несколько результатов одного userId — один участник. */
function participantCount(results) {
  return new Set(
    (Array.isArray(results) ? results : [])
      .map((row) => String((row && row.userId) || ''))
      .filter(Boolean)
  ).size;
}

/**
 * Сливает результаты облака с локальными.
 *
 * Свои результаты, которых в облаке ещё нет (очередь не отправилась), должны
 * оставаться видимыми: иначе обновление из облака «съедало» бы только что
 * записанный результат.
 */
function mergeResults(cloudResults, localResults) {
  const pending = readJson(STORAGE.pendingResults, []);
  const pendingUsers = new Set(pending.map((item) => String((item.result || {}).userId)));

  // Версия результата: время финиша, у незавершённого — последняя отметка
  const lastMarkTime = (row) => {
    const marks = (row && Array.isArray(row.marks)) ? row.marks : [];
    return marks.reduce((max, mark) => Math.max(max, Number(mark && mark.time) || 0), 0);
  };
  const version = (row) =>
    Number(row && row.finishTime) || lastMarkTime(row) || Number(row && row.updatedAt) || 0;

  // Храним ВСЕ разные результаты, а не по одному на участника: настройка
  // события решает только показ в протоколе
  const merged = [];
  // Старых полей попыток больше нет: сервер их не присылает, и хранить их
  // на устройстве незачем
  const clean = (row) => {
    const copy = Object.assign({}, row);
    delete copy.attempt;
    delete copy.duplicate;
    return copy;
  };
  const indexOfSame = (row) => merged.findIndex((other) => sameResult(other, row));
  const add = (row, preferNew) => {
    if (!row || !row.userId) return;
    const cleanRow = clean(row);
    const index = indexOfSame(cleanRow);
    if (index < 0) {
      merged.push(cleanRow);
      return;
    }
    // Одинаковый результат не дублируем; из двух копий оставляем новее
    if (preferNew && version(cleanRow) >= version(merged[index])) merged[index] = cleanRow;
  };
  // Облако — источник правды: чего в нём нет, того нет и на устройстве.
  // Исключение — свой результат, ещё не ушедший в облако (очередь)
  (cloudResults || []).forEach((row) => add(row, true));
  (localResults || []).forEach((row) => {
    if (!row || !row.userId) return;
    if (!pendingUsers.has(String(row.userId))) return;
    add(row, true);
  });
  return merged;
}

/**
 * Обновляет скачанное из облака: карточки, результаты и протоколы.
 *
 * Правило одно для ориентирования и рогейна: у обоих запись обновляется
 * целиком из облака, а отметки и активность остаются на устройстве.
 */
/**
 * Собирает entry из свежей дистанции, сохраняя только локальные поля.
 * Облако — источник истины для автора, названия, группы, номера и сроков.
 */
function entryFromCloud(previous, distance, id, kind) {
  const source = distance || {};
  const old = previous || {};
  const has = (key) => Object.prototype.hasOwnProperty.call(source, key);
  const value = (key, fallback) => (has(key) ? source[key] : fallback);
  return Object.assign({}, old, {
    id,
    kind,
    name: value('name', old.name || ''),
    organizer: value('organizer', old.organizer || ''),
    ownerId: value('ownerId', old.ownerId || ''),
    groupId: value('groupId', old.groupId || ''),
    number: value('number', old.number),
    startTime: value('startTime', old.startTime),
    finishTime: value('finishTime', old.finishTime),
    markMode: value('markMode', old.markMode),
    isDraft: value('isDraft', old.isDraft),
  });
}

async function syncFromCloud() {
  if (state.syncing) return;
  const ids = new Set();
  (state.history || []).forEach((item) => ids.add(item.id));
  const savedGroup = readJson(STORAGE.group, null);
  ((savedGroup && savedGroup.items) || []).forEach((item) => ids.add(item.id));
  if (state.event) ids.add(state.event.id);
  if (state.activeId) ids.add(state.activeId);

  if (!ids.size) {
    setStatus('Скачанных событий нет: обновлять нечего', 'error');
    return;
  }

  state.syncing = true;
  setStatus(`Обновляю из облака… (записей: ${ids.size})`);
  let updated = 0;
  let missing = 0;
  try {
    // Обновляем только уже скачанные записи и тянем их параллельно:
    // полный каталог (list&full=1) для этого не нужен, а последовательные
    // запросы давали задержку в несколько секунд
    const queue = Array.from(ids);
    let cursor = 0;
    const worker = async () => {
      while (cursor < queue.length) {
        const id = queue[cursor];
        cursor += 1;
        try {
          const full = await callFunction('action=get&id=' + encodeURIComponent(id));
          if (!full || !full.distance) {
            missing += 1;
            continue;
          }
          const previous = readJson(STORAGE.event + '.' + id, null);
          const kind = full.kind || (previous && previous.kind) || 'distance';
          const entry = entryFromCloud(
            (previous && previous.entry) || {},
            full.distance,
            id,
            kind
          );
          const localResults = (previous && previous.distance && previous.distance.results) || [];
          const distance = Object.assign({}, full.distance, {
            results: mergeResults(full.distance.results, localResults),
          });
          const item = {
            id,
            kind,
            key: 'distances/' + id + (kind === 'rogaine' ? '.rogaine' : '.osport'),
            distance,
            entry,
          };
          writeJson(STORAGE.event + '.' + id, item);
          rememberEvent(item);
          updated += 1;

          if (savedGroup) {
            savedGroup.items = (savedGroup.items || []).map(
              (member) => (member.id === id ? Object.assign({}, member, item) : member)
            );
          }
          if (state.event && state.event.id === id) {
            state.event = item;
            writeJson(STORAGE.event, item);
          }
        } catch (error) {
          // 404 — запись удалена в облаке; прочие сбои не ломают остальные
          if (/not found|404/i.test(String(error && error.message))) missing += 1;
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(4, queue.length) }, () => worker())
    );

    if (savedGroup) writeJson(STORAGE.group, savedGroup);
    renderHome();
    if (state.event) renderDetail();
    if (updated) setStatus(`Обновлено из облака: ${updated} из ${ids.size}`, 'good');
    else if (missing) setStatus(`В облаке не найдено записей: ${missing}`, 'error');
    else setStatus('В облаке нет изменений');
  } catch (error) {
    setStatus(error.message, 'error');
  } finally {
    state.syncing = false;
  }
}

/** Строка «результат не отправлен» — красноватая, как очередь в приложении. */
function pendingRow() {
  const row = plainRow('Результат не отправлен: отправится, когда появится связь');
  row.classList.add('pending');
  return row;
}

function plainRow(text) {
  const row = document.createElement('p');
  row.className = 'event-meta';
  row.textContent = text;
  return row;
}

/** Строка сведений: «Дистанция: 640 м · КП: 3 · Участников: 1». */
function detailsLine(item) {
  const entry = item.entry || {};
  const distance = item.distance || {};
  const starts = startAliasCodes(distance);
  const checkpoints = (distance.order || [])
    .filter((code) => !starts.has(String(code)))
    .filter((code) => Number(code) >= 31 && Number(code) <= 99).length;

  const parts = [];
  if (item.kind === 'rogaine') {
    if (checkpoints) parts.push(`Количество КП: ${checkpoints}`);
    if (entry.maxScore) parts.push(`Макс. балл: ${entry.maxScore}`);
  } else {
    if (distance.longInMeters) parts.push(`Дистанция: ${distance.longInMeters} м`);
    if (checkpoints) parts.push(`КП: ${checkpoints}`);
  }
  parts.push(`Участников: ${participantCount(distance.results)}`);
  return plainRow(parts.join(' · '));
}

function mapLine() {
  return plainRow('Карта: есть');
}

function hintsAvailable(item) {
  const distance = (item && item.distance) || {};
  return String(distance.markMode || '').toUpperCase() === 'GPS' && distance.hintsAllowed === true;
}

function hintsLine() {
  return plainRow('Подсказки: есть');
}

/** Значок способа отметки: QR или GPS — как MarkModeIcon в Android. */
function modeIconMarkup(entry) {
  const qr = String((entry && entry.markMode) || '').toUpperCase() === 'QR';
  return `<svg class="icon small"><use href="icons.svg#${qr ? 'qrcode' : 'mylocation'}"></use></svg>`;
}

function modeIconElement(entry) {
  const box = document.createElement('span');
  box.className = 'mode-icon';
  box.innerHTML = modeIconMarkup(entry);
  return box.firstElementChild;
}

/**
 * Подсказки при отправке результата — те же слова, что в Android
 * (`send_hint_*`, `send_confirm_*`, `send_done_*`, `send_queued_*`).
 *
 * Правило записи: 'update' — прежний результат заменяется новым,
 * 'first' — в протоколе остаётся первый, 'both' — обе строки с местами.
 */
const RESUBMIT_TEXTS = {
  hint: {
    update: 'Результат будет добавлен в протокол. При повторной отправке прежний результат заменится новым.',
    first: 'Результат будет добавлен в протокол. Повторная отправка в протокол не попадёт.',
    both: 'Результат будет добавлен в протокол. При повторной отправке у вас будет две строки, обе с местом.'
  },
  confirmTitle: {
    update: 'Отправить ещё раз?',
    first: 'Результат уже есть',
    both: 'Будет две строки'
  },
  confirmBody: {
    update: (was, now) => `Ваш результат в протоколе (${was}) будет заменён новым (${now}). Место пересчитается.`,
    first: (was, now) => `В протоколе останется первый результат: ${was}. Новая попытка (${now}) сохранится в облаке, но в протокол не войдёт.`,
    both: (was, now) => `В протоколе появятся обе ваши попытки: ${was} и ${now} — вторая с пометкой «дубль». Каждая получит своё место.`
  },
  done: {
    update: (now) => `Результат отправлен. В протоколе ваш результат: ${now}.`,
    first: (was) => `Результат уже есть: в протоколе прежний — ${was}. Новая попытка сохранена, в таблицу не вошла.`,
    both: (now) => `Добавлена вторая строка: ${now}, помечена «дубль». Теперь у вас две строки в протоколе.`
  },
  queued: {
    update: (now) => `Результат сохранён и уйдёт, когда появится связь. Тогда прежний результат в протоколе заменится новым (${now}).`,
    first: (was) => `Результат сохранён и уйдёт, когда появится связь. В протоколе останется первый результат — ${was}; новая попытка сохранена, но в таблицу не войдёт.`,
    both: (was, now) => `Результат сохранён и уйдёт, когда появится связь. Тогда в протоколе будет две ваши строки: ${was} и ${now} («дубль»).`
  },
  link: 'Что будет при отправке?',
  authorNote: 'Правило задаёт автор записи: «обновлять», «не обновлять» или «оставлять оба». Если автор его изменит, протокол пересоберётся по новому правилу.',
  dnf: 'Прежний результат — DNF (не финишировал)',
  nothing: 'Отправлять нечего: отметьте старт и финиш'
};

/**
 * Цвет человечка — как tint в EventsScreen: без профиля чёрный, свой синий,
 * с моим результатом зелёный, чужой красный.
 */
function personColor(entry, distance) {
  const me = readJson(STORAGE.identity, { nick: '', code: '' });
  if (!me.code) return 'var(--author-anon)';
  if (entry && entry.ownerId && me.code === entry.ownerId) return 'var(--author-own)';

  const results = (distance && distance.results) || [];
  const mine = results.some((row) => row && row.userId === me.code);
  return mine ? 'var(--author-mine)' : 'var(--author-other)';
}

/** Значки: способ отметки и автор; цвет человечка — как в приложении. */
function iconsRow(withName, entry = {}, distance = {}) {
  const row = document.createElement('div');
  row.className = 'distance-icons';
  const qr = String((distance && distance.markMode) || '').toUpperCase() === 'QR';
  row.innerHTML =
    `<svg class="icon small"><use href="icons.svg#${qr ? 'qrcode' : 'mylocation'}"></use></svg>` +
    '<svg class="icon small author-icon"><use href="icons.svg#person"></use></svg>';

  // Цвет как в приложении: чёрный без профиля, синий свой, зелёный с моим
  // результатом, красный чужой
  const person = row.querySelector('.author-icon');
  if (person) person.style.color = personColor(entry, distance);
  return row;
}

/** Автор: человечек нужного цвета и имя; у своих — «— Это Вы». */
function authorRow(entry, withName, withIcon = true, distance = {}) {
  const row = document.createElement('div');
  row.className = 'author-row';

  const person = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  person.setAttribute('class', 'icon small author-icon');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', 'icons.svg#person');
  person.append(use);

  const me = readJson(STORAGE.identity, { nick: '', code: '' });
  const ownerId = entry.ownerId || (distance && distance.ownerId) || '';
  const own = me.code && ownerId && me.code === ownerId;
  person.style.color = personColor(Object.assign({}, entry, { ownerId }), distance);

  if (withIcon) {
    // Способ отметки — слева от автора, как в приложении
    const mode = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    mode.setAttribute('class', 'icon small');
    const modeUse = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    const qr = String((distance && distance.markMode) || '').toUpperCase() === 'QR';
    modeUse.setAttribute('href', qr ? 'icons.svg#qrcode' : 'icons.svg#mylocation');
    mode.append(modeUse);
    row.append(mode);
    person.style.marginLeft = '8px';
    row.append(person);
  }

  if (withName) {
    const name = document.createElement('span');
    name.className = 'author-name';
    const organizer = entry.organizer || (distance && distance.organizer) || 'Автор не указан';
    name.textContent = organizer + (own ? ' — Это Вы' : '');
    row.append(name);
  }
  return row;
}

/** Делает активной выбранную дистанцию группы и открывает её экран. */
function activateItem(item) {
  const saved = readJson(STORAGE.event + '.' + item.id, null);
  const event = saved || {
    id: item.id,
    kind: item.kind,
    key: 'distances/' + item.id + (item.kind === 'rogaine' ? '.rogaine' : '.osport'),
    distance: item.distance,
    entry: item.entry,
  };
  writeJson(STORAGE.event, event);
  state.event = event;
  state.marks = loadMarks(item.id);
  updateSendState();
  openDetail();
}

/* ─────────────────────────── облако ─────────────────────────── */

/* ─────────────────────────── настройки ─────────────────────────── */

/** Настройки — те же ключи, что в AppSettings.kt; языка нет, он только русский. */
const DEFAULT_SETTINGS = {
  theme: 'system',
  large: false,
  showOnStart: false,
  autoMark: false,
  hints: false,
  autoSend: false,
  sound: true,
  vibration: true,
};

function settings() {
  return Object.assign({}, DEFAULT_SETTINGS, readJson(STORAGE.settings, {}));
}

function saveSettings(next) {
  writeJson(STORAGE.settings, next);
  applySettings();
}

function updateThemeColor() {
  const explicit = document.documentElement.dataset.theme;
  const dark = explicit === 'dark' ||
    (explicit !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  const meta = $('themeColor');
  if (meta) meta.setAttribute('content', dark ? '#141218' : '#fef7ff');
}

function applySettings() {
  const current = settings();
  if (current.theme === 'system') {
    document.documentElement.removeAttribute('data-theme');
  } else {
    document.documentElement.dataset.theme = current.theme;
  }
  document.body.classList.toggle('large', Boolean(current.large));
  updateThemeColor();
}

window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', updateThemeColor);

function openSettings() {
  renderSettings();
  showTab('settings');
}

function renderSettings() {
  const current = settings();
  $('setLarge').checked = current.large;
  $('setShowOnStart').checked = current.showOnStart;
  $('setAutoMark').checked = current.autoMark;
  $('setHints').checked = current.hints;
  $('setAutoSend').checked = current.autoSend;
  $('setSound').checked = current.sound;
  $('setVibration').checked = current.vibration;
  document.querySelectorAll('.theme-chip').forEach((chip) => {
    chip.classList.toggle('active', chip.dataset.theme === current.theme);
  });
}

function updateSetting(key, value) {
  const next = settings();
  next[key] = value;
  saveSettings(next);
}

let cloudEntries = [];

async function openCloud() {
  closeCloudMapCard();
  showTab('cloud');
  $('cloudHint').textContent = 'Загружаю список…';
  $('cloudList').textContent = '';

  try {
    const all = [];
    const seen = new Set();
    let offset = 0;
    let pages = 0;
    let more = false;
    do {
      const data = await callFunction(
        `action=list&full=1&rogaine=1&paged=1&offset=${offset}&limit=100`
      );
      const page = Array.isArray(data.entries) ? data.entries : [];
      page.forEach((entry) => {
        if (entry && entry.id && !seen.has(entry.id)) {
          seen.add(entry.id);
          all.push(entry);
        }
      });
      const next = Number(data.nextOffset) || offset + page.length;
      more = Boolean(data.more) && next > offset;
      if (more) offset = next;
      pages += 1;
      const loaded = Number(data.total) || all.length;
      $('cloudHint').textContent = `Загружаю список… ${all.length} из ${loaded}`;
    } while (more && pages < 50);
    cloudEntries = all.slice().sort((a, b) => {
      const left = a.number === undefined ? 0 : Number(a.number);
      const right = b.number === undefined ? 0 : Number(b.number);
      return left - right;
    });
    renderCloud();
  } catch (error) {
    $('cloudHint').textContent = error.message;
  }
}

/** Карточка события/группы — та же, что в списке облака. */
function cloudCard(items) {
  const first = items[0];
  const item = document.createElement('button');
  item.className = 'cloud-item';
  const body = document.createElement('div');
  body.className = 'body';

  if (items.length > 1) {
    const mark = document.createElement('img');
    mark.src = 'icons/group.png';
    mark.alt = '';
    mark.className = 'cloud-icon';
    body.append(mark);
  }

  const title = document.createElement('span');
  title.className = 'name';
  title.textContent = (first.number ? `№ ${first.number}  ` : '') + (first.name || 'Без названия');
  body.append(title);

  const period = document.createElement('span');
  period.className = 'period';
  period.textContent = formatDate(first.startTime) + ' - ' + formatDate(first.finishTime);
  body.append(period);

  if (items.length > 1) {
    items.forEach((entry) => {
      const line = document.createElement('span');
      line.className = 'line with-icon';
      line.innerHTML = modeIconMarkup(entry);
      const text = document.createElement('span');
      text.textContent = groupDetails(entry);
      line.append(text);
      body.append(line);
    });
  } else {
    body.append(detailsBlock(first));
    body.append(mapLineCloud(first));
    if (hintsAvailable({ distance: first })) body.append(hintLineCloud());
  }

  body.append(authorRowCloud(first, items.length === 1));
  const downloaded = items.every((entry) => state.history.some((saved) => saved.id === entry.id));
  const action = document.createElement('span');
  action.className = 'action';
  action.innerHTML = downloaded
    ? '<svg class="icon"><use href="icons.svg#check"></use></svg>'
    : '<svg class="icon"><use href="icons.svg#download"></use></svg>';

  action.classList.add('cloud-action');
  action.addEventListener('click', (event) => {
    event.stopPropagation();
    if (downloaded) {
      activateItem({ id: first.id, kind: first.kind, entry: first, distance: null });
    } else {
      downloadEvent(first);
    }
  });
  item.append(body, action);
  return item;
}

function renderCloudCard(units) {
  const safeUnits = (units || [])
    .map((unit) => Array.isArray(unit) ? unit : [unit])
    .filter((unit) => unit.length > 0 && unit[0]);
  if (!safeUnits.length) return;
  cloudMapCardEntry = safeUnits;
  const card = $('cloudMapCard');
  if (!card) return;
  card.textContent = '';
  if (safeUnits.length > 1) {
    const title = document.createElement('div');
    title.className = 'cloud-card-head';
    title.textContent = `Событий: ${safeUnits.length}`;
    card.append(title);
  }
  const body = document.createElement('div');
  body.className = 'cloud-map-card-body';
  safeUnits.forEach((unit) => body.append(cloudCard(unit)));
  card.append(body);
  addCloudCardClose(card);
  card.classList.remove('hidden');
}

function renderCloud() {
  const search = $('cloudSearch');
  const onlyMineInput = $('cloudOnlyMine');
  const filter = search ? search.value.trim() : '';
  const me = readJson(STORAGE.identity, { nick: '', code: '' });
  const onlyMine = Boolean(me.code) && Boolean(onlyMineInput && onlyMineInput.checked);
  $('cloudOnlyMineRow')?.classList.toggle('hidden', !me.code);
  const kindElement = $('cloudKind');
  const markElement = $('cloudMark');
  const kindFilter = kindElement ? kindElement.value : '';
  const markFilter = markElement ? markElement.value : '';
  const source = cloudEntries.filter((entry) => {
    if (onlyMine && (!me.code || String(entry.ownerId) !== String(me.code))) return false;
    if (kindFilter && entry.kind !== kindFilter) return false;
    if (markFilter && String(entry.markMode || '').toUpperCase() !== markFilter) return false;
    return true;
  });

  // Группа — только по groupId; без него запись одиночная, как в приложении
  const groups = new Map();
  source.forEach((entry) => {
    const key = entry.groupId ? 'g:' + entry.groupId : 's:' + entry.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  });

  // Поиск по номеру: группа остаётся целиком, если совпал хотя бы один её
  // член — как в CloudFilter.kt
  const matched = [...groups.values()].filter((items) => !filter
    || items.some((entry) => String(entry.number || '').startsWith(filter)));

  const total = matched.length;
  $('cloudHint').textContent = total === 0
    ? 'Ничего не найдено'
    : `Событий в облаке: ${total}`;

  const list = $('cloudList');
  list.textContent = '';
  const ordered = readJson(STORAGE.cloudReverse, false) === true
    ? matched.slice().reverse()
    : matched;
  ordered.forEach((items) => list.append(cloudCard(items)));

  list.classList.toggle('hidden', cloudMapMode);
  const searchBox = $('cloudSearchBox');
  if (searchBox) searchBox.style.display = cloudMapMode ? 'none' : '';
  $('cloudMap').classList.toggle('hidden', !cloudMapMode);
  $('cloudMapCard').classList.toggle('hidden', !cloudMapMode || !cloudMapCardEntry);
  if (cloudMapMode) renderCloudMap(ordered);
  else {
    mapState.cloudEntries = null;
    cloudMapCardEntry = null;
    $('cloudMapCard').textContent = '';
  }
}

let cloudMapMode = false;
let cloudMapCardEntry = null;

/** Принудительно вписывает все старты в реальный размер карты. */
function fitCloudMap(map, points) {
  const width = map.clientWidth || 360;
  const height = map.clientHeight || 300;
  const lats = points.map((point) => Number(point.latitude));
  const lons = points.map((point) => Number(point.longitude));
  const minLat = Math.min(...lats);
  const maxLat = Math.max(...lats);
  const minLon = Math.min(...lons);
  const maxLon = Math.max(...lons);
  let zoom = 2;
  for (let candidate = 18; candidate >= 2; candidate--) {
    const size = 256 * Math.pow(2, candidate);
    const px = (lat, lon) => ({
      x: ((lon + 180) / 360) * size,
      y: ((1 - Math.log(Math.tan((lat * Math.PI) / 180) + 1 / Math.cos((lat * Math.PI) / 180)) / Math.PI) / 2) * size,
    });
    const a = px(maxLat, minLon);
    const b = px(minLat, maxLon);
    if (Math.abs(b.x - a.x) <= width - 120 && Math.abs(b.y - a.y) <= height - 120) {
      zoom = candidate;
      break;
    }
  }
  // Один уровень запаса: кластеры у границ не должны обрезаться
  mapState.zoom = Math.max(2, zoom - 1);
  mapState.center = {
    latitude: (minLat + maxLat) / 2,
    longitude: (minLon + maxLon) / 2,
  };
  redrawMap();
}

function renderCloudMap(units) {
  const located = units.filter((unit) => unit.length > 0
    && Number.isFinite(Number(unit[0].latitude))
    && Number.isFinite(Number(unit[0].longitude)));
  const map = $('cloudMap');
  if (!located.length) {
    map.classList.add('hidden');
    $('cloudHint').textContent = 'В каталоге нет координат старта';
    return;
  }
  const byCode = new Map();
  const points = located.map((unit, index) => {
    const code = 'cloud:' + (unit[0].groupId || unit[0].id || index);
    byCode.set(code, unit);
    return {
      code,
      latitude: Number(unit[0].latitude),
      longitude: Number(unit[0].longitude),
    };
  });
  mapState.zoom = null;
  mapState.center = null;
  showMapOn(map, points, {
    showRoute: false,
    cloudEntries: byCode,
    labels: new Map(points.map((point, index) => [point.code, String(located[index][0].number || index + 1)])),
  });
  map.classList.remove('hidden');
  // После раскладки у карты появляется настоящая высота: подгоняем все точки ещё раз
  requestAnimationFrame(() => {
    if (mapState.box !== map || !mapState.cloudEntries) return;
    fitCloudMap(map, points);
  });
  if (cloudMapCardEntry) selectCloudMapUnit(cloudMapCardEntry);
}

function selectCloudMapGroup(units) {
  renderCloudCard(units);
}

function selectCloudMapUnit(unit) {
  renderCloudCard([unit]);
}

function selectCloudMapEntry(entry, unit = [entry]) {
  renderCloudCard([unit]);
}

function addCloudCardClose(card) {
  const close = document.createElement('button');
  close.className = 'cloud-card-close';
  close.type = 'button';
  close.setAttribute('aria-label', 'Закрыть');
  close.textContent = '×';
  close.addEventListener('click', (event) => {
    event.stopPropagation();
    closeCloudMapCard();
  });
  card.append(close);
}

function closeCloudMapCard() {
  cloudMapCardEntry = null;
  const card = $('cloudMapCard');
  if (!card) return;
  card.classList.add('hidden');
  card.textContent = '';
}

/** Сведения о дистанции в строке группы. */
function groupDetails(entry) {
  const parts = [];
  if (entry.kind === 'rogaine') {
    if (entry.checkPointCount) parts.push(`Количество КП: ${entry.checkPointCount}`);
    if (entry.maxScore) parts.push(`Макс. балл: ${entry.maxScore}`);
    if (entry.penaltyPerMinute) parts.push(`Штраф: ${entry.penaltyPerMinute} балл/мин`);
  } else {
    if (entry.lengthMeters) parts.push(`Длина: ${entry.lengthMeters} м`);
    parts.push(`Карта: ${entry.mapExt ? 'есть' : 'нет'}`);
    if (entry.checkPointCount) parts.push(`КП: ${entry.checkPointCount}`);
  }
  if (hintsAvailable({ distance: entry })) parts.push('Подсказки: есть');
  parts.push(`Участников: ${entry.participants || 0}`);
  return parts.join(' · ');
}

/** Сведения об одиночной записи: как на карточке облака в приложении. */
function detailsBlock(entry) {
  const wrap = document.createElement('div');
  wrap.className = 'cloud-details';

  if (entry.kind === 'rogaine') {
    const line = document.createElement('span');
    line.className = 'line';
    const parts = [];
    if (entry.checkPointCount) parts.push(`Количество КП: ${entry.checkPointCount}`);
    if (entry.maxScore) parts.push(`Макс. балл: ${entry.maxScore}`);
    if (entry.penaltyPerMinute) parts.push(`Штраф: ${entry.penaltyPerMinute} балл/мин`);
    line.textContent = parts.join(' · ');
    wrap.append(line);

    const row = document.createElement('span');
    row.className = 'line row-line';
    const people = document.createElement('span');
    people.textContent = `Участников: ${entry.participants || 0}`;
    const tag = document.createElement('span');
    tag.className = 'kind-tag';
    tag.textContent = 'Рогейн';
    row.append(people, tag);
    wrap.append(row);
  } else {
    const line = document.createElement('span');
    line.className = 'line';
    const parts = [];
    if (entry.lengthMeters) parts.push(`Длина: ${entry.lengthMeters} м`);
    if (entry.checkPointCount) parts.push(`КП: ${entry.checkPointCount}`);
    parts.push(`Участников: ${entry.participants || 0}`);
    line.textContent = parts.join(' · ');
    wrap.append(line);
  }
  return wrap;
}

/** «Карта: есть/нет» — в облаке строка есть всегда. */
function mapLineCloud(entry) {
  const line = document.createElement('span');
  line.className = 'line';
  line.textContent = `Карта: ${entry.mapExt ? 'есть' : 'нет'}`;
  return line;
}

function hintLineCloud() {
  return plainRow('Подсказки: есть');
}

/** Автор: значок нужного цвета и имя, у своих — «— Это Вы». */
function authorRowCloud(entry, showMode = true) {
  const row = document.createElement('div');
  row.className = 'author-row';
  if (showMode) row.append(modeIconElement(entry));

  const person = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  person.setAttribute('class', 'icon small author-icon');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', 'icons.svg#person');
  person.append(use);

  const me = readJson(STORAGE.identity, { nick: '', code: '' });
  const own = me.code && entry.ownerId && me.code === entry.ownerId;
  person.style.color = personColor(entry);

  const name = document.createElement('span');
  name.className = 'author-name';
  name.textContent = (entry.organizer || 'Автор не указан') + (own ? ' — Это Вы' : '');

  row.append(person, name);
  return row;
}

/** Скачивает одно событие: оно становится активным, но отметку не открывает. */
async function downloadEvent(entry) {
  if (!entry) return;

  // На главном помещается одно событие: пока скачанное не удалено корзиной,
  // новое не скачиваем
  const downloaded = (state.history || []).filter((item) => item.id !== entry.id);
  if (downloaded.length) {
    const message = 'Сначала удалите скачанное событие корзиной';
    setStatus(message, 'error');
    window.alert(message);
    return;
  }

  setStatus('Скачиваю событие…');
  try {
    const data = await callFunction('action=get&id=' + encodeURIComponent(entry.id));
    if (!data.distance) throw new Error('Сервис не отдал событие');

    const kind = data.kind || entry.kind || 'distance';
    const freshEntry = entryFromCloud(entry, data.distance, entry.id, kind);
    const key = 'distances/' + entry.id + (kind === 'rogaine' ? '.rogaine' : '.osport');
    const event = { id: entry.id, kind, key, distance: data.distance, entry: freshEntry };

    writeJson(STORAGE.event, event);
    writeJson(STORAGE.event + '.' + entry.id, event);
    rememberEvent(event);

    // Группа — карточка с несколькими дистанциями: в приложении они лежат
    // вместе по groupId (или по общему номеру), и на главном видны все.
    // Поэтому скачиваем не только выбранную запись, но и её соседей
    await downloadGroup(freshEntry, event);

    state.event = event;
    state.marks = loadMarks(entry.id);
    setStatus('');
    updateSendState();
    showTab('events');
  } catch (error) {
    setStatus(error.message, 'error');
  }
}

/**
 * Скачивает все дистанции одной группы.
 *
 * Правило взято из приложения: записи считаются одной группой, если у них
 * совпадает непустой groupId, а если его нет — общий номер события.
 */
async function downloadGroup(entry, downloaded) {
  let entries = cloudEntries;
  if (!entries.length) {
    const data = await callFunction('action=list&full=1&rogaine=1');
    entries = data.entries || [];
    cloudEntries = entries;
  }

  // Группа определяется ТОЛЬКО groupId. Пустой groupId — запись одиночная,
  // совпадение номеров группой не делает.
  const sameGroup = (candidate) =>
    Boolean(entry.groupId) && candidate.groupId === entry.groupId && candidate.id !== entry.id;

  const items = [{ id: entry.id, kind: downloaded.kind, entry, distance: downloaded.distance }];
  const siblings = entries.filter(sameGroup);

  for (const sibling of siblings) {
    const saved = readJson(STORAGE.event + '.' + sibling.id, null);
    if (saved && saved.distance) {
      const savedEntry = entryFromCloud(sibling, saved.distance, sibling.id, saved.kind);
      items.push({ id: sibling.id, kind: saved.kind, entry: savedEntry, distance: saved.distance });
      continue;
    }
    try {
      const data = await callFunction('action=get&id=' + encodeURIComponent(sibling.id));
      if (!data.distance) continue;
      const siblingKind = data.kind || sibling.kind || 'distance';
      const siblingEntry = entryFromCloud(sibling, data.distance, sibling.id, siblingKind);
      const key = 'distances/' + sibling.id + (siblingKind === 'rogaine' ? '.rogaine' : '.osport');
      const item = {
        id: sibling.id,
        kind: siblingKind,
        key,
        distance: data.distance,
        entry: siblingEntry,
      };
      writeJson(STORAGE.event + '.' + sibling.id, item);
      rememberEvent(item);
      items.push({ id: sibling.id, kind: siblingKind, entry: siblingEntry, distance: data.distance });
    } catch (error) {
      // Одна недоступная дистанция не должна ломать всю группу
    }
  }

  writeJson(STORAGE.group, { number: entry.number, items });
}

/** Экран группы — как в приложении: сроки, количество дистанций, автор, карта и дистанции. */
function openGroup() {
  try {
    renderGroup();
  } catch (error) {
    setStatus('Ошибка экрана группы: ' + error.message, 'error');
    return;
  }
  showTab('group');
}

function renderGroup() {
  const group = readJson(STORAGE.group, null);
  const items = (group && group.items) || [];
  if (!items.length) {
    setStatus('Группа не найдена: скачайте событие заново', 'error');
    return;
  }

  const first = items[0].entry || {};
  const firstDistance = items[0].distance || {};
  $('groupTitle').textContent = first.name || 'Группа дистанций';
  $('groupSub').textContent = '';

  const rows = $('groupRows');
  rows.textContent = '';
  if (first.startTime) {
    rows.append(detailRow(formatDate(first.startTime) + ' - ' + formatDate(first.finishTime)));
  }
  rows.append(detailRow(`Количество дистанций: ${items.length}`));
  const organizer = first.organizer || firstDistance.organizer || '';
  if (organizer) rows.append(detailRow(`Организатор: ${organizer}`));

  // Общая карта группы: пункты всех дистанций, нумерация по порядку появления
  const labels = new Map();
  let position = 0;
  items.forEach((item) => {
    const distance = item.distance || {};
    (distance.order || []).forEach((code) => {
      const numeric = Number(code);
      if (!(numeric >= 31 && numeric <= 99)) return;
      const key = String(code);
      if (!labels.has(key)) {
        position += 1;
        labels.set(key, `${position} - ${key.padStart(2, '0')}`);
      }
    });
  });

  const byCode = new Map();
  items.forEach((item) => {
    ((item.distance || {}).points || []).forEach((point) => {
      const key = String(codeOf(point));
      if (!byCode.has(key)) byCode.set(key, point);
    });
  });

  const allPoints = [];
  labels.forEach((label, code) => {
    const point = byCode.get(code);
    if (point) allPoints.push(point);
  });

  const startLat = Number(firstDistance.latitude);
  const startLon = Number(firstDistance.longitude);
  const startCode = items.some((item) => item.kind === 'rogaine') ? '01' : '1';
  const hasStart = allPoints.some((point) => startAliasCodes(firstDistance).has(String(codeOf(point))));
  if (!hasStart && Number.isFinite(startLat) && Number.isFinite(startLon) && (startLat || startLon)) {
    allPoints.unshift({ code: startCode, latitude: startLat, longitude: startLon, accuracyMeters: 0 });
  }
  items.forEach((item) => {
    ((item.distance || {}).points || []).forEach((point) => {
      const code = String(codeOf(point));
      if (isFinish(code, item.kind === 'rogaine') && !allPoints.includes(point)) allPoints.push(point);
    });
  });

  mapState.labels = labels;
  mapState.showRoute = false;
  showMapOn($('groupMap'), allPoints);

  const list = $('groupDistances');
  list.textContent = '';
  items.forEach((item, index) => {
    const distance = item.distance || {};
    const entry = item.entry || {};
    const starts = startAliasCodes(distance);
    const order = distance.order || [];
    const checkpoints = order
      .filter((code) => !starts.has(String(code)))
      .filter((code) => Number(code) >= 31 && Number(code) <= 99).length;

    const card = document.createElement('div');
    card.className = 'group-distance';

    const head = document.createElement('div');
    head.className = 'head';
    const title = document.createElement('span');
    title.className = 'title';
    title.textContent = `Дистанция ${index + 1}`;
    const mode = document.createElement('span');
    mode.className = 'mode';
    mode.textContent = String(distance.markMode || entry.markMode || '').toUpperCase() === 'QR' ? 'QR' : 'GPS';
    head.append(title, mode);

    const length = document.createElement('p');
    length.className = 'line';
    length.textContent = `Длина : ${distance.longInMeters || entry.lengthMeters || 0} м`;

    const points = document.createElement('p');
    points.className = 'line';
    points.textContent = `КП: ${checkpoints}`;

    const participants = document.createElement('p');
    participants.className = 'line';
    participants.textContent = `Участников: ${participantCount(distance.results)}`;

    card.append(head, length, points, participants);
    card.addEventListener('click', () => activateItem(item));
    list.append(card);
  });
}

/* ─────────────────────────── экран дистанции ─────────────────────────── */

function openDetail() {
  resetMapView();
  renderDetail();
  showTab('detail');
}

function detailRow(text) {
  const row = document.createElement('p');
  row.className = 'detail-row';
  row.textContent = text;
  return row;
}

function renderDetail() {
  const event = state.event;
  if (!event) {
    showTab('events');
    return;
  }

  const entry = event.entry || {};
  const distance = event.distance || {};
  $('detailTitle').textContent = distance.name || 'Событие';

  // Подпись «Дистанция N» — номер дистанции внутри группы, как в приложении
  const group = readJson(STORAGE.group, null);
  const groupItems = (group && group.items) || [];
  const indexInGroup = groupItems.findIndex((item) => item.id === event.id);

  // Принадлежность к группе — по полю groupId самого события, как в приложении
  const groupId = String((event.entry && event.entry.groupId) || '');
  const inGroup = groupId !== '';
  $('detailDelete').classList.toggle('hidden', inGroup);

  // Номер дистанции внутри группы: соседи с тем же groupId по номеру из облака
  const number = (item) => Number(item.entry && item.entry.number) || 0;
  const ordinal = inGroup
    ? groupItems
      .filter((item) => String((item.entry && item.entry.groupId) || '') === groupId)
      .sort((left, right) => number(left) - number(right))
      .findIndex((item) => item.id === event.id) + 1
    : 0;

  // Карта из облака: кнопка есть только когда карта у дистанции есть
  $('detailMapDownload').classList.toggle('hidden', !entry.mapExt);
  // Как в приложении: у одиночной дистанции и у рогейна подписи нет,
  // «Дистанция N» — только у дистанции в группе
  $('detailSub').textContent = ordinal > 0 ? `Дистанция ${ordinal}` : '';

  const rows = $('detailRows');
  rows.textContent = '';
  const organizer = entry.organizer || distance.organizer || '';
  if (organizer) rows.append(detailRow(`Организатор: ${organizer}`));
  if (entry.startTime) {
    rows.append(detailRow(formatDate(entry.startTime) + ' - ' + formatDate(entry.finishTime)));
  }

  const points = distance.points || [];
  const phone = distance.phone || entry.phone;
  if (phone) rows.append(detailRow(`Телефон: ${phone}`));

  if (event.kind === 'rogaine') {
    const counts = [];
    const rogainePoints = points.filter(
      (point) => String(codeOf(point)) !== '01' && String(codeOf(point)) !== '02'
    );
    if (rogainePoints.length) counts.push(`Количество КП: ${rogainePoints.length}`);
    if (entry.maxScore) counts.push(`Макс. балл: ${entry.maxScore}`);
    if (counts.length) rows.append(detailRow(counts.join(' · ')));
    rows.append(detailRow(entry.mapExt ? 'Карта: есть' : 'Карта: нет'));
    if (hintsAvailable({ distance })) rows.append(detailRow('Подсказки: есть'));
    if (distance.controlTimeMinutes) rows.append(detailRow(`Контр.время: ${distance.controlTimeMinutes} мин`));
    if (distance.penaltyPerMinute) rows.append(detailRow(`Штраф: ${distance.penaltyPerMinute} балл/мин`));
    if (distance.description) rows.append(detailRow(distance.description));
  } else {
    const orderCodes = distance.order || [];
    const starts = startAliasCodes(distance);
    const checkpoints = orderCodes
      .filter((code) => !starts.has(String(code)))
      .filter((code) => Number(code) >= 31 && Number(code) <= 99).length;
    rows.append(detailRow(`Количество КП: ${checkpoints}`));
    if (distance.longInMeters) rows.append(detailRow(`Дистанция: ${distance.longInMeters} м`));
    rows.append(detailRow(entry.mapExt ? 'Карта: есть' : 'Карта: нет'));
    if (hintsAvailable({ distance })) rows.append(detailRow('Подсказки: есть'));
    if (distance.description) rows.append(detailRow(distance.description));
  }

  // Отправлять можно при любых отметках: без старта будет DNS, без финиша DNF
  $('detailSend').disabled = state.marks.length === 0;

  // Что будет при повторной отправке: подсказка про правило автора
  const sendPolicy = String(distance.resubmit || 'update');
  const sendHintText = (RESUBMIT_TEXTS.hint[sendPolicy] || RESUBMIT_TEXTS.hint.update);
  let sendHint = $('detailSendHint');
  if (!sendHint) {
    sendHint = document.createElement('p');
    sendHint.id = 'detailSendHint';
    sendHint.className = 'meta';
    $('detailSend').before(sendHint);
  }
  sendHint.textContent = sendHintText;

  // Активна ли эта дистанция: кнопка «Активировать» / «Деактивировать»
  const active = state.activeId === event.id;
  const activateButton = $('detailActivate');
  activateButton.textContent = active ? 'Деактивировать' : 'Активировать';
  activateButton.className = 'button' + (active ? ' outlined' : '');

  // Трек: только GPS, активная дистанция и время после старта
  const gps = String(distance.markMode || entry.markMode || 'GPS').toUpperCase() === 'GPS';
  const trackAllowed = distance.trackAllowed !== false;
  const canTrack = active && gps && trackAllowed && !state.trackLocked &&
    Date.now() > Number(entry.startTime || 0);
  $('detailTrack').classList.toggle('hidden', !canTrack);
  $('detailTrackHint').classList.toggle('hidden', !canTrack);

  // В файле дистанции старта часто нет: он лежит в координатах события.
  // Добавляем его как точку карты, иначе треугольника не видно
  // Точки карты — только те, что есть в маршруте, плюс старт из координат
  // события. Точка, совпавшая со стартом, не рисуется: это тот же старт
  const startCode = event.kind === 'rogaine' ? '01' : '1';
  const startLat = Number(distance.latitude);
  const startLon = Number(distance.longitude);
  const orderCodes = distance.order || [];
  const byCode = new Map(points.map((point) => [String(codeOf(point)), point]));

  let mapPoints;
  if (event.kind === 'rogaine') {
    // У рогейна порядка пунктов нет: на карте показываем ВСЕ пункты
    mapPoints = points.filter(
      (point) => Number.isFinite(point.latitude) && Number.isFinite(point.longitude)
    );
    mapState.showRoute = false;
  } else {
    mapPoints = orderCodes
      .map((code) => byCode.get(String(code)))
      .filter((point) => point && Number.isFinite(point.latitude) && Number.isFinite(point.longitude));
  }

  const startPoint = byCode.get(startCode);
  const hasStart = Boolean(startPoint);
  const startLocation = startPoint
    ? { latitude: startPoint.latitude, longitude: startPoint.longitude }
    : (Number.isFinite(startLat) && Number.isFinite(startLon) && (startLat || startLon)
      ? { latitude: startLat, longitude: startLon }
      : null);

  const near = (a, b) => a && b && distanceMeters(a.latitude, a.longitude, b.latitude, b.longitude) < 3;
  mapPoints = mapPoints.filter((point) => String(codeOf(point)) === startCode
    || !near(point, startLocation));

  if (!hasStart && startLocation) {
    mapPoints = [{ code: startCode, ...startLocation, accuracyMeters: 0 }, ...mapPoints];
  }

  showMap(mapPoints);
  renderProtocol(distance);
  updateSendState();
}

/** Активация дистанции — кнопка «Активировать», как в приложении. */
function activateDistance() {
  if (!state.event) return;
  const entry = state.event.entry || {};
  const distance = state.event.distance || {};

  // Одна активная дистанция на оба вида спорта: как anotherDistanceActive в приложении
  if (state.activeId && state.activeId !== state.event.id) {
    setStatus('Сначала деактивируйте активную дистанцию', 'error');
    return;
  }

  // Как в приложении: без профиля участник начать не может. Только подсказка,
  // экран не меняем — человек остаётся там, где нажимал
  const who = identity();
  if (!who.nick || who.code.length < 6) {
    setStatus('Сначала войдите в профиль (вкладка «Профиль»)', 'error');
    return;
  }

  // Срок проведения общий для всех: до начала и после окончания не активируем
  const periodBlock = markingPeriodBlock({
    startTime: entry.startTime || distance.startTime || 0,
    finishTime: entry.finishTime || distance.finishTime || 0,
  });
  if (periodBlock) {
    showPeriodWarning(periodBlock.before, periodBlock.time);
    return;
  }

  // Правило как в приложении (domain/CheckpointCoverage.kt):
  // GPS — координаты нужны ВСЕМ пунктам; QR — только старту, номера пунктов
  // читаются с табличек, и координаты остальных для прохождения не нужны
  const points = distance.points || [];
  let missing;
  if (qrMode()) {
    const starts = startAliasCodes(distance);
    const startPoint = points.find((point) => starts.has(String(codeOf(point))));
    if (startPoint) {
      missing = !Number.isFinite(startPoint.latitude) || !Number.isFinite(startPoint.longitude);
    } else {
      // Старта нет отдельной точкой — берём координаты самого события
      const lat = Number(distance.latitude);
      const lon = Number(distance.longitude);
      missing = !Number.isFinite(lat) || !Number.isFinite(lon) || (!lat && !lon);
    }
    if (missing) {
      setStatus('Не указаны координаты старта: без них дистанцию не начать', 'error');
      return;
    }
  } else {
    missing = points.some(
      (point) => !Number.isFinite(point.latitude) || !Number.isFinite(point.longitude)
    );
  }
  if (missing) {
    setStatus('Не все координаты указаны: такую дистанцию нельзя загрузить для прохождения', 'error');
    return;
  }

  state.activeId = state.event.id;
  writeJson(STORAGE.active, state.event.id);
  state.trackLocked = false;
  state.marks = loadMarks(state.event.id);
  updateSendState();
  renderDetail();
  setStatus('Теперь Вы можете производить отметку на этой дистанции', 'good');
}

/** Деактивация: отметки стираются, дистанция перестаёт быть активной. */
function deactivateDistance() {
  resetCompass();
  stopWatch();
  stopQrScanner();
  const eventId = state.event && state.event.id;
  state.activeId = null;
  try {
    localStorage.removeItem(STORAGE.active);
  } catch (error) {
    // приватный режим — просто не сохраняем
  }

  // Деактивация стирает отметки этой дистанции
  if (eventId) {
    clearHintTarget(eventId);
    try {
      localStorage.removeItem(marksKey(eventId));
    } catch (error) {
      // ничего страшного
    }
  }
  state.marks = [];
  state.trackLocked = false;

  // Остаёмся на этом же экране: дистанция просто перестаёт быть активной
  renderDetail();
  setStatus('Дистанция выгружена, отметки не производятся');
}

/** Выход из профиля — как signOut в AppViewModel: отметки и активность снимаются. */
function signOut() {
  const eventId = state.activeId || (state.event && state.event.id);
  stopWatch();
  stopQrScanner();

  // Отметки загруженной дистанции стираются вместе с профилем
  if (eventId) {
    try {
      localStorage.removeItem(marksKey(eventId));
      localStorage.removeItem(STORAGE.event);
      localStorage.removeItem(STORAGE.event + '.' + eventId);
    } catch (error) {
      // приватный режим
    }
  }

  state.activeId = null;
  try {
    localStorage.removeItem(STORAGE.active);
  } catch (error) {
    // приватный режим
  }

  state.event = null;
  state.marks = [];

  // Профиль очищается: гость может снова задать ник и код
  try {
    localStorage.removeItem(STORAGE.identity);
  } catch (error) {
    // приватный режим
  }

  renderProfileState();
  setStatus('Вы вышли из профиля');
}

/** Скачивает карту дистанции из облака — как downloadMap в приложении. */
async function downloadCloudMap() {
  if (!state.event) return;

  try {
    // Расширение спрашиваем у облака: карту могли заменить на другую
    const answer = await callFunction('action=mapinfo&id=' + encodeURIComponent(state.event.id));
    const ext = String((answer && answer.ext) || '');

    if (!ext) {
      setStatus('Карты в облаке нет', 'error');
      return;
    }

    // Файл лежит в хранилище: maps/<id>.<ext>. Открываем его браузером:
    // скачать в «Загрузки» нельзя — хранилище не разрешает чтение из браузера
    const url = `${CONFIG.mapBucketUrl}/maps/${encodeURIComponent(state.event.id)}.${ext}`;
    setStatus('Открываю карту…');
    window.open(url, '_blank');
  } catch (error) {
    setStatus('Не удалось скачать карту. Попробуйте позже.', 'error');
  }
}

/* ─────────────────────────── вход через ВК ─────────────────────────── */

/** Идентификатор Web-приложения ВК (создано в кабинете VK ID). */
const VK_APP_ID = 54866229;

/**
 * Адрес возврата — ОДНА константа, а не location.pathname.
 *
 * ВК сверяет redirect_uri с «Доверенным Redirect URL» в кабинете посимвольно.
 * Страница открывается то как «…/OSportMobileLite/», то как
 * «…/OSportMobileLite/index.html» — при вычислении на ходу адрес менялся,
 * и виджет отвечал ошибкой. Константа убирает эту разницу.
 */
const VK_REDIRECT_URL = 'https://sergeievsujkov.github.io/OSportMobileLite/';

/** Сборка SDK: сначала наша копия из репозитория, CDN — запасные. */
const VK_SDK_URLS = [
  'vkid-sdk.js',
  'https://unpkg.com/@vkid/sdk@3.0.0/dist-sdk/umd/index.js',
];

let vkOneTapRendered = false;

/** Код профиля из VK ID — правило VkProfileCode в приложении, менять нельзя. */
function vkProfileCode(vkId) {
  const digits = String(vkId);
  if (!/^\d+$/.test(digits) || digits.length > 12) return '';
  const padded = digits.padStart(12, '0');
  const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let code = '';
  for (let index = 0; index < padded.length; index++) {
    code += alphabet[Number(padded[index]) + 10 + index];
  }
  return code;
}

/** Подгружает SDK по требованию: офлайн вход невозможен. */
function loadVkSdk() {
  const ready = () => window.VKIDSDK || window.VKID || null;
  if (ready()) return Promise.resolve(ready());

  const trySource = (url) => new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = url;
    script.async = true;
    script.onload = () => (ready() ? resolve(ready()) : reject(new Error('SDK не загрузился')));
    script.onerror = () => reject(new Error('SDK не загрузился'));
    document.head.append(script);
  });

  return VK_SDK_URLS.reduce(
    (chain, url) => chain.catch(() => trySource(url)),
    Promise.reject(new Error('SDK не загрузился'))
  );
}

/** Запомнить ник для профиля ВК: при следующем входе он подставится снова. */
function rememberVkNick(vkId, nick) {
  if (!vkId || !nick) return;
  const names = readJson(STORAGE.vkNames, {});
  names[String(vkId)] = nick;
  writeJson(STORAGE.vkNames, names);
}

/** Прежний ник этого профиля ВК на устройстве, если он был задан. */
function knownVkNick(vkId) {
  const names = readJson(STORAGE.vkNames, {});
  return String(names[String(vkId)] || '').trim();
}

/** Сохраняет профиль, полученный от ВК: ник, код профиля из VK ID и фото. */
function saveVkProfile(user) {
  const vkId = Number(user.user_id || user.id || 0);
  const code = vkProfileCode(vkId);
  if (!code) throw new Error('ВК не вернул идентификатор пользователя');

  // Свой прежний ник важнее имени из ВК: человек уже выбрал, как подписываться
  const fromVk = [user.first_name, user.last_name].filter(Boolean).join(' ').trim();
  const nick = knownVkNick(vkId) || fromVk || ('ВК ' + vkId);
  rememberVkNick(vkId, nick);

  writeJson(STORAGE.identity, {
    nick,
    code,
    vkId,
    photo: user.avatar || user.photo_200 || '',
  });

  vkOneTapRendered = false;
  renderProfileState();
  setStatus('Вход выполнен', 'good');
}

/**
 * Кнопка входа ВК — виджет One Tap в режиме Callback, как в примере VK:
 * страница никуда не уходит, код приходит в событии и меняется на токен.
 */
async function renderVkOneTap() {
  const me = identity();
  const signedIn = Boolean(me.nick) && me.code.length >= 6;

  if (signedIn || vkOneTapRendered) return;

  try {
    const VKID = await loadVkSdk();

    VKID.Config.init({
      app: VK_APP_ID,
      redirectUrl: VK_REDIRECT_URL,
      responseMode: VKID.ConfigResponseMode.Callback,
      source: VKID.ConfigSource.LOWCODE,
      scope: '',
    });

    const oneTap = new VKID.OneTap();
    oneTap
      .render({ container: $('vkOneTap'), showAlternativeLogin: true })
      .on(VKID.WidgetEvents.ERROR, (error) => {
        // Показываем всё, что пришло: по коду видно, чья это ошибка — ВК или сети
        console.error('VK ID widget error', error);
        let detail = '';
        try {
          detail = error && (error.error_description || error.error_text
            || error.message || error.code || JSON.stringify(error));
        } catch (ignored) {
          detail = '';
        }
        setStatus('ВК: ' + (detail || 'ошибка виджета'), 'error');
      })
      .on(VKID.OneTapInternalEvents.LOGIN_SUCCESS, async (payload) => {
        try {
          const tokens = await VKID.Auth.exchangeCode(payload.code, payload.device_id);
          const info = await VKID.Auth.userInfo(tokens.access_token);
          saveVkProfile((info && info.user) || {});
        } catch (error) {
          setStatus('Не удалось войти через ВК: ' + error.message, 'error');
        }
      });

    vkOneTapRendered = true;
  } catch (error) {
    setStatus('Не удалось загрузить ВК: ' + error.message, 'error');
  }
}

/**
 * Возврат из ВК редиректом: страница открылась с ?code=…
 *
 * Так бывает, когда вход начали в приложении, а подтверждение прошло в браузере:
 * результат приходит параметрами адреса. Меняем код на профиль и убираем
 * параметры из адреса, чтобы повторная загрузка ничего не делала.
 */
async function handleVkRedirectReturn() {
  const params = new URLSearchParams(location.search);
  const code = params.get('code');
  if (!code) return;
  const deviceId = params.get('device_id') || '';

  try {
    const VKID = await loadVkSdk();
    VKID.Config.init({
      app: VK_APP_ID,
      redirectUrl: VK_REDIRECT_URL,
      responseMode: VKID.ConfigResponseMode.Callback,
      source: VKID.ConfigSource.LOWCODE,
      scope: '',
    });
    const tokens = await VKID.Auth.exchangeCode(code, deviceId);
    const info = await VKID.Auth.userInfo(tokens.access_token);
    saveVkProfile((info && info.user) || {});
    setStatus('Вход выполнен', 'good');
    history.replaceState({}, '', location.pathname);
  } catch (error) {
    setStatus('Не удалось войти через ВК: ' + error.message, 'error');
  }
}

/**
 * Возврат в приложение после входа в другой вкладке.
 *
 * Профиль хранится в общем хранилище сайта, поэтому достаточно перечитать его
 * при появлении окна: приложение сразу покажет вход, хотя он был в браузере.
 */
function refreshIdentityFromStorage() {
  renderProfileState();
  renderHome();
  if (state.event) renderDetail();
}

/** Показывает блок профиля по состоянию: гость или вошедший. */
function renderProfileState() {
  const me = identity();
  const signedIn = Boolean(me.nick) && me.code.length >= 6;

  $('profileGuest').classList.toggle('hidden', signedIn);
  $('profileSigned').classList.toggle('hidden', !signedIn);

  if (!signedIn) return;

  const data = readJson(STORAGE.identity, {});
  $('profileNick').textContent = me.nick;

  const photo = data.photo || '';
  $('profilePhoto').classList.toggle('hidden', !photo);
  $('profilePhotoStub').classList.toggle('hidden', Boolean(photo));
  if (photo) $('profilePhoto').src = photo;
}

/** Совместимость: прежнее имя функции. */
function updateProfileButtons() {
  renderProfileState();
}

/** Окно «Изменить ник»: код профиля остаётся прежним. */
function openNickDialog() {
  const me = identity();

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';

  const modal = document.createElement('div');
  modal.className = 'modal';

  const title = document.createElement('h2');
  title.textContent = 'Изменить ник';

  const hint = document.createElement('p');
  hint.textContent = 'Ник виден в протоколе и на карточках событий. Код профиля не меняется.';

  const input = document.createElement('input');
  input.className = 'input';
  input.type = 'text';
  input.maxLength = 20;
  input.value = me.nick;

  const actions = document.createElement('div');
  actions.className = 'modal-actions';

  const save = document.createElement('button');
  save.className = 'button';
  save.textContent = 'Сохранить';
  save.addEventListener('click', () => {
    const nick = input.value.trim();
    if (nick.length < 3) {
      setStatus('Ник короче трёх знаков', 'error');
      return;
    }
    const data = readJson(STORAGE.identity, {});
    writeJson(STORAGE.identity, { ...data, nick });
    if (data.vkId) rememberVkNick(data.vkId, nick);
    overlay.remove();
    renderProfileState();
    setStatus('Ник изменён', 'good');
  });

  const cancel = document.createElement('button');
  cancel.className = 'button text';
  cancel.textContent = 'Отмена';
  cancel.addEventListener('click', () => overlay.remove());

  actions.append(save, cancel);
  modal.append(title, hint, input, actions);
  overlay.append(modal);
  document.body.append(overlay);
  input.focus();
}

/** Окно «Выйти из профиля?» — как в приложении. */
function openSignOutDialog() {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';

  const modal = document.createElement('div');
  modal.className = 'modal';

  const title = document.createElement('h2');
  title.textContent = 'Выйти из профиля?';

  const hint = document.createElement('p');
  hint.textContent = 'Вы точно хотите выйти? Отметки удалятся.';

  const actions = document.createElement('div');
  actions.className = 'modal-actions';

  const confirm = document.createElement('button');
  confirm.className = 'button';
  confirm.textContent = 'Выйти';
  confirm.addEventListener('click', () => {
    overlay.remove();
    signOut();
  });

  const cancel = document.createElement('button');
  cancel.className = 'button text';
  cancel.textContent = 'Отмена';
  cancel.addEventListener('click', () => overlay.remove());

  actions.append(confirm, cancel);
  modal.append(title, hint, actions);
  overlay.append(modal);
  document.body.append(overlay);
}

/** Окно «Удалить событие?» — как в приложении. */
function openDeleteDialog(eventId) {
  const name = ($('detailTitle') && $('detailTitle').textContent) || 'Событие';
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';

  const modal = document.createElement('div');
  modal.className = 'modal';

  const title = document.createElement('h2');
  title.textContent = 'Удалить событие?';

  const hint = document.createElement('p');
  hint.textContent = `Дистанция «${name}» будет удалена с устройства вместе со своими отметками и результатами. `
    + 'Вы можете снова загрузить её из облака.';

  const actions = document.createElement('div');
  actions.className = 'modal-actions';

  const confirm = document.createElement('button');
  confirm.className = 'button';
  confirm.textContent = 'Удалить';
  confirm.addEventListener('click', () => {
    overlay.remove();
    deleteEvent(eventId);
  });

  const cancel = document.createElement('button');
  cancel.className = 'button text';
  cancel.textContent = 'Отмена';
  cancel.addEventListener('click', () => overlay.remove());

  actions.append(confirm, cancel);
  modal.append(title, hint, actions);
  overlay.append(modal);
  document.body.append(overlay);
}

/** Окно «Удалить событие?» для группы. */
function openGroupDeleteDialog(groupId) {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';

  const modal = document.createElement('div');
  modal.className = 'modal';

  const title = document.createElement('h2');
  title.textContent = 'Удалить группу?';

  const hint = document.createElement('p');
  hint.textContent = 'Все дистанции группы, их пункты и результаты будут удалены с устройства';

  const actions = document.createElement('div');
  actions.className = 'modal-actions';

  const confirm = document.createElement('button');
  confirm.className = 'button';
  confirm.textContent = 'Удалить';
  confirm.addEventListener('click', () => {
    overlay.remove();
    deleteGroup(groupId);
  });

  const cancel = document.createElement('button');
  cancel.className = 'button text';
  cancel.textContent = 'Отмена';
  cancel.addEventListener('click', () => overlay.remove());

  actions.append(confirm, cancel);
  modal.append(title, hint, actions);
  overlay.append(modal);
  document.body.append(overlay);
}

/** Удаляет всю группу: каждую дистанцию и её отметки. */
function deleteGroup(groupId) {
  resetCompass();
  const group = readJson(STORAGE.group, null);
  const groupItems = (group && group.items) || [];

  // Признак группы мог не сохраниться — тогда удаляем всю сохранённую группу,
  // иначе на главном остаётся одна из её дистанций
  const members = groupId
    ? groupItems.filter((item) => (item.groupId || '') === groupId)
    : groupItems;
  const ids = (members.length ? members : groupItems).map((item) => item.id);

  stopWatch();
  stopQrScanner();

  ids.forEach((id) => {
    try {
      localStorage.removeItem(marksKey(id));
      localStorage.removeItem(STORAGE.event + '.' + id);
    } catch (error) {
      // приватный режим
    }
  });

  state.history = (state.history || []).filter((item) => !ids.includes(item.id));
  saveHistory();

  if (state.activeId && ids.includes(state.activeId)) {
    state.activeId = null;
    try {
      localStorage.removeItem(STORAGE.active);
    } catch (error) {
      // приватный режим
    }
  }

  // Убираем сохранённое событие, даже если открыто было другое
  const storedEvent = readJson(STORAGE.event, null);
  if (storedEvent && ids.includes(storedEvent.id)) {
    try {
      localStorage.removeItem(STORAGE.event);
    } catch (error) {
      // приватный режим
    }
    if (state.event && state.event.id === storedEvent.id) state.event = null;
  }
  if (state.event && ids.includes(state.event.id)) {
    state.event = null;
    state.marks = [];
  }

  try {
    localStorage.removeItem(STORAGE.group);
  } catch (error) {
    // приватный режим
  }

  renderHome();
  showTab('events');
  setStatus('Событие удалено');
}

/** Удаляет событие с устройства: запись, отметки, активность и группу. */
function deleteEvent(eventId) {
  // Группа удаляется только целиком: отдельную дистанцию из неё не убираем
  const event = readJson(STORAGE.event + '.' + eventId, null)
    || (state.event && state.event.id === eventId ? state.event : null);
  const groupId = String((event && event.entry && event.entry.groupId) || '');
  if (groupId) {
    deleteGroup(groupId);
    return;
  }

  resetCompass();
  stopWatch();
  stopQrScanner();

  const storedEvent = readJson(STORAGE.event, null);
  if (storedEvent && storedEvent.id === eventId) {
    try {
      localStorage.removeItem(STORAGE.event);
    } catch (error) {
      // приватный режим
    }
  }

  clearHintTarget(eventId);
  try {
    localStorage.removeItem(marksKey(eventId));
    localStorage.removeItem(STORAGE.event + '.' + eventId);
  } catch (error) {
    // приватный режим
  }

  state.history = (state.history || []).filter((item) => item.id !== eventId);
  saveHistory();

  if (state.activeId === eventId) {
    state.activeId = null;
    try {
      localStorage.removeItem(STORAGE.active);
    } catch (error) {
      // приватный режим
    }
  }

  if (state.event && state.event.id === eventId) {
    state.event = null;
    state.marks = [];
    try {
      localStorage.removeItem(STORAGE.event);
    } catch (error) {
      // приватный режим
    }
  }

  const group = readJson(STORAGE.group, null);
  if (group && (group.items || []).some((item) => item.id === eventId)) {
    localStorage.removeItem(STORAGE.group);
  }

  renderHome();
  showTab('events');
  setStatus('Событие удалено');
}

/** Окно подтверждения деактивации — как UnloadDialog в приложении. */
function openDeactivateDialog() {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';

  const modal = document.createElement('div');
  modal.className = 'modal';

  const title = document.createElement('h2');
  title.textContent = 'Деактивировать дистанцию?';

  const hint = document.createElement('p');
  hint.textContent = 'Отметиться по ней больше нельзя, пока не загрузите её снова. ВАШИ ОТМЕТКИ БУДУТ ОЧИЩЕНЫ.';

  const warning = document.createElement('p');
  warning.textContent = 'Если Вы не отправили результат прохождения дистанции, то он будет удалён с устройства.';

  const actions = document.createElement('div');
  actions.className = 'modal-actions';

  // «Отправить отметки» — сначала отправка, потом деактивация
  const sendAndExit = document.createElement('button');
  sendAndExit.className = 'button';
  sendAndExit.textContent = 'Отправить отметки';
  sendAndExit.addEventListener('click', async () => {
    overlay.remove();

    // Без отметок отправлять нечего: деактивируем и говорим об этом
    if (!state.marks.length) {
      deactivateDistance();
      setStatus('Отметок нет: по этой дистанции ничего не отмечено, отправлять нечего.', 'error');
      return;
    }

    // Отметки не от этой дистанции: спрашиваем отдельно
    if (!marksMatchDistance()) {
      openMismatchDialog();
      return;
    }

    await sendResult();
    deactivateDistance();
  });

  const exit = document.createElement('button');
  exit.className = 'button outlined';
  exit.textContent = 'Не отправлять отметки и деактивировать';
  exit.addEventListener('click', () => {
    overlay.remove();
    deactivateDistance();
  });

  const cancel = document.createElement('button');
  cancel.className = 'button text';
  cancel.textContent = 'Отмена';
  cancel.addEventListener('click', () => overlay.remove());

  actions.append(sendAndExit, exit, cancel);
  modal.append(title, hint, warning, actions);
  overlay.append(modal);
  document.body.append(overlay);
}

/** Подходят ли отметки этой дистанции: коды из маршрута, старт или финиш. */
function marksMatchDistance() {
  const distance = (state.event && state.event.distance) || {};
  const rogaine = rogaineMode();
  const starts = startAliasCodes(distance);
  // Проверяем по пунктам самой дистанции, а не только по порядку: у рогейна
  // порядка нет, а у соседней дистанции коды могут совпасть
  const allowed = new Set((distance.points || []).map((point) => String(codeOf(point))));
  (distance.order || []).forEach((code) => allowed.add(String(code)));
  starts.forEach((code) => allowed.add(code));

  const finishCode = rogaine ? '02' : '2';
  allowed.add(finishCode);

  return state.marks.length > 0 && state.marks.every((mark) => allowed.has(String(mark.code)));
}

/** «Отметки не от этой дистанции?» — как в приложении. */
function openMismatchDialog() {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';

  const modal = document.createElement('div');
  modal.className = 'modal';

  const title = document.createElement('h2');
  title.textContent = 'Отметки не от этой дистанции?';

  const hint = document.createElement('p');
  hint.textContent = 'Отметки не соответствуют этой дистанции. Отправлять их нельзя. Отменить деактивацию или всё равно деактивировать?';

  const actions = document.createElement('div');
  actions.className = 'modal-actions';

  const confirm = document.createElement('button');
  confirm.className = 'button';
  confirm.textContent = 'Всё равно деактивировать';
  confirm.addEventListener('click', () => {
    overlay.remove();
    deactivateDistance();
  });

  const cancel = document.createElement('button');
  cancel.className = 'button text';
  cancel.textContent = 'Отменить деактивацию';
  cancel.addEventListener('click', () => overlay.remove());

  actions.append(confirm, cancel);
  modal.append(title, hint, actions);
  overlay.append(modal);
  document.body.append(overlay);
}

/** Открывает прогресс по своим отметкам с устройства. */
function openMyProgress() {
  sanitizeMarks();
  // Отметок нет — открывать нечего: говорим об этом, как приложение
  if (!state.marks.length) {
    setStatus('Отметок нет: по этой дистанции ничего не отмечено', 'error');
    return;
  }

  const me = readJson(STORAGE.identity, { nick: '', code: '' });
  const start = state.marks.find((mark) => mark.start);
  const finish = state.marks.find((mark) => mark.finish);
  const points = rogaineMode() ? rogainePoints(state.marks) : 0;

  const row = {
    userId: me.code || 'me',
    nick: me.nick || 'Мои отметки',
    startTime: start ? start.time : 0,
    finishTime: finish ? finish.time : 0,
    elapsed: start && finish ? finish.time - start.time : 0,
    score: points,
    penalty: 0,
    total: points,
    status: start && finish ? 'OK' : 'DNF',
    marks: state.marks,
    place: null,
  };
  // «Отметки на устройстве»: своё правило показа — только дистанция, ник
  // и отметки, без времени, результата и места
  openParticipant(row, rogaineMode(), false);
}

/**
 * Карта пунктов — как в приложении.
 *
 * Тайлы OpenStreetMap или OpenTopoMap, красная линия маршрута, значки:
 * старт — треугольник, финиш — двойная окружность, контрольный пункт —
 * окружность с номером справа (номер с белой обводкой). Кнопки «слои» и
 * «на весь экран», подпись источника слева сверху, координаты под картой.
 */
const MAP_KINDS = [
  {
    id: 'osm',
    urls: ['https://tile.openstreetmap.org/'],
    attribution: 'В© OpenStreetMap contributors',
    maxZoom: 19,
  },
  {
    id: 'topo',
    urls: ['https://a.tile.opentopomap.org/', 'https://b.tile.opentopomap.org/', 'https://c.tile.opentopomap.org/'],
    attribution: 'Kartendaten: В© OpenStreetMap-Mitwirkende, SRTM | Kartendarstellung: В© OpenTopoMap (CC-BY-SA)',
    maxZoom: 17,
  },
];

const mapState = {
  kind: 0,
  fullscreen: false,
  points: [],
  zoom: null,      // null — подобрать по границам при первом показе
  center: null,    // { latitude, longitude }
  labels: null,    // подписи пунктов для группы: код → «1 - 31»
  showRoute: true, // у группы линия маршрута не рисуется
  routeCodes: null, // порядок линии на сплите участника; null — order дистанции
  box: null,       // контейнер карты, которую сейчас показываем
  coords: null,    // подпись координат внутри карты (у группы её нет)
  // Компас: поворот карты по курсу телефона
  compass: false,
  compassLoaded: false,
  compassHeading: 0,
  compassSeen: false,
  compassAbsolute: false,
  compassTimer: null,
  compassListening: false,
  cloudEntries: null,
  rotation: 0,
  layerScale: 1,
  layerTx: 0,
  layerTy: 0,
};

function currentMapKind() {
  return MAP_KINDS[mapState.kind % MAP_KINDS.length];
}

function resetMapView() {
  mapState.zoom = null;
  mapState.center = null;
  mapState.labels = null;
  mapState.showRoute = true;
}

/** Показывает карту группы в её контейнере: подписи заданы, линия не рисуется. */
function showMapOn(box, points, options = {}) {
  // Встроенная карта всегда севером вверх: компас — только на полноэкранной.
  mapState.fullscreen = false;
  stopCompass();
  mapState.points = (points || []).filter(
    (point) => Number.isFinite(point.latitude) && Number.isFinite(point.longitude)
  );
  mapState.routeCodes = options.routeCodes || null;
  mapState.labels = options.labels || null;
  mapState.cloudEntries = options.cloudEntries || null;
  if (options.showRoute !== undefined) mapState.showRoute = options.showRoute;
  mapState.zoom = null;
  mapState.center = null;

  box.classList.toggle('hidden', mapState.points.length === 0);
  if (!mapState.points.length) return;

  box.textContent = '';
  box.classList.remove('fullscreen');
  mapState.box = box;
  mapState.coords = null;
  drawMap(box);
  addMapChrome(box);
  bindMapGestures(box);
}

function showMap(points) {
  // Обычная карта события — без поворота; компас только в полноэкранном режиме.
  mapState.fullscreen = false;
  mapState.cloudEntries = null;
  stopCompass();
  const current = state.event;
  const distance = (current && current.distance) || {};
  const routeVisible = distance.routeVisible !== false;

  const all = (points || []).filter(
    (point) => Number.isFinite(point.latitude) && Number.isFinite(point.longitude)
  );

  // Как в приложении: при скрытом маршруте на карте остаётся только старт
  let visible = all;
  if (!routeVisible) {
    const start = all.find((point) => isStart(String(codeOf(point)), rogaineMode()));
    const fallback = (Number(distance.latitude) || Number(distance.longitude))
      ? [{ latitude: Number(distance.latitude), longitude: Number(distance.longitude) }]
      : [];
    visible = start ? [start] : fallback;
  }

  mapState.points = visible;
  mapState.routeCodes = null;

  const box = $('detailMap');
  box.textContent = '';
  if (!mapState.points.length) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  box.classList.toggle('fullscreen', mapState.fullscreen);

  drawMap(box);

  addMapChrome(box);

  const lat = mapState.points.reduce((sum, point) => sum + point.latitude, 0) / mapState.points.length;
  const lon = mapState.points.reduce((sum, point) => sum + point.longitude, 0) / mapState.points.length;
  const coords = document.createElement('span');
  coords.className = 'map-coords';
  coords.textContent =
    `Широта ${lat.toFixed(5).replace('.', ',')} · Долгота ${lon.toFixed(5).replace('.', ',')}`;
  box.append(coords);

  // Карта запоминает контейнер и координаты: по ним перерисовывается при жестах
  mapState.box = box;
  mapState.coords = coords.textContent;

  // Жесты: щипок — масштаб, перетаскивание — сдвиг карты
  bindMapGestures(box);
}

/** Рисует тайлы, линию маршрута и значки пунктов. */
/** Азимут от точки к точке: 0 — север, дальше по часовой стрелке. */
function bearingDegrees(fromLat, fromLon, toLat, toLon) {
  const rad = (value) => (value * Math.PI) / 180;
  const fromLatRad = rad(fromLat);
  const toLatRad = rad(toLat);
  const deltaLon = rad(toLon - fromLon);
  const y = Math.sin(deltaLon) * Math.cos(toLatRad);
  const x = Math.cos(fromLatRad) * Math.sin(toLatRad)
    - Math.sin(fromLatRad) * Math.cos(toLatRad) * Math.cos(deltaLon);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

const MAP_COMPASS_KEY = 'osport.lite.mapcompass';

function loadCompassPreference() {
  if (mapState.compassLoaded) return;
  try {
    mapState.compass = localStorage.getItem(MAP_COMPASS_KEY) === '1';
  } catch (error) {
    mapState.compass = false;
  }
  mapState.compassLoaded = true;
}

function saveCompassPreference() {
  try {
    localStorage.setItem(MAP_COMPASS_KEY, mapState.compass ? '1' : '0');
  } catch (error) {
    // Приватный режим может запретить запись
  }
}

function applyMapLayerTransform() {
  const layer = mapState.box && mapState.box.querySelector('.map-layer');
  if (!layer) return;
  layer.style.transform =
    `translate(${mapState.layerTx}px, ${mapState.layerTy}px) ` +
    `scale(${mapState.layerScale}) rotate(${mapState.rotation}deg)`;
}

function onDeviceOrientation(event, absolute) {
  // Абсолютный датчик предпочтительнее: обычный на Android может отдавать
  // относительный угол и давать рывки.
  if (absolute) mapState.compassAbsolute = true;
  else if (mapState.compassAbsolute) return;

  let heading = null;
  if (typeof event.webkitCompassHeading === 'number') {
    heading = event.webkitCompassHeading;
  } else if (typeof event.alpha === 'number') {
    heading = 360 - event.alpha;
  }
  if (!Number.isFinite(heading)) return;
  heading = (heading + 360) % 360;

  if (!mapState.compassSeen) {
    mapState.compassHeading = heading;
    mapState.compassSeen = true;
  } else {
    const delta = ((heading - mapState.compassHeading + 540) % 360) - 180;
    mapState.compassHeading =
      (mapState.compassHeading + delta * 0.12 + 360) % 360;
  }
}

const onCompassAbsolute = (event) => onDeviceOrientation(event, true);
const onCompassRelative = (event) => onDeviceOrientation(event, false);

function compassFrame() {
  if (!mapState.compass) return;
  const target = (360 - mapState.compassHeading) % 360;
  const current = mapState.rotation;
  const delta = ((target - current + 540) % 360) - 180;
  if (Math.abs(delta) > 0.05) {
    mapState.rotation = (current + delta * 0.14 + 360) % 360;
    applyMapLayerTransform();
  }
  mapState.compassTimer = requestAnimationFrame(compassFrame);
}

function startCompass() {
  if (mapState.compassListening) return;
  mapState.compassListening = true;
  mapState.compassSeen = false;
  mapState.compassAbsolute = false;
  window.addEventListener('deviceorientationabsolute', onCompassAbsolute, true);
  window.addEventListener('deviceorientation', onCompassRelative, true);
  if (mapState.compassTimer) cancelAnimationFrame(mapState.compassTimer);
  mapState.compassTimer = requestAnimationFrame(compassFrame);
}

function stopCompass() {
  mapState.compassListening = false;
  window.removeEventListener('deviceorientationabsolute', onCompassAbsolute, true);
  window.removeEventListener('deviceorientation', onCompassRelative, true);
  if (mapState.compassTimer) {
    cancelAnimationFrame(mapState.compassTimer);
    mapState.compassTimer = null;
  }
  mapState.rotation = 0;
  applyMapLayerTransform();
}

function resetCompass() {
  mapState.compass = false;
  saveCompassPreference();
  stopCompass();
}

async function toggleCompass() {
  if (!mapState.compass) {
    if (typeof DeviceOrientationEvent !== 'undefined' &&
        typeof DeviceOrientationEvent.requestPermission === 'function') {
      try {
        const permission = await DeviceOrientationEvent.requestPermission();
        if (permission !== 'granted') {
          setStatus('Нет доступа к компасу', 'error');
          return;
        }
      } catch (error) {
        setStatus('Нет доступа к компасу', 'error');
        return;
      }
    }
    mapState.compass = true;
    saveCompassPreference();
    startCompass();
  } else {
    mapState.compass = false;
    saveCompassPreference();
    stopCompass();
  }
  redrawMap();
}

/** Значки карты: название подложки и кнопки «слои» и «на весь экран». */
function addMapChrome(box) {
  loadCompassPreference();
  const kind = currentMapKind();
  const attribution = document.createElement('span');
  attribution.className = 'map-attr';
  attribution.textContent = kind.attribution;
  box.append(attribution);

  const controls = document.createElement('div');
  controls.className = 'map-controls';
  const compassButton = mapState.fullscreen &&
    typeof DeviceOrientationEvent !== 'undefined'
    ? '<button class="icon-button' + (mapState.compass ? ' active' : '') +
      '" id="mapCompass" title="' +
      (mapState.compass ? 'Вернуть север вверх' : 'Поворачивать карту по компасу') +
      '"><svg class="icon"><use href="icons.svg#compass"></use></svg></button>'
    : '';
  const fullButton = mapState.cloudEntries
    ? ''
    : (mapState.fullscreen
      ? '<button class="icon-button" id="mapFull" title="Свернуть"><svg class="icon"><use href="icons.svg#fullscreen_exit"></use></svg></button>'
      : '<button class="icon-button" id="mapFull" title="На весь экран"><svg class="icon"><use href="icons.svg#fullscreen"></use></svg></button>');
  controls.innerHTML =
    '<button class="icon-button" id="mapLayers" title="Слои"><svg class="icon"><use href="icons.svg#layers"></use></svg></button>' +
    compassButton + fullButton;
  box.append(controls);

  const compass = controls.querySelector('#mapCompass');
  if (compass) {
    compass.addEventListener('click', (event) => {
      event.stopPropagation();
      toggleCompass();
    });
  }
  if (mapState.fullscreen && mapState.compass) startCompass();

  // С полноэкранной карты можно сразу перейти к GPS-отметке, если событие
  // активно и автор разрешил показ пунктов
  const distance = (state.event && state.event.distance) || {};
  const canMarkFromMap = mapState.fullscreen && state.event &&
    box.id === 'detailMap' && state.activeId === state.event.id &&
    String(distance.markMode || '').toUpperCase() !== 'QR' &&
    distance.routeVisible !== false;
  if (canMarkFromMap) {
    const mark = document.createElement('button');
    mark.className = 'map-mark-button';
    mark.textContent = 'Отметить';
    mark.addEventListener('click', (event) => {
      event.stopPropagation();
      const source = (state.event.entry || state.event.distance) || {};
      const block = markingPeriodBlock(source);
      if (block) {
        showPeriodWarning(block.before, block.time);
        return;
      }
      state.returnToMap = true;
      state.autoReturnUsed = false;
      clearMapReturnTimer();
      $('markReturn').classList.add('hidden');
      showTab('mark');
    });
    box.append(mark);
  }

  controls.querySelector('#mapLayers').addEventListener('click', (event) => {
    event.stopPropagation();
    mapState.kind = (mapState.kind + 1) % MAP_KINDS.length;
    saveMapKind();
    redrawMap();
  });

  const fullScreenButton = controls.querySelector('#mapFull');
  if (fullScreenButton) fullScreenButton.addEventListener('click', (event) => {
    event.stopPropagation();
    // Разворачиваем карту средствами страницы: системный полноэкранный режим
    // браузера не используем, иначе Chrome показывает свою подсказку о выходе
    mapState.fullscreen = !mapState.fullscreen;
    if (!mapState.fullscreen) stopCompass();
    redrawMap();
    syncWakeLock();

    if (mapState.fullscreen) {
      // Своя запись в истории: системная «назад» сначала свернёт карту
      history.pushState({ fullscreen: true }, '');
    } else if (history.state && history.state.fullscreen) {
      // Вышли кнопкой: убираем лишнюю запись, не меняя экран
      ignoreNextPop = true;
      history.back();
    }
  });
}

/** Перерисовывает ту карту, что сейчас на экране: дистанции или группы. */
function redrawMap() {
  const box = mapState.box;
  if (!box) return;

  box.textContent = '';
  box.classList.toggle('fullscreen', Boolean(mapState.fullscreen));
  drawMap(box);

  if (mapState.coords) {
    const coords = document.createElement('span');
    coords.className = 'map-coords';
    coords.textContent = mapState.coords;
    box.append(coords);
  }

  addMapChrome(box);
}

/** Мировые пиксели Меркатора для широты и долготы на заданном масштабе. */
function mercatorPx(latitude, longitude, zoom) {
  const size = 256 * Math.pow(2, zoom);
  const latRad = (latitude * Math.PI) / 180;
  return {
    x: ((longitude + 180) / 360) * size,
    y: ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * size,
  };
}

/** Обратный перевод: мировые пиксели → широта и долгота. */
function mercatorLatLon(x, y, zoom) {
  const size = 256 * Math.pow(2, zoom);
  const longitude = (x / size) * 360 - 180;
  const n = Math.PI - (2 * Math.PI * y) / size;
  const latitude = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return { latitude, longitude };
}

/**
 * Жесты карты: во время касания слой карты двигается transform-ом — плавно,
 * без перерисовки; на отпускании масштаб и центр пересчитываются и карта
 * перерисовывается чётко.
 */
function bindMapGestures(box) {
  if (box.dataset.gestures === 'on') return;
  box.dataset.gestures = 'on';

  const pointers = new Map();
  let startDistance = 0;
  let startZoom = 16;
  let startCenterPx = null;
  let startMiddle = null;
  let startPoint = null;
  let lastScale = 1;
  let lastMiddle = null;
  let lastPoint = null;

  const layer = () => box.querySelector('.map-layer');

  const distance = () => {
    const values = [...pointers.values()];
    if (values.length < 2) return 0;
    return Math.hypot(values[0].x - values[1].x, values[0].y - values[1].y);
  };

  const middle = () => {
    const values = [...pointers.values()];
    if (values.length < 2) return { x: 0, y: 0 };
    return { x: (values[0].x + values[1].x) / 2, y: (values[0].y + values[1].y) / 2 };
  };

  const applyTransform = (scale, tx, ty) => {
    const node = layer();
    if (!node) return;
    mapState.layerScale = scale;
    mapState.layerTx = tx;
    mapState.layerTy = ty;
    node.style.transform =
      `translate(${tx}px, ${ty}px) scale(${scale}) rotate(${mapState.rotation}deg)`;
  };

  box.addEventListener('pointerdown', (event) => {
    if (event.cancelable) event.preventDefault();
    box.setPointerCapture(event.pointerId);
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (pointers.size === 1) {
      startPoint = { x: event.clientX, y: event.clientY };
      startMiddle = { x: event.clientX, y: event.clientY };
      startZoom = mapState.zoom || 16;
      startCenterPx = mapState.center
        ? mercatorPx(mapState.center.latitude, mapState.center.longitude, startZoom)
        : null;
      startDistance = 0;
    }

    if (pointers.size === 2) {
      startDistance = distance();
      startMiddle = middle();
      startZoom = mapState.zoom || 16;
      startCenterPx = mapState.center
        ? mercatorPx(mapState.center.latitude, mapState.center.longitude, startZoom)
        : null;
    }
  });

  box.addEventListener('pointermove', (event) => {
    if (event.cancelable) event.preventDefault();
    if (!pointers.has(event.pointerId)) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (!startMiddle) return;

    if (pointers.size >= 2 && startDistance > 0) {
      lastScale = Math.min(32, Math.max(0.2, distance() / startDistance));
      lastMiddle = middle();
      applyTransform(lastScale, lastMiddle.x - startMiddle.x, lastMiddle.y - startMiddle.y);
    } else if (pointers.size === 1 && startPoint) {
      lastPoint = { x: event.clientX, y: event.clientY };
      applyTransform(1, lastPoint.x - startPoint.x, lastPoint.y - startPoint.y);
    }
  });

  const finish = (event) => {
    if (!pointers.has(event.pointerId)) return;
    pointers.delete(event.pointerId);
    if (pointers.size > 0) return;

    const node = layer();
    if (!node || !startMiddle || !startCenterPx) {
      if (node) node.style.transform = '';
      startMiddle = null;
      return;
    }

    // Значения берём из последнего движения: после отпускания пальцев
    // расстояние между ними уже не измерить
    const scale = lastScale;
    const tx = startDistance > 0
      ? (lastMiddle ? lastMiddle.x - startMiddle.x : 0)
      : (lastPoint ? lastPoint.x - startPoint.x : 0);
    const ty = startDistance > 0
      ? (lastMiddle ? lastMiddle.y - startMiddle.y : 0)
      : (lastPoint ? lastPoint.y - startPoint.y : 0);

    if (startDistance > 0) {
      // Щипок: масштаб меняется на целые уровни, центр держим под пальцами
      const nextZoom = Math.min(19, Math.max(3, Math.round(startZoom + Math.log2(scale))));
      const ratio = Math.pow(2, nextZoom - startZoom);
      mapState.zoom = nextZoom;
      mapState.center = mercatorLatLon(
        startCenterPx.x * ratio - tx,
        startCenterPx.y * ratio - ty,
        nextZoom
      );
    } else if (tx || ty) {
      // Перетаскивание: сдвиг в пикселях переводим в координаты
      mapState.center = mercatorLatLon(startCenterPx.x - tx, startCenterPx.y - ty, startZoom);
    }

    node.style.transform = '';
    startMiddle = null;
    startPoint = null;
    startDistance = 0;
    redrawMap();
  };

  box.addEventListener('pointerup', finish);
  box.addEventListener('pointercancel', finish);

  box.addEventListener('wheel', (event) => {
    event.preventDefault();
    const zoom = (mapState.zoom || 16) + (event.deltaY < 0 ? 1 : -1);
    mapState.zoom = Math.min(19, Math.max(3, zoom));
    redrawMap();
  }, { passive: false });
}

/**
 * Подпись пункта на карте, как checkPointOrderLabel в приложении:
 * «1 - 31» — номер по порядку, дефис, код двумя знаками; у рогейна — код.
 */
function mapLabelOf(point, order) {
  const code = String(codeOf(point));

  // Номер по порядку получают только контрольные пункты (31…99), как
  // routeOrderNumbers: у старта, финиша и служебных кодов подписи нет
  if (!rogaineMode()) {
    let position = 0;
    const numbers = [];
    order.forEach((value) => {
      const numeric = Number(value);
      const isCheckpoint = numeric >= 31 && numeric <= 99;
      if (isCheckpoint) {
        position += 1;
        if (String(value) === code) numbers.push(position);
      }
    });
    if (!numbers.length) return null;
    return numbers.join('/') + ' - ' + code.padStart(2, '0');
  }

  // Рогейн: подпись — сам код, старт и финиш без подписи
  const start = isStart(code, true);
  const finish = isFinish(code, true);
  return start || finish ? null : code;
}

function drawMap(box) {
  mapState.box = box;
  if (!mapState.fullscreen) mapState.rotation = 0;
  const points = mapState.points;
  const kind = currentMapKind();

  const width = box.clientWidth || 360;
  const height = box.clientHeight || 260;

  // Подбор масштаба по границам: карта показывает весь маршрут целиком
  const lats = points.map((point) => point.latitude);
  const lons = points.map((point) => point.longitude);
  const minLat = Math.min(...lats);
  const maxLat = Math.max(...lats);
  const minLon = Math.min(...lons);
  const maxLon = Math.max(...lons);

  const projectAt = (level) => {
    const s = 256 * Math.pow(2, level);
    return (lat, lon) => ({
      px: ((lon + 180) / 360) * s,
      py: ((1 - Math.log(Math.tan((lat * Math.PI) / 180) + 1 / Math.cos((lat * Math.PI) / 180)) / Math.PI) / 2) * s,
    });
  };

  let zoom = 16;
  for (let candidate = points.length === 1 ? 15 : 18; candidate >= 3; candidate--) {
    const probe = projectAt(candidate);
    const topLeft = probe(maxLat, minLon);
    const bottomRight = probe(minLat, maxLon);
    const padding = mapState.cloudEntries ? 120 : 60;
    const fits = Math.abs(bottomRight.px - topLeft.px) <= width - padding
      && Math.abs(bottomRight.py - topLeft.py) <= height - padding;
    zoom = candidate;
    if (fits) break;
  }

  // Масштаб и центр: если пользователь уже двигал карту — берём его значения,
  // иначе подбираем по границам и запоминаем
  let finalZoom = zoom;
  let finalCenter = { latitude: (minLat + maxLat) / 2, longitude: (minLon + maxLon) / 2 };
  if (mapState.zoom && mapState.center) {
    finalZoom = mapState.zoom;
    finalCenter = mapState.center;
  } else {
    mapState.zoom = finalZoom;
    mapState.center = finalCenter;
  }

  const scale = 256 * Math.pow(2, finalZoom);
  const project = projectAt(finalZoom);
  zoom = finalZoom;
  const center = project(finalCenter.latitude, finalCenter.longitude);
  const left = center.px - width / 2;
  const top = center.py - height / 2;

  // Всё содержимое карты живёт в одном слое: во время жеста его двигаем
  // transform-ом (плавно), а после жеста перерисовываем чётко
  const layer = document.createElement('div');
  layer.className = 'map-layer';
  box.append(layer);
  mapState.layerScale = 1;
  mapState.layerTx = 0;
  mapState.layerTy = 0;
  applyMapLayerTransform();

  const firstX = Math.floor(left / 256);
  const lastX = Math.floor((left + width) / 256);
  const firstY = Math.floor(top / 256);
  const lastY = Math.floor((top + height) / 256);

  for (let x = firstX; x <= lastX; x++) {
    for (let y = firstY; y <= lastY; y++) {
      const tile = document.createElement('img');
      tile.className = 'tile';
      const host = kind.urls[Math.abs(x + y) % kind.urls.length];
      tile.src = `${host}${zoom}/${x}/${y}.png`;
      tile.style.left = `${x * 256 - left}px`;
      tile.style.top = `${y * 256 - top}px`;
      tile.alt = '';
      layer.append(tile);
    }
  }

  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('class', 'map-overlay');
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));

  const positionOf = (point) => {
    const p = project(point.latitude, point.longitude);
    return { x: p.px - left, y: p.py - top };
  };

  // Линия маршрута: как в приложении — красная, по порядку пунктов
  const current = state.event || {};
  const order = mapState.routeCodes || (current.distance && current.distance.order) || [];
  const routeVisible = mapState.showRoute
    && !(current.distance && current.distance.routeVisible === false);
  // Линия маршрута: красная, 1.6, круглые концы, каждый отрезок укорочен
  // на радиус значка (14) с обеих сторон — как RouteLineOverlay
  const MARKER_RADIUS = 14;
  if (routeVisible && order.length > 1) {
    const startCode = rogaineMode() ? '01' : '1';
    const hasStartInOrder = order.some((code) => String(code) === startCode);
    const hasStartPoint = points.some((point) => String(codeOf(point)) === startCode);
    const routeCodes = (!hasStartInOrder && hasStartPoint) ? [startCode, ...order] : order;

    const route = routeCodes
      .map((code) => points.find((point) => String(codeOf(point)) === String(code)))
      .filter(Boolean);

    for (let index = 0; index + 1 < route.length; index++) {
      const from = positionOf(route[index]);
      const to = positionOf(route[index + 1]);
      const dx = to.x - from.x;
      const dy = to.y - from.y;
      const length = Math.hypot(dx, dy);
      if (length <= MARKER_RADIUS * 2) continue;

      const ux = dx / length;
      const uy = dy / length;
      const segment = document.createElementNS(svgNS, 'line');
      segment.setAttribute('x1', String(from.x + ux * MARKER_RADIUS));
      segment.setAttribute('y1', String(from.y + uy * MARKER_RADIUS));
      segment.setAttribute('x2', String(to.x - ux * MARKER_RADIUS));
      segment.setAttribute('y2', String(to.y - uy * MARKER_RADIUS));
      segment.setAttribute('stroke', '#c62828');
      segment.setAttribute('stroke-width', '1.6');
      segment.setAttribute('stroke-linecap', 'round');
      svg.append(segment);
    }
  }

  if (mapState.cloudEntries) {
    const pins = [];
    points.forEach((point) => {
      const unit = mapState.cloudEntries.get(String(codeOf(point)));
      if (!unit) return;
      const { x, y } = positionOf(point);
      const near = pins.find((pin) => Math.hypot(pin.x - x, pin.y - y) <= 48);
      if (near) {
        near.units.push(unit);
        near.x = (near.x * (near.units.length - 1) + x) / near.units.length;
        near.y = (near.y * (near.units.length - 1) + y) / near.units.length;
      } else {
        pins.push({ x, y, units: [unit] });
      }
    });
    pins.forEach((group) => {
      const pin = document.createElement('button');
      pin.className = 'cloud-map-pin' + (group.units.length > 1 ? ' cluster' : ' single');
      pin.style.left = `${group.x}px`;
      pin.style.top = `${group.y}px`;
      pin.title = group.units.length === 1
        ? (group.units[0][0].name || 'Событие')
        : `Событий: ${group.units.length}`;
      if (group.units.length > 1) {
        const number = document.createElement('span');
        number.textContent = String(group.units.length);
        pin.append(number);
      }
      pin.addEventListener('click', (event) => {
        event.stopPropagation();
        selectCloudMapGroup(group.units);
      });
      layer.append(pin);
    });
    return;
  }

  points.forEach((point) => {
    const { x, y } = positionOf(point);
    const code = String(codeOf(point));
    const start = isStart(code, rogaineMode());
    const finish = isFinish(code, rogaineMode());
    const radius = 14;

    if (start) {
      // Вершина смотрит на первый пункт маршрута, если направление известно
      const routeNext = order
        .map((code) => points.find((item) => String(codeOf(item)) === String(code)))
        .filter(Boolean)
        .find((item) => item !== point);
      const direction = routeNext
        ? bearingDegrees(point.latitude, point.longitude, routeNext.latitude, routeNext.longitude)
        : null;

      const triangle = document.createElementNS(svgNS, 'polygon');
      triangle.setAttribute('points', `${x},${y - radius} ${x - radius},${y + radius} ${x + radius},${y + radius}`);
      if (direction !== null) triangle.setAttribute('transform', `rotate(${direction} ${x} ${y})`);
      triangle.setAttribute('fill', 'none');
      triangle.setAttribute('stroke', '#c62828');
      triangle.setAttribute('stroke-width', '2.5');
      svg.append(triangle);
      return;
    }

    if (finish) {
      [radius, radius * 0.55].forEach((r) => {
        const circle = document.createElementNS(svgNS, 'circle');
        circle.setAttribute('cx', String(x));
        circle.setAttribute('cy', String(y));
        circle.setAttribute('r', String(r));
        circle.setAttribute('fill', 'none');
        circle.setAttribute('stroke', '#c62828');
        circle.setAttribute('stroke-width', '2.5');
        svg.append(circle);
      });
      return;
    }

    const circle = document.createElementNS(svgNS, 'circle');
    circle.setAttribute('cx', String(x));
    circle.setAttribute('cy', String(y));
    circle.setAttribute('r', String(radius));
    circle.setAttribute('fill', 'none');
    circle.setAttribute('stroke', '#c62828');
    circle.setAttribute('stroke-width', '2.5');
    if (point.dashed) circle.setAttribute('stroke-dasharray', '6 4');
    svg.append(circle);

    const markerLabel = mapState.labels
      ? mapState.labels.get(String(code))
      : mapLabelOf(point, order);
    if (!markerLabel) return;

    // Номер справа от окружности: белая обводка, чтобы читался на карте
    const halo = document.createElementNS(svgNS, 'text');
    halo.setAttribute('x', String(x + radius + 5));
    halo.setAttribute('y', String(y + 5));
    halo.setAttribute('font-size', '15');
    halo.setAttribute('font-weight', 'bold');
    halo.setAttribute('fill', '#ffffff');
    halo.setAttribute('stroke', '#ffffff');
    halo.setAttribute('stroke-width', '3');
    halo.textContent = markerLabel;

    const label = document.createElementNS(svgNS, 'text');
    label.setAttribute('x', String(x + radius + 5));
    label.setAttribute('y', String(y + 5));
    label.setAttribute('font-size', '15');
    label.setAttribute('font-weight', 'bold');
    label.setAttribute('fill', '#c62828');
    label.textContent = markerLabel;

    svg.append(halo, label);
  });

  layer.append(svg);
}

function saveMapKind() {
  try {
    localStorage.setItem('osport.lite.mapkind', String(mapState.kind));
  } catch (error) {
    // Приватный режим может запретить запись
  }
}

function loadMapKind() {
  try {
    const saved = Number(localStorage.getItem('osport.lite.mapkind'));
    if (Number.isFinite(saved) && saved >= 0) mapState.kind = saved % MAP_KINDS.length;
  } catch (error) {
    mapState.kind = 0;
  }
}

/** Время как в приложении: чч:мм:сс или мм:сс. */
function formatDuration(millis) {
  if (!Number.isFinite(millis) || millis <= 0) return '-';
  const total = Math.ceil(millis / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (value) => String(value).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

/** Время в сплитах: ноль показывается как 0:00, дальше как в Android. */
function formatSplitTime(millis) {
  const value = Number.isFinite(millis) ? Math.max(0, millis) : 0;
  return value > 0 ? formatDuration(value) : '0:00';
}

function formatClock(millis) {
  if (!Number.isFinite(millis) || millis <= 0) return '-';
  return new Date(Math.ceil(millis / 1000) * 1000).toLocaleTimeString('ru-RU');
}

/** Сколько строк протокола видно без «Показать всех». */
const PROTOCOL_PREVIEW_ROWS = 10;

/**
 * Статус результата — те же правила, что в приложении:
 * DNS — не было старта, DNF — нет финиша, DSQ — отметки не по маршруту,
 * иначе «финиш».
 */
function resultStatusOf(row, distance) {
  const starts = startAliasCodes(distance);
  const route = (distance.order || []).map((code) => String(code))
    .filter((code) => !starts.has(code) && !isFinish(code, false));
  if (!route.length) return 'OK';

  const taken = row.marks
    .map((mark) => String(mark.code))
    .filter((code) => !starts.has(code) && !isFinish(code, false));

  // Как reviewMarks в приложении: лишняя отметка не сдвигает маршрут,
  // но и не делает результат DSQ, если все пункты взяты по порядку.
  let position = 0;
  taken.forEach((code) => {
    if (position < route.length && route[position] === code) position += 1;
  });
  return position === route.length ? 'OK' : 'DSQ';
}

/** Баллы рогейна: очки пунктов без повторов, старт и финиш не считаются. */
/** Балл КП рогейна: score из облака или первая цифра кода. */
function rogainePointScore(point) {
  const direct = Number(point && point.score);
  if (Number.isFinite(direct)) return direct;
  const code = String((point && point.code) || '');
  return /^[1-9]/.test(code) ? Number(code[0]) : null;
}

function formatRogainePoints(score) {
  return `(+${Number(score)})`;
}

function rogainePoints(marks) {
  const seen = new Set();
  let total = 0;
  (marks || []).forEach((mark) => {
    const code = String(mark.code || '');
    if (!/^[1-9]/.test(code)) return;
    if (seen.has(code)) return;
    seen.add(code);
    total += Number(code[0]) || 0;
  });
  return total;
}

/** Штраф рогейна: неполная минута считается целой, ровно в срок — ноль. */
function rogainePenaltyOf(finishTime, startTime, controlMinutes, penaltyPerMinute) {
  const limit = startTime + (controlMinutes || 0) * 60000;
  const late = finishTime - limit;
  if (late <= 0) return { minutes: 0, points: 0 };
  const minutes = Math.ceil(late / 60000);
  return { minutes, points: minutes * (penaltyPerMinute || 0) };
}

/**
 * Протокол из скачанной дистанции — по правилам приложения:
 * сначала финишировавшие, места с пропуском при равенстве, у рогейна
 * сортировка по баллам и затем по времени.
 */
function buildProtocol(distance) {
  const allResults = Array.isArray(distance.results) ? distance.results : [];
  // Правило события применяет УСТРОЙСТВО: сервер хранит все попытки
  const policy = String(distance.resubmit || 'update');
  const version = (row) => Number(row && row.updatedAt) || Number(row && row.finishTime) || 0;
  // «Оставлять оба» — все строки участника; иначе одну выбирает правило
  const byUser = new Map();
  if (policy !== 'both') {
    allResults.forEach((row) => {
      if (!row || !row.userId) return;
      const key = String(row.userId);
      const current = byUser.get(key);
      if (!current) { byUser.set(key, row); return; }
      const better = policy === 'first'
        ? version(row) < version(current)
        : version(row) > version(current);
      if (better) byUser.set(key, row);
    });
  }
  const results = policy === 'both'
    ? allResults.filter((row) => row && row.userId)
    : Array.from(byUser.values());
  const rogaine = rogaineMode();
  // Участник с несколькими результатами выделяется жёлтым весь
  const countByUser = new Map();
  results.forEach((row) => {
    const key = String(row.userId);
    countByUser.set(key, (countByUser.get(key) || 0) + 1);
  });

  const rows = results.map((row) => {
    // Округляем как floorToSeconds в приложении: доли секунды отбрасываются.
    const allMarks = (Array.isArray(row.marks) ? row.marks : []).map((mark) => ({
      ...mark,
      time: Math.floor((mark.time || 0) / 1000) * 1000,
    }));
    // В протокол идут только отметки между последним стартом и первым финишем
    const counted = attemptMarks(allMarks, rogaine);
    // В рогейне сплит показывает все отметки, а очки считаются по зачётным
    const marks = rogaine ? allMarks : counted;
    const startValue = Math.floor((row.startTime || 0) / 1000) * 1000;
    const finishMark = marks
      .filter((mark) => isFinish(String(mark.code), rogaine))
      .reduce((bestMark, mark) => (!bestMark || mark.time < bestMark.time ? mark : bestMark), null);
    const finishValue = finishMark
      ? finishMark.time
      : Math.floor((row.finishTime || 0) / 1000) * 1000;
    const status = !startValue
      ? 'DNS'
      : !finishValue
        ? 'DNF'
        : rogaine
          ? 'OK'
          : resultStatusOf({ ...row, marks: counted }, distance);
    const elapsed = startValue && finishValue ? Math.max(0, finishValue - startValue) : 0;
    const score = rogaine ? rogainePoints(counted) : 0;
    const penalty = rogaine && startValue && finishValue
      ? rogainePenaltyOf(finishValue, startValue, distance.controlTimeMinutes, distance.penaltyPerMinute)
      : { minutes: 0, points: 0 };

    return {
      userId: row.userId || '',
      nick: row.nick || row.userId || 'Участник',
      // Жёлтым выделяются все строки участника с несколькими результатами
      duplicate: (countByUser.get(String(row.userId)) || 0) > 1,
      startTime: startValue,
      finishTime: finishValue,
      elapsed: status === 'OK' ? elapsed : 0,
      score,
      penalty: penalty.points,
      penaltyMinutes: penalty.minutes,
      total: Math.max(0, score - penalty.points),
      status,
      marks,
      place: null,
    };
  });

  const ordered = rows.slice().sort((left, right) => {
    const leftOk = left.status === 'OK' ? 0 : 1;
    const rightOk = right.status === 'OK' ? 0 : 1;
    if (leftOk !== rightOk) return leftOk - rightOk;
    if (rogaine) {
      if (right.total !== left.total) return right.total - left.total;
      return left.elapsed - right.elapsed;
    }
    return left.elapsed - right.elapsed;
  });

  // Место — позиция в протоколе; при равенстве место повторяется, следующее
  // идёт с пропуском (1, 2, 2, 5)
  let lastKey = null;
  let lastPlace = 0;
  let best = null;
  ordered.forEach((row, index) => {
    if (row.status !== 'OK') return;
    // Место — по времени, которое видит участник: доли секунды отбрасываются
    const elapsedKey = Math.ceil(row.elapsed / 1000);
    const key = rogaine ? `${row.total}/${elapsedKey}` : String(elapsedKey);
    if (key === lastKey) {
      row.place = lastPlace;
    } else {
      row.place = index + 1;
      lastPlace = row.place;
      lastKey = key;
    }
    if (best === null) best = row;
    row.behind = rogaine
      ? Math.max(0, best.total - row.total)
      : Math.max(0, Math.ceil(row.elapsed / 1000) * 1000 - Math.ceil(best.elapsed / 1000) * 1000);
  });

  return ordered;
}

/**
 * Своя строка для карточки события.
 *
 * «Первый»/«обновлять» — строка та же, что в протоколе. «Оба» — лучшая:
 * меньше место, при равенстве больше баллов; без места — больше отметок.
 */
function bestOwnProtocolRow(rows, userId, distance) {
  const own = (rows || []).filter((row) => String(row.userId) === String(userId));
  if (!own.length) return null;
  const policy = String((distance && distance.resubmit) || 'update');
  if (policy !== 'both') return own[0];
  const rogaine = rogaineMode();
  const markCount = (row) => (row.marks || []).filter(
    (mark) => !isStart(mark.code, rogaine) && !isFinish(mark.code, rogaine)
  ).length;
  const placed = own.filter((row) => row.place);
  if (placed.length) {
    placed.sort((left, right) => {
      if (left.place !== right.place) return left.place - right.place;
      return rogaine ? right.total - left.total : markCount(right) - markCount(left);
    });
    return placed[0];
  }
  return own.slice().sort((left, right) => markCount(right) - markCount(left))[0];
}

let protocolExpanded = false;

/** Протокол: заголовок, число участников, колонки и строки. */
function renderProtocol(distance) {
  const rows = buildProtocol(distance);
  const rogaine = rogaineMode();
  const meCode = identity().code;

  $('detailProtocol').classList.remove('hidden');
  $('protoEmpty').classList.toggle('hidden', rows.length > 0);
  $('protoCount').textContent = `Участников: ${participantCount(rows)}`;
  // Пояснение показываем только для чужих повторов: свои — зелёные
  $('protoLegend').classList.toggle(
    'hidden',
    !rows.some((row) => row.duplicate && row.userId !== meCode)
  );

  const list = $('protoList');
  list.textContent = '';

  if (rows.length) {
    const head = document.createElement('div');
    head.className = 'proto-row head' + (rogaine ? ' rogaine' : '');
    head.innerHTML = rogaine
      ? '<span class="proto-nick">Ник</span>' +
        '<span class="proto-time">Время (результат)</span>' +
        '<span class="proto-score">Баллы</span>' +
        '<span class="proto-place">Место</span>'
      : '<span class="proto-place">Место</span>' +
        '<span class="proto-nick">Ник</span>' +
        '<span class="proto-result">Результат</span>' +
        '<span class="proto-behind">Отст.</span>';
    list.append(head);

    const shown = protocolExpanded ? rows : rows.slice(0, PROTOCOL_PREVIEW_ROWS);
    shown.forEach((row) => {
      const item = rogaine ? protocolRowRogaine(row) : protocolRow(row, false);
      if (row.userId === meCode) item.classList.add('own');
      list.append(item);
    });
  }

  const more = $('protoMore');
  more.classList.toggle('hidden', rows.length <= PROTOCOL_PREVIEW_ROWS);
  more.textContent = protocolExpanded ? 'Свернуть' : `Показать всех (${rows.length})`;
}

/**
 * Строка протокола рогейна: ник, время от старта до финиша, баллы после
 * штрафа и место. У DNF времени нет — прочерк, вместо места — статус.
 */
function protocolRowRogaine(row) {
  const item = document.createElement('button');
  item.className = 'proto-row rogaine' + (row.duplicate ? ' duplicate' : '');

  const nick = document.createElement('span');
  nick.className = 'proto-nick';
  nick.textContent = row.nick;

  const time = document.createElement('span');
  time.className = 'proto-time';
  time.textContent = row.status === 'OK' ? formatDuration(row.elapsed) : '-';

  const score = document.createElement('span');
  score.className = 'proto-score';
  score.textContent = String(row.total);

  const place = document.createElement('span');
  place.className = 'proto-place';
  place.textContent = row.status === 'OK' ? String(row.place) : row.status;

  item.append(nick, time, score, place);
  item.addEventListener('click', () => openParticipant(row, true));
  return item;
}

/** Строка протокола: место (или статус), ник, результат, отставание. */
function protocolRow(row, rogaine) {
  const item = document.createElement('button');
  item.className = 'proto-row' + (row.duplicate ? ' duplicate' : '');

  const place = document.createElement('span');
  place.className = 'proto-place';
  place.textContent = row.status === 'OK' ? String(row.place) : row.status;

  const nick = document.createElement('span');
  nick.className = 'proto-nick';
  nick.textContent = row.nick;

  const result = document.createElement('span');
  result.className = 'proto-result';
  result.textContent = row.status === 'OK'
    ? (rogaine ? String(row.total) : formatDuration(row.elapsed))
    : '-';

  const behind = document.createElement('span');
  behind.className = 'proto-behind';
  if (row.status !== 'OK') {
    behind.textContent = '';
  } else if (rogaine) {
    behind.textContent = row.penalty ? `-${row.penalty}` : '0';
  } else {
    behind.textContent = row.behind ? '+' + formatDuration(row.behind) : '-';
  }

  item.append(place, nick, result, behind);
  item.addEventListener('click', () => openParticipant(row, rogaine));
  return item;
}

/**
 * Экран «Сплит участника» — как в приложении.
 *
 * Сверху сводка (дистанция, ник, время старта и финиша, результат, место),
 * ниже таблица «№ п/п | Время отметки (номер КП)»: у пункта номер по порядку,
 * время этапа и накопленное время. Старт и финиш — без номера.
 */
/** Темп на километр: «5:42/км». */
function formatPace(msPerKm) {
  const total = Math.max(0, Math.floor(msPerKm / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}/км`;
}

function formatDistance(meters) {
  return meters < 1000
    ? `${Math.round(meters)} м`
    : `${(meters / 1000).toFixed(2).replace('.', ',')} км`;
}

/** Общее расстояние по прямой и средняя скорость за прохождение. */
function courseStatsWeb(points, startTime, finishTime) {
  const located = (points || []).filter(Boolean);
  if (located.length < 2) return null;
  let meters = 0;
  for (let index = 1; index < located.length; index += 1) {
    const previous = located[index - 1];
    const current = located[index];
    if (previous.latitude == null || previous.longitude == null
      || current.latitude == null || current.longitude == null) continue;
    meters += distanceMeters(previous.latitude, previous.longitude, current.latitude, current.longitude);
  }
  const average = startTime && finishTime && finishTime > startTime && meters > 0
    ? formatPace(((finishTime - startTime) * 1000) / meters)
    : null;
  return { meters, average };
}

/**
 * Лучшие на отрезках — по всем строкам протокола, где отрезок пройден.
 * DNF участвует наравне с финишировавшими. Берутся только верные отметки
 * по порядку маршрута.
 */
/**
 * Отметки ориентирования до последней правильной. DSQ и DNF не показывают
 * хвост после ошибки; при DSQ финиш тоже скрыт.
 */
function visibleOrienteeringMarks(distance, marks, status) {
  if (status === 'OK') return marks;
  const route = (distance.order || []).map((code) => String(code));
  if (!route.length) return marks;
  const starts = startAliasCodes(distance);
  let position = -1;
  let lastAccepted = -1;
  marks.forEach((mark, index) => {
    const code = String(mark.code);
    if (starts.has(code)) {
      position = Math.max(0, route.indexOf(code));
      lastAccepted = index;
      return;
    }
    const expected = route[position + 1];
    if (expected !== undefined && expected === code) {
      position += 1;
      lastAccepted = index;
    }
  });
  if (lastAccepted < 0) return [];
  let shown = marks.slice(0, lastAccepted + 1);
  if (status === 'DSQ') shown = shown.filter((mark) => !isFinish(String(mark.code), false));
  return shown;
}

/**
 * DSQ и DNF: полный маршрут по позициям. Правильные отметки и финиш
 * сохраняют время, у любой позиции без отметки — состояние noMark.
 */
function fullRouteMarks(distance, marks) {
  const route = (distance.order || []).map((code) => String(code));
  const starts = startAliasCodes(distance);
  const accepted = [];
  let position = 0;
  marks.forEach((mark) => {
    if (position < route.length && route[position] === String(mark.code)) {
      accepted.push(mark);
      position += 1;
    }
  });
  const finishMark = marks.find((mark) => isFinish(String(mark.code), false));
  return route.map((code, index) => {
    const row = accepted[index];
    if (row && String(row.code) === code) return row;
    if (isFinish(code, false) && finishMark) return finishMark;
    const finish = isFinish(code, false);
    return {
      code,
      time: null,
      routeState: 'noMark',
    };
  });
}

/** Отметки рогейна без повторных КП: для скорости и общего расстояния. */
function uniqueRogaineMarks(marks) {
  const seen = new Set();
  return (marks || []).filter((mark) => {
    const code = String(mark.code);
    if (!/^[1-9]/.test(code)) return true;
    if (seen.has(code)) return false;
    seen.add(code);
    return true;
  });
}

function orienteeringLegLeaders(distance) {
  const leaders = new Map();
  const route = (distance.order || []).map((code) => String(code));
  const starts = startAliasCodes(distance);
  if (!route.length) return leaders;

  buildProtocol(distance).forEach((row) => {
    const marks = (row.marks || []).slice().sort((left, right) => (left.time || 0) - (right.time || 0));
    const accepted = [];
    let position = -1;
    marks.forEach((mark) => {
      const code = String(mark.code);
      if (starts.has(code)) {
        position = Math.max(0, route.indexOf(code));
        accepted.push(mark);
        return;
      }
      const expected = route[position + 1];
      if (expected !== undefined && expected === code) {
        position += 1;
        accepted.push(mark);
      }
    });
    for (let index = 1; index < accepted.length; index += 1) {
      const leg = Math.max(
        0,
        Math.ceil((accepted[index].time || 0) / 1000) * 1000
          - Math.ceil((accepted[index - 1].time || 0) / 1000) * 1000
      );
      if (leg <= 0) continue;
      const key = `${accepted[index - 1].code}>${accepted[index].code}`;
      const known = leaders.get(key);
      if (!known || leg < known.millis) {
        leaders.set(key, { nick: row.nick || row.userId || 'Участник', millis: leg });
      }
    }
  });
  return leaders;
}

/** Принятые отметки участника в порядке маршрута. */
function analysisAcceptedMarks(distance, row) {
  const route = (distance.order || []).map((code) => String(code));
  const starts = startAliasCodes(distance);
  const marks = (row.marks || []).slice().sort((left, right) => (left.time || 0) - (right.time || 0));
  const accepted = [];
  let position = -1;
  marks.forEach((mark) => {
    const code = String(mark.code);
    if (starts.has(code)) {
      const index = route.indexOf(code);
      position = index >= 0 ? index : 0;
      accepted.push(mark);
      return;
    }
    if (route[position + 1] === code) {
      position += 1;
      accepted.push(mark);
    }
  });
  return accepted;
}

function analysisLegLabel(code, distance) {
  if (isStart(String(code), false)) return 'С';
  if (isFinish(String(code), false)) return 'Ф';
  return String(code);
}

function analysisCellClass(ratio) {
  if (ratio <= 0) return 'analysis-c0';
  return `analysis-c${Math.min(9, Math.ceil(ratio * 9))}`;
}

function renderAnalysis(distance) {
  const table = $('analysisTable');
  if (!table) return;
  table.textContent = '';
  const route = (distance.order || []).map((code) => String(code));
  const legs = route.slice(0, -1).map((code, index) => [code, route[index + 1]]);
  const protocol = buildProtocol(distance);
  const rows = protocol
    .map((row) => {
      const accepted = analysisAcceptedMarks(distance, row);
      const times = new Map();
      for (let index = 1; index < accepted.length; index += 1) {
        const previous = accepted[index - 1];
        const current = accepted[index];
        if (!previous.time || !current.time) continue;
        const key = `${previous.code}>${current.code}`;
        // Секунды округляем так же, как при показе: иначе «0:04 − 0:02»
        // может дать «+0:01» из-за миллисекунд.
        const previousTick = Math.ceil(previous.time / 1000) * 1000;
        const currentTick = Math.ceil(current.time / 1000) * 1000;
        times.set(key, Math.max(0, currentTick - previousTick));
      }
      return { row, times };
    })
    .filter((item) => item.times.size > 0);
  if (!rows.length) {
    const empty = document.createElement('p');
    empty.className = 'analysis-empty';
    empty.textContent = 'Нет данных для анализа';
    table.append(empty);
    return;
  }
  const best = new Map();
  legs.forEach(([from, to]) => {
    const key = `${from}>${to}`;
    rows.forEach(({ times }) => {
      const value = times.get(key);
      if (value === undefined) return;
      const known = best.get(key);
      if (known === undefined || value < known) best.set(key, value);
    });
  });
  const maxGaps = new Map();
  legs.forEach(([from, to]) => {
    const key = `${from}>${to}`;
    let max = 0;
    rows.forEach(({ times }) => {
      const value = times.get(key);
      if (value === undefined) return;
      max = Math.max(max, value - (best.get(key) || value));
    });
    maxGaps.set(key, max);
  });

  const head = document.createElement('thead');
  const headRow = document.createElement('tr');
  const nameHead = document.createElement('th');
  nameHead.textContent = 'Участник';
  nameHead.className = 'analysis-name';
  headRow.append(nameHead);
  legs.forEach(([from, to]) => {
    const th = document.createElement('th');
    th.textContent = `${analysisLegLabel(from, distance)} в†’ ${analysisLegLabel(to, distance)}`;
    headRow.append(th);
  });
  head.append(headRow);
  table.append(head);

  const body = document.createElement('tbody');
  rows.forEach(({ row, times }) => {
    const tr = document.createElement('tr');
    const name = document.createElement('td');
    name.className = 'analysis-name';
    const nick = document.createElement('div');
    nick.textContent = row.nick || 'Участник';
    name.append(nick);
    if (row.status && row.status !== 'OK') {
      const status = document.createElement('small');
      status.textContent = row.status;
      status.className = 'analysis-status';
      name.append(status);
    }
    tr.append(name);
    legs.forEach(([from, to]) => {
      const key = `${from}>${to}`;
      const value = times.get(key);
      const cell = document.createElement('td');
      cell.className = 'analysis-cell';
      if (value !== undefined) {
        const bestValue = best.get(key) || value;
        const gap = Math.max(0, value - bestValue);
        const maxGap = maxGaps.get(key) || 0;
        const ratio = maxGap > 0 ? gap / maxGap : 0;
        cell.classList.add(analysisCellClass(ratio));
        const time = document.createElement('div');
        time.textContent = formatSplitTime(value);
        time.className = 'analysis-time';
        const diff = document.createElement('small');
        diff.textContent = gap === 0 ? 'лучший' : `+${formatSplitTime(gap)}`;
        diff.className = 'analysis-gap';
        cell.append(time, diff);
      }
      tr.append(cell);
    });
    body.append(tr);
  });
  table.append(body);
}

function openAnalysis() {
  const distance = (state.event && (state.event.distance || state.event.entry)) || null;
  if (!distance || rogaineMode()) {
    setStatus('Анализ доступен только для ориентирования', 'error');
    return;
  }
  renderAnalysis(distance);
  showTab('analysis');
}

function openParticipant(row, rogaine, fromProtocol = true) {
  const distance = (state.event && state.event.distance) || {};
  $('participantAnalysis').classList.toggle('hidden', Boolean(rogaine) || !fromProtocol);

  const summary = $('participantSummary');
  summary.textContent = '';
  const summaryRow = (label, value) => {
    const line = document.createElement('div');
    line.className = 'line';
    const left = document.createElement('span');
    left.textContent = label;
    const right = document.createElement('span');
    right.textContent = value;
    line.append(left, right);
    summary.append(line);
  };

  const allMarks = (row.marks || []).slice().sort((left, right) => (left.time || 0) - (right.time || 0));
  const firstFinishMark = allMarks.find((mark) => isFinish(String(mark.code), rogaine));
  summaryRow('Дистанция', distance.name || '—');
  summaryRow('Ник', row.nick);
  // В «Моих отметках» времени, результата, баллов и места нет: там только
  // дистанция, ник и свои отметки, как в приложении
  if (fromProtocol) {
    summaryRow('Время старта', row.startTime ? formatClock(row.startTime) : '—');
    const finishClock = (firstFinishMark && firstFinishMark.time) || 0;
    summaryRow('Время финиша', finishClock ? formatClock(finishClock) : '—');
    summaryRow(
      'Результат',
      row.status && row.status !== 'OK'
        ? row.status
        : (row.startTime && row.finishTime ? formatDuration(row.elapsed) : '-')
    );
    if (rogaine) {
      summaryRow('Баллы без штрафа', String(row.score ?? 0));
      summaryRow('Штраф', String(row.penalty ?? 0));
      summaryRow('Баллы', String(row.total ?? 0));
    }
    if (row.place) summaryRow('Место', String(row.place));
  }

  const list = $('participantMarks');
  list.textContent = '';
  const fullRoute = !rogaine && (row.status === 'DSQ' || row.status === 'DNF');
  const noStart = !rogaine && !row.startTime;
  const rogaineMarks = allMarks.filter((mark) =>
    !isFinish(String(mark.code), true) || mark === firstFinishMark
  );
  const marks = rogaine
    ? rogaineMarks
    : (fullRoute
      ? fullRouteMarks(distance, allMarks)
      : (noStart ? allMarks : visibleOrienteeringMarks(distance, allMarks, row.status)));
  const displayedMarks = marks.filter((mark) =>
    !isFinish(String(mark.code), rogaine) || mark === firstFinishMark
  );
  const pointByCode = new Map((distance.points || []).map((point) => [String(point.code), point]));
  const statsMarks = rogaine ? uniqueRogaineMarks(displayedMarks) : displayedMarks;
  const courseStats = courseStatsWeb(
    statsMarks.map((mark) => pointByCode.get(String(mark.code))),
    row.startTime,
    row.finishTime
  );
  const gpsMode = String(distance.markMode || '').toUpperCase() !== 'QR';
  if (courseStats && row.status === 'OK' && gpsMode) {
    summaryRow('Средняя скорость', courseStats.average || '—');
    if (rogaine) summaryRow('Расстояние', formatDistance(courseStats.meters));
  }

  const starts = startAliasCodes(distance);
  const hasStart = Boolean(row.startTime);
  const gps = String(distance.markMode || '').toUpperCase() !== 'QR';
  const legLeaders = !rogaine && fromProtocol ? orienteeringLegLeaders(distance) : new Map();
  const route = (distance.order || []).map((code) => String(code));
  const noStartRoute = !hasStart && !rogaine;
  const noStartCheckpoints = route.filter((code) =>
    !starts.has(code) && !isFinish(code, false)
  );
  const finishPredecessor = noStartRoute
    ? (noStartCheckpoints[noStartCheckpoints.length - 1] || null)
    : (route.filter((code) => !starts.has(code) && !isFinish(code, false)).slice(-1)[0] || null);
  let noStartPosition = 0;
  let routePosition = -1;
  let number = 0;
  let previousRounded = null;
  let previousCode = null;
  let previousAcceptedCode = null;
  let previousAcceptedTime = null;
  let previousRogaineCode = null;
  let previousRogaineTime = null;
  let previousValidTime = null;
  // Пункты, отмеченные хотя бы раз: повтор номера не получает, а помечается
  // словом «дубль» — как на экране сплита в приложении
  const seen = new Set();

  displayedMarks.forEach((mark) => {
    const code = String(mark.code);
    const startPoint = starts.has(code);
    const finishPoint = isFinish(code, rogaine);
    const noMark = mark.routeState === 'noMark';
    // Старт нужен только как начало отсчёта; строкой в сплите не показываем
    if (startPoint) {
      // Старт не показываем строкой, но в расчёте маршрута он участвует
      if (route.length) routePosition = Math.max(0, route.indexOf(code));
      previousValidTime = mark.time;
      previousAcceptedCode = code;
      previousAcceptedTime = mark.time;
      if (rogaine) {
        previousRogaineCode = code;
        previousRogaineTime = mark.time;
      }
      return;
    }
    // Верная отметка ориентирования: только следующий пункт маршрута.
    // Неверные КП в расчёте скорости и отставания не участвуют.
    if (!noMark && startPoint && route.length) routePosition = Math.max(0, route.indexOf(code));
    let accepted = !noMark && startPoint;
    if (!noMark && noStartRoute && !startPoint && !finishPoint) {
      // Без старта правильность КП считаем по порядку маршрута: первая
      // отметка задаёт начало, дальше — только следующий КП
      const expected = noStartCheckpoints[noStartPosition];
      accepted = expected !== undefined && expected === code;
      if (accepted) noStartPosition += 1;
    } else if (!noMark && !startPoint && route.length) {
      const expected = route[routePosition + 1];
      accepted = expected !== undefined && expected === code;
      if (accepted) routePosition += 1;
    }
    // Финиш — такая же точка отрезка: скорость и лидер считаются и для него
    const acceptedCheckpoint = !rogaine && (
      finishPoint
        ? (finishPredecessor !== null && previousAcceptedCode === finishPredecessor)
        : (accepted && !startPoint)
    );
    // Повтор КП рогейна: в протоколе он не нумеруется, а скорость и
    // расстояние с ним не считаются в любом окне
    const rogaineCheckpoint = rogaine && !startPoint && !finishPoint && /^[1-9]/.test(code);
    const repeatMark = rogaineCheckpoint && seen.has(code);
    if (rogaineCheckpoint) seen.add(code);
    // Из протокола повтор помечается «дубль» и номера не получает; в «Моих
    // отметках» нумеруются все отметки подряд, включая повторные
    const checkpoint = fromProtocol && rogaineCheckpoint;
    const repeat = checkpoint && repeatMark;
    const rogainePoint = rogaine && !startPoint;
    const validRow = rogaine ? (rogainePoint && !repeatMark) : acceptedCheckpoint;
    const elapsed = validRow && row.startTime && mark.time
      ? Math.max(0, mark.time - row.startTime)
      : null;
    const elapsedRounded = elapsed === null
      ? null
      : Math.max(0, Math.ceil(mark.time / 1000) * 1000 - Math.ceil(row.startTime / 1000) * 1000);
    // Этап — разница между соседними известными отметками. Старт для него
    // не нужен; дубли и неверные отметки пропускаются
    const leg = !validRow || startPoint || previousValidTime === null
      ? null
      : Math.max(0, Math.ceil(mark.time / 1000) * 1000 - Math.ceil(previousValidTime / 1000) * 1000);
    const point = pointByCode.get(code);
    const acceptedLeg = acceptedCheckpoint && previousAcceptedTime !== null && mark.time
      ? Math.max(0, Math.ceil(mark.time / 1000) * 1000 - Math.ceil(previousAcceptedTime / 1000) * 1000)
      : null;
    const rogaineLeg = rogainePoint && !repeatMark && previousRogaineTime !== null && mark.time
      ? Math.max(0, Math.ceil(mark.time / 1000) * 1000 - Math.ceil(previousRogaineTime / 1000) * 1000)
      : null;
    const showSpeed = rogaine ? (rogainePoint && !repeatMark) : acceptedCheckpoint;
    const speedLeg = rogaine ? rogaineLeg : acceptedLeg;
    const speedPrevious = rogaine ? previousRogaineCode : previousAcceptedCode;
    const previousPoint = speedPrevious === null ? null : pointByCode.get(speedPrevious);
    let speed = null;
    if (gps && showSpeed && speedLeg !== null && speedLeg > 0 && point && previousPoint) {
      const meters = distanceMeters(previousPoint.latitude, previousPoint.longitude, point.latitude, point.longitude);
      if (meters > 0) speed = formatPace((speedLeg * 1000) / meters);
    }
    let best = null;
    if (!rogaine && fromProtocol && acceptedCheckpoint && previousAcceptedCode !== null && acceptedLeg !== null) {
      const leader = legLeaders.get(`${previousAcceptedCode}>${code}`);
      if (leader) best = `+${formatSplitTime(Math.max(0, acceptedLeg - leader.millis))}\n${leader.nick}`;
    }

    let label;
    if (startPoint) {
      label = '(Старт)';
    } else if (finishPoint) {
      label = 'Финиш';
    } else {
      if (!repeat) number += 1;
      label = `(${code})`;
    }

    const item = document.createElement('div');
    item.className = 'split-row';

    const num = document.createElement('span');
    num.className = 'split-number';
    if (startPoint || finishPoint) num.textContent = '';
    else if (repeat) num.textContent = '';
    else if (noMark) num.textContent = '';
    else num.textContent = number + '.';

    const codeEl = document.createElement('span');
    codeEl.className = 'split-code';
    if (finishPoint && !noMark) {
      num.textContent = 'Финиш';
      num.classList.add('split-finish');
      item.append(num);
    } else {
      codeEl.textContent = noMark ? `${label} нет отметки` : label;
      item.append(num, codeEl);
    }

    const showTimes = !noMark && !repeatMark &&
      (validRow || (finishPoint && mark.time));
    if (showTimes) {
      const times = document.createElement('span');
      times.className = 'split-times';
      const stage = document.createElement('span');
      stage.className = 'split-line';
      stage.textContent = leg === null ? '-' : formatSplitTime(leg);
      const total = document.createElement('span');
      total.className = 'split-line total';
      total.textContent = elapsedRounded === null
        ? '-'
        : formatSplitTime(elapsedRounded);
      times.append(stage, total);
      item.append(times);
    }
    if (repeatMark) {
      const repeatTime = document.createElement('span');
      repeatTime.className = 'split-times';
      repeatTime.textContent = 'дубль';
      item.append(repeatTime);
    }
    const pointScore = rogainePointScore(point);
    const pointsText = rogaine && !repeatMark && !finishPoint && pointScore !== null
      ? formatRogainePoints(pointScore)
      : null;
    if (pointsText) {
      const points = document.createElement('span');
      points.className = 'split-points';
      points.textContent = pointsText;
      item.append(points);
    }
    if (speed || best) {
      const block = document.createElement('div');
      block.className = 'split-speed';
      if (best) {
        const bestLine = document.createElement('span');
        bestLine.className = 'split-speed-best';
        bestLine.textContent = best;
        block.append(bestLine);
      }
      if (speed) {
        const speedLine = document.createElement('span');
        speedLine.className = 'split-speed-value';
        speedLine.textContent = speed;
        block.append(speedLine);
      }
      item.append(block);
    }
    list.append(item);

    if (!noMark && (startPoint || validRow)) {
      previousValidTime = mark.time;
      previousCode = code;
    }
    if (accepted) {
      previousAcceptedCode = code;
      previousAcceptedTime = mark.time;
    }
    if (rogaine && !noMark && (startPoint || (rogainePoint && !repeatMark))) {
      previousRogaineCode = code;
      previousRogaineTime = mark.time;
    }
  });

  const reasonStarts = startAliasCodes(distance);
  const routeCheckpoints = (distance.order || [])
    .map((code) => String(code))
    .filter((code) => !reasonStarts.has(code) && !isFinish(code, false));
  const markedCheckpoints = (row.marks || [])
    .map((mark) => String(mark.code))
    .filter((code) => !reasonStarts.has(code) && !isFinish(code, false));
  const orderBroken = !rogaine && routeCheckpoints.length > 0 &&
    (markedCheckpoints.length !== routeCheckpoints.length ||
      markedCheckpoints.some((code, index) => code !== routeCheckpoints[index]));
  const hasFinishMark = (row.marks || []).some(
    (mark) => isFinish(String(mark.code), rogaine)
  );
  const reasons = [];
  if (!row.startTime) reasons.push('нет старта');
  if (orderBroken) reasons.push('нарушен порядок прохождения КП');
  if (!row.finishTime && !hasFinishMark) reasons.push('нет финиша');
  if (reasons.length) {
    const reason = document.createElement('div');
    reason.className = 'split-reason';
    reason.textContent = `Причина отсутствия результата:\n${reasons.join('\n')}`;
    list.append(reason);
  }

  // Своя отметка: сумма баллов одной строкой под таблицей, не в сводке.
  // Прежнюю строку убираем, иначе при повторном открытии они копились бы
  const oldTotal = $('myMarksTotal');
  if (oldTotal) oldTotal.remove();
  if (!fromProtocol && rogaine) {
    const total = document.createElement('p');
    total.className = 'meta';
    total.id = 'myMarksTotal';
    total.textContent = `Баллы: ${row.total ?? 0}`;
    list.after(total);
  }

  // Карта порядка прохождения — только в сплите участника GPS-рогейна и
  // только если автор разрешил показ пунктов. Дубли в линию не попадают.
  const participantMap = $('participantMap');
  const participantMapTitle = $('participantMapTitle');
  const showParticipantMap = rogaine && fromProtocol && gps &&
    distance.routeVisible !== false;
  if (!showParticipantMap) {
    participantMap.classList.add('hidden');
    participantMapTitle.classList.add('hidden');
    participantMap.textContent = '';
    if (mapState.box === participantMap) mapState.box = null;
  } else {
    const seenCodes = new Set();
    const mapPoints = [];
    const routePoints = [];
    const routeCodes = [];
    const labels = new Map();
    const addMapPoint = (point, dashed) => {
      const code = String(point.code);
      mapPoints.push(Object.assign({}, point, { dashed }));
      labels.set(code, isStart(code, true) || isFinish(code, true) ? null : code);
    };

    displayedMarks.forEach((mark) => {
      const code = String(mark.code);
      if (seenCodes.has(code)) return;
      seenCodes.add(code);
      let point = pointByCode.get(code);
      // Старт мог не храниться отдельным пунктом, а лежать в полях дистанции
      if (!point && isStart(code, true) &&
          Number.isFinite(Number(distance.latitude)) &&
          Number.isFinite(Number(distance.longitude))) {
        point = {
          code,
          latitude: Number(distance.latitude),
          longitude: Number(distance.longitude),
          accuracyMeters: 0
        };
      }
      if (!point || !Number.isFinite(point.latitude) || !Number.isFinite(point.longitude)) return;
      routePoints.push(point);
      routeCodes.push(code);
      addMapPoint(point, false);
    });

    // Все точки дистанции, даже без отметки: они видны, но в путь не входят.
    // Неотмеченные КП рисуются пунктиром.
    (distance.points || []).forEach((point) => {
      const code = String(point.code);
      if (seenCodes.has(code)) return;
      if (!Number.isFinite(point.latitude) || !Number.isFinite(point.longitude)) return;
      const checkpoint = !isStart(code, true) && !isFinish(code, true);
      addMapPoint(point, checkpoint);
    });

    if (!mapPoints.length) {
      participantMap.classList.add('hidden');
      participantMapTitle.classList.add('hidden');
      participantMap.textContent = '';
      if (mapState.box === participantMap) mapState.box = null;
    } else {
      participantMapTitle.classList.remove('hidden');
      participantMap.classList.remove('hidden');
      showMapOn(participantMap, mapPoints, {
        routeCodes,
        labels,
        showRoute: true
      });
    }
  }

  showTab('participant');
}

/* ─────────────────────────── отметки ─────────────────────────── */

/**
 * Коды, которые считаются стартом.
 *
 * Старт и «место старта» — одна точка: кроме кода старта сюда попадают пункты,
 * стоящие в тех же координатах (у события старт может быть записан как
 * обычный пункт, например кодом 3).
 */
function startAliasCodes(distance) {
  const codes = new Set([rogaineMode() ? '01' : '1']);
  const lat = Number((distance || {}).latitude);
  const lon = Number((distance || {}).longitude);
  if (Number.isFinite(lat) && Number.isFinite(lon) && (lat || lon)) {
    ((distance || {}).points || []).forEach((point) => {
      if (!Number.isFinite(point.latitude) || !Number.isFinite(point.longitude)) return;
      if (distanceMeters(lat, lon, point.latitude, point.longitude) < 3) {
        codes.add(String(codeOf(point)));
      }
    });
  }
  return codes;
}

/** Как отмечаются в этой дистанции: «QR» или «GPS» (MarkMode в приложении). */
function qrMode() {
  const distance = (state.event && state.event.distance) || {};
  return String(distance.markMode || '').toUpperCase() === 'QR';
}

function rogaineMode() {
  return Boolean(state.event && state.event.kind === 'rogaine');
}

/** Подпись пункта по правилам Labels.kt: «Старт», «Финиш» или код. */
function labelOf(point) {
  // Принимает и пункт, и сам код: у QR подпись строится по коду из таблички,
  // и без этого номер превращался в пустую строку
  const code = typeof point === 'string' || typeof point === 'number'
    ? String(point)
    : codeOf(point);
  if (isStart(code, rogaineMode())) return 'Старт';
  if (isFinish(code, rogaineMode())) return 'Финиш';
  return String(code);
}

function markedCodes() {
  return new Set(
    state.marks.filter((mark) => !mark.start && !mark.finish).map((mark) => String(mark.code))
  );
}

/** Сколько держится подтверждение отметки, как в приложении. */
const MARKED_MESSAGE_MILLIS = 3000;
/** Сколько ждать уточнения места, прежде чем предложить аварийную отметку. */
const EMERGENCY_WAIT_MILLIS = 10000;
/** Через сколько код считается ушедшим из кадра. */
const CODE_GONE_MILLIS = 1000;
/** Окно, в котором ищем ближайшую точку для отметки на ходу. */
const FIX_WINDOW_MILLIS = 5000;
/** Больше точек в буфере не держим. */
const MAX_RECENT_FIXES = 60;

/** Старт или финиш этот код: подпись и правила у них особые. */
function startOrFinishOf(code) {
  if (isStart(code, rogaineMode())) return 'start';
  if (isFinish(code, rogaineMode())) return 'finish';
  return null;
}

/** Склонение числа: 1 балл, 2 балла, 5 баллов. */
function plural(count, one, few, many) {
  const value = Math.abs(Number(count) || 0) % 100;
  const last = value % 10;
  if (value > 10 && value < 20) return many;
  if (last === 1) return one;
  if (last >= 2 && last <= 4) return few;
  return many;
}

/** Точка в зоне пункта: допуск — погрешность пункта + погрешность приёмника + 5 м. */
function inZone(point, position) {
  if (!point || !position) return false;
  if (!Number.isFinite(point.latitude) || !Number.isFinite(point.longitude)) return false;
  const allowed = (point.accuracyMeters || 0)
    + position.accuracy * GPS_ACCURACY_FACTOR + 5;
  return distanceMeters(position.lat, position.lon, point.latitude, point.longitude) <= allowed;
}

/** Пункт, у которого стоит участник. loose — без ограничения погрешности. */
function findMarkPoint(loose) {
  if (!state.event || !state.position) return null;
  // Координата, полученная до открытия экрана, не должна выбирать пункт:
  // иначе на 1 КП можно отметить старт, у которого стояли раньше
  if (!state.position.at || state.position.at < state.markOpenedAt) return null;
  if (!loose && state.position.accuracy > MAX_ACCURACY_METERS) return null;
  const points = (state.event.distance && state.event.distance.points) || [];
  for (const point of points) {
    if (inZone(point, state.position)) return point;
  }
  return null;
}

/**
 * Ближайшая к пункту точка из последних секунд.
 *
 * Нужна для отметки на ходу: участник мог уже выйти из зоны, пока нажимает.
 * Берём именно ближайший замер, а не последний, и только если он сам не грубее
 * допустимого.
 */
function bestBufferedPoint() {
  if (!state.event || !state.position) return null;
  const now = Date.now();
  const fixes = (state.recentFixes || []).filter(
    (fix) => fix.at >= state.markOpenedAt
      && now - fix.at <= FIX_WINDOW_MILLIS && fix.accuracy > 0
      && fix.accuracy <= MAX_ACCURACY_METERS
  );
  if (!fixes.length) return null;
  const points = (state.event.distance && state.event.distance.points) || [];
  let best = null;
  fixes.forEach((fix) => {
    points.forEach((point) => {
      if (!Number.isFinite(point.latitude) || !Number.isFinite(point.longitude)) return;
      const allowed = (point.accuracyMeters || 0)
        + fix.accuracy * GPS_ACCURACY_FACTOR + 5;
      const distance = distanceMeters(fix.lat, fix.lon, point.latitude, point.longitude);
      if (distance <= allowed && (!best || distance < best.distance)) {
        best = { point, fix, distance };
      }
    });
  });
  return best;
}

/** Подпись отметки до записи: номер пункта, баллы рогейна и дубль. */
function markLabelFor(code) {
  const rogaine = rogaineMode();
  const checkpoint = rogaine && /^[1-9]/.test(String(code));
  const known = state.marks || [];
  const duplicate = checkpoint && known.some((mark) => String(mark.code) === String(code));
  return {
    number: labelOf(code),
    score: checkpoint && !duplicate ? Number(String(code)[0]) : null,
    duplicate,
    total: checkpoint
      ? rogainePoints([...known, { code: String(code), time: 0 }])
      : null,
  };
}

/** Исход отметки: те же слова, что в приложении. */
function outcomeText(kind) {
  return {
    recorded: 'Отметка записана',
    finish: 'Вы уже финишировали',
    start: 'Вначале отметьте старт на выбранной дистанции',
    foreign: 'Код другой дистанции',
    unknown: 'Это не код контрольного пункта — или не вашей дистанции',
    skipped: 'Код пропущен',
  }[kind] || '';
}

/** Крупное подтверждение отметки: баннер, вспышка рамки и толчок кнопки. */
function showMarkConfirmation(label, time) {
  const banner = $('markBanner');
  if (!banner) return;
  $('markBannerTitle').textContent = 'ОТМЕТКА ЗАПИСАНА';
  const number = label && label.number ? label.number : '';
  const duplicate = label && label.duplicate ? ' · дубль' : '';
  $('markBannerDetail').textContent = `${number}${duplicate} · ${formatClock(time)}`;

  banner.classList.remove('hidden');
  banner.classList.remove('show');
  void banner.offsetWidth;
  banner.classList.add('show');
  clearTimeout(state.markBannerTimer);
  state.markBannerTimer = setTimeout(() => {
    banner.classList.remove('show');
    setTimeout(() => banner.classList.add('hidden'), 260);
  }, 4000);

  const flash = $('markFlash');
  if (flash) {
    flash.classList.remove('show');
    void flash.offsetWidth;
    flash.classList.add('show');
  }

  const circle = $('bigMark');
  if (circle) {
    circle.classList.remove('mark-pop');
    void circle.offsetWidth;
    circle.classList.add('mark-pop');
  }
}

/** Показать исход на 3 секунды и подписи отметки рогейна. */
function showOutcome(kind, label, code) {
  const text = $('markOutcome');
  const lines = [outcomeText(kind)];

  // У записанной отметки рогейна сразу под исходом — номер пункта, баллы
  // и сумма: одна строка на каждое значение, без отдельных элементов,
  // которые могли остаться скрытыми
  if (kind === 'recorded' && label && rogaineMode()) {
    lines.push(label.number);
    if (label.duplicate) {
      lines.push('дублирующая отметка, баллов нет');
    } else if (label.score !== null) {
      lines.push(`${label.score} ${plural(label.score, 'балл', 'балла', 'баллов')}`);
    }
    if (label.total !== null) {
      lines.push(`итого: ${label.total} ${plural(label.total, 'балл', 'балла', 'баллов')}`);
    }
  }

  text.textContent = lines.join('\n');
  text.classList.remove('hidden');

  // Дублируем исход всплывающей строкой: она видна при любом размере окна
  // камеры и не зависит от верстки нижнего блока
  if (kind === 'recorded' && rogaineMode() && label) {
    setStatus(lines.join(' · '), 'good');
    // Итог дублируем прямо под номером пункта в панели: туда смотрит участник
    state.outcomeHints = lines.slice(1).join('\n');
    state.outcomeUntil = Date.now() + MARKED_MESSAGE_MILLIS;
    const hints = $('qrHints');
    hints.textContent = state.outcomeHints;
    hints.classList.remove('hidden');
  }
  text.classList.toggle('error', kind !== 'recorded' && kind !== 'skipped');
  $('markLabels').classList.add('hidden');

  if (kind === 'skipped') setStatus(outcomeText(kind), 'good');

  clearTimeout(state.outcomeTimer);
  state.outcomeTimer = setTimeout(() => {
    text.classList.add('hidden');
  }, MARKED_MESSAGE_MILLIS);
}

/** Подсказка под кнопкой: порядок важнее — отказ, грубая точность, старт/финиш, режим. */
function renderHint(point, rough, auto) {
  const hint = $('markHint');
  hint.classList.remove('error');

  if (state.manualRefused) {
    hint.textContent = 'Включена автоматическая отметка: нажимать не нужно. '
      + 'Чтобы отмечаться вручную, выключите «Автоматическую отметку» в настройках.';
    hint.classList.add('error');
    return;
  }
  if (rough) {
    hint.textContent = `Ждём точное местоположение: погрешность больше ${MAX_ACCURACY_METERS} метров. `
      + 'Отметка включится сама, как только приёмник уточнит место.';
    return;
  }
  // Слова про ручной старт и финиш нужны только при включённой
  // автоматической отметке: в ручном режиме это и так очевидно
  if (point && auto) {
    const kind = startOrFinishOf(codeOf(point));
    if (kind === 'start') {
      hint.textContent = 'Старт отмечается только вручную — нажмите кнопку';
      return;
    }
    if (kind === 'finish') {
      hint.textContent = 'Финиш отмечается только вручную — нажмите кнопку';
      return;
    }
  }
  hint.textContent = auto
    ? 'Подойдите к пункту — отметка поставится сама, нажимать не нужно'
    : 'Кнопка станет зелёной у пункта — тогда нажмите';
}

/** Стрелка на выбранный КП: только GPS, только с разрешения автора и участника. */
function updateHintArrow(distance, position, point) {
  const row = $('hintTargetRow');
  const select = $('hintTarget');
  const arrow = $('hintArrow');
  const label = $('markButtonLabel');
  const hintText = $('hintText');
  const enabled = Boolean(distance && distance.hintsAllowed) && Boolean(settings().hints) && !qrMode();
  row.classList.toggle('hidden', !enabled);
  hintText.classList.toggle('hidden', !enabled);
  if (!enabled) {
    arrow.classList.add('hidden');
    label.classList.remove('hidden');
    state.hintBearing = null;
    return;
  }
  // Только пункты этого события, без повторов
  const codes = [...new Set((distance.points || []).map((item) => String(codeOf(item))))]
    .sort((left, right) => left.localeCompare(right, 'ru', { numeric: true }));
  // Список перестраиваем только при смене набора КП, иначе выбор мигает
  const signature = codes.join('|');
  if (select.dataset.signature !== signature) {
    const currentValue = select.value;
    select.textContent = '';
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = 'Без подсказки';
    select.append(placeholder);
    codes.forEach((item) => {
      const option = document.createElement('option');
      option.value = item;
      option.textContent = labelOf(item);
      select.append(option);
    });
    if (codes.includes(currentValue)) select.value = currentValue;
    select.dataset.signature = signature;
  }
  if (!codes.includes(select.value)) {
    let stored = '';
    try {
      stored = localStorage.getItem(hintTargetKey(state.event && state.event.id)) || '';
    } catch (error) {
      // приватный режим
    }
    select.value = codes.includes(stored) ? stored : '';
  }
  const code = select.value;
  const target = (distance.points || []).find((item) => String(codeOf(item)) === code);
  if (!target || !position || point || !Number.isFinite(target.latitude) || !Number.isFinite(target.longitude)) {
    arrow.classList.add('hidden');
    label.classList.remove('hidden');
    hintText.textContent = '';
    state.hintBearing = null;
    return;
  }
  const meters = Math.round(distanceMeters(position.lat, position.lon, target.latitude, target.longitude));
  const bearing = bearingDegrees(position.lat, position.lon, target.latitude, target.longitude);
  const turn = ((bearing - state.heading + 540) % 360) - 180;
  state.hintBearing = bearing;
  hintText.textContent = `${labelOf(code)} · ${meters} м · ${Math.round(bearing)}°`;
  $('hintArrowPointer').style.transform = `rotate(${turn}deg)`;
  arrow.classList.remove('hidden');
  label.classList.add('hidden');
}

/** Отрисовка экрана отметки по состоянию: GPS и QR. */
function renderMark() {
  const event = state.event;
  const auto = Boolean(settings().autoMark);
  const mode = $('markMode');
  mode.textContent = auto ? 'Отметка автоматическая' : 'Отметка ручная';
  mode.classList.toggle('auto', auto);

  if (!event) {
    $('markTitle').textContent = 'Сначала активируйте событие';
    $('markAccuracy').textContent = 'Выберите событие в облаке.';
    $('markReady').classList.add('hidden');
    setCircle(null, 'Подойдите к пункту', false);
    renderHint(null, false, auto);
    return;
  }

  const distance = event.distance || {};
  const scanning = qrMode();
  $('markTitle').textContent = distance.name || 'Событие';
  $('qrBox').classList.toggle('hidden', !scanning);
  document.querySelector('.mark-center').classList.toggle('hidden', scanning);

  if (scanning) {
    $('markAccuracy').textContent = identity().nick || 'Профиль не заполнен';
    $('markReady').classList.add('hidden');
    $('markHint').classList.remove('hidden');
    renderHint(null, false, auto);
    $('markHint').textContent = auto
      ? 'Наведите камеру на QR-код — отметка поставится сама, нажимать не нужно'
      : 'Наведите камеру на QR-код и нажмите «ОТМЕТИТЬ»';
    renderQrConfirm();
    return;
  }

  const position = state.position;
  if (position) {
    const accuracy = Math.round(position.accuracy * 10) / 10;
    $('markAccuracy').textContent = `Погрешность: ${String(accuracy).replace('.', ',')} м`;
  } else {
    $('markAccuracy').textContent = 'Координаты пока не получены';
  }

  const current = findMarkPoint(false);
  const buffered = current ? null : bestBufferedPoint();
  const point = current || (buffered && buffered.point) || null;
  const pointFix = current ? null : (buffered && buffered.fix) || null;
  state.candidate = point;
  state.candidateFix = pointFix;
  // Грубая точность важна, только когда зачётной точки нет вовсе
  const rough = !point && Boolean(position) && position.accuracy > MAX_ACCURACY_METERS;

  const ready = $('markReady');
  if (!position) {
    ready.textContent = 'Ждём сигнал GPS';
    ready.classList.remove('hidden', 'ok');
  } else if (rough) {
    ready.textContent = `Точность пока грубая: ±${Math.round(position.accuracy)} м`;
    ready.classList.remove('hidden', 'ok');
  } else if (point) {
    ready.textContent = pointFix
      ? `Готово — по точке ${Math.max(1, Math.round((Date.now() - pointFix.at) / 1000))} с назад`
      : 'Готово — можно отмечать';
    ready.classList.remove('hidden');
    ready.classList.add('ok');
  } else {
    ready.classList.add('hidden');
  }

  if (point) setCircle(point, labelOf(codeOf(point)), true);
  else setCircle(null, 'Подойдите к пункту', false);
  updateHintArrow(distance, position, point);

  // Автоматическая отметка: одна на пункт, старт и финиш не автоматизируются.
  // Ближайшая точка из буфера тоже годится: участник мог уже выйти из зоны
  const code = point ? codeOf(point) : null;
  const kind = point ? startOrFinishOf(code) : null;
  if (auto && code && !kind) {
    if (state.autoMarked !== code) {
      state.autoMarked = code;
      state.manualRefused = false;
      markByCode(code);
    }
  } else {
    // Ушли с пункта, встали на старт/финиш или выключили автоотметку:
    // ключ сбрасывается, как autoMarkKey в Android
    state.autoMarked = null;
    if (!auto) state.manualRefused = false;
  }

  handleEmergency(point, position, rough);
  renderHint(point, rough, auto);
}

/** Кнопка отметки: цвет и подпись зависят от того, можно ли отмечать. */
function setCircle(point, label, ready) {
  const circle = $('bigMark');
  $('markButtonLabel').textContent = label;
  circle.classList.toggle('ready', Boolean(ready));
  circle.disabled = !ready;
}

/** Нажатие круглой кнопки. */
function markCandidate() {
  const auto = Boolean(settings().autoMark);
  const point = state.candidate;
  if (!point || !state.event) {
    if (state.marks.some((mark) => mark.finish)) showOutcome('finish');
    return;
  }

  const code = codeOf(point);
  const kind = startOrFinishOf(code);
  // Автоматическая отметка включена: ручная не выполняется, экран объясняет
  if (auto && !kind) {
    state.manualRefused = true;
    renderMark();
    return;
  }
  state.manualRefused = false;
  markByCode(code);
}

/**
 * Оставляет только отметки текущего прохода: после последнего старта
 * и до первого финиша.
 *
 * Правило приложения: новый старт стирает прежние отметки, а после финиша
 * ничего не записывается. Чистка нужна и для отметок, записанных старыми
 * сборками, где сброса ещё не было.
 */
function sanitizeMarks() {
  const marks = state.marks || [];
  let startAt = -1;
  marks.forEach((mark, index) => {
    if (mark.start) startAt = index;
  });
  // Старт стирает всё до него; отметки после финиша сохраняются, но в
  // результат не идут — их отсекает attemptMarks
  const cleaned = startAt >= 0 ? marks.slice(startAt) : marks;
  if (cleaned.length !== marks.length || startAt > 0) {
    state.marks = cleaned;
    saveMarks();
  }
  return cleaned;
}

/** Запись отметки: одно правило и одни слова для кнопки, автоматики и QR. */
function clearMapReturnTimer() {
  if (state.mapReturnTimer) {
    clearTimeout(state.mapReturnTimer);
    state.mapReturnTimer = null;
  }
}

/** Возврат с отметки на ту же полноэкранную карту. */
function returnToFullMap() {
  clearMapReturnTimer();
  state.returnToMap = false;
  $('markReturn').classList.add('hidden');
  showTab('detail');
  const box = $('detailMap');
  mapState.box = box;
  mapState.fullscreen = true;
  box.classList.remove('hidden');
  box.classList.add('fullscreen');
  redrawMap();
  syncWakeLock();
}

/** Отсчёт 3, 2, 1 после успешной GPS-отметки. */
function scheduleMapReturn(auto) {
  if (!state.returnToMap) return;
  if (auto && state.autoReturnUsed) return;
  if (auto) state.autoReturnUsed = true;
  clearMapReturnTimer();
  let seconds = 3;
  const label = $('markReturn');
  const tick = () => {
    if (!state.returnToMap) return;
    if (seconds > 0) {
      label.textContent = `Возврат к карте через ${seconds}`;
      label.classList.remove('hidden');
      seconds -= 1;
      state.mapReturnTimer = setTimeout(tick, 1000);
    } else {
      returnToFullMap();
    }
  };
  tick();
}

function markByCode(code, options = {}) {
  // Время — только момент отметки. Буфер GPS даёт координаты, но не время
  const time = Date.now();
  const start = isStart(code, rogaineMode());
  const finish = isFinish(code, rogaineMode());

  const label = markLabelFor(code);
  if (start) {
    // Новая отметка старта начинает протокол заново
    state.marks = [{ code, time, start: true, finish: false }];
  } else {
    state.marks.push({ code, time, start: false, finish: Boolean(finish) });
  }
  // Буфер относится к только что записанной отметке: следующая точка
  // должна прийти уже после неё
  state.recentFixes = [];
  state.candidateFix = null;
  state.autoMarked = options.auto ? String(code) : state.autoMarked;
  saveMarks();
  playMarkSound();
  renderMark();
  showOutcome('recorded', label);
  showMarkConfirmation(label, time);
  scheduleMapReturn(Boolean(options.auto));

  if (finish && settings().autoSend && identity().nick && identity().code.length >= 6) {
    sendResult();
  }
  return 'recorded';
}

/** Аварийная отметка: стоим в зоне 10 секунд при грубой погрешности. */
function handleEmergency(point, position, rough) {
  const loose = rough ? findMarkPoint(true) : null;
  const key = loose ? String(codeOf(loose)) : null;
  const dialog = $('emergencyDialog');

  if (key === null) {
    state.emergencyKey = null;
    state.emergencyDismissed = false;
    dialog.classList.add('hidden');
    return;
  }
  if (state.emergencyKey !== key) {
    state.emergencyKey = key;
    state.emergencyAt = Date.now();
    state.emergencyDismissed = false;
    dialog.classList.add('hidden');
    return;
  }
  if (state.emergencyDismissed || dialog.classList.contains('hidden') === false) return;

  if (Date.now() - state.emergencyAt >= EMERGENCY_WAIT_MILLIS) {
    const pointCoords = { lat: loose.latitude, lon: loose.longitude };
    const meters = distanceMeters(pointCoords.lat, pointCoords.lon, position.lat, position.lon);
    $('emergencyText').textContent =
      `Приёмник не может уточнить место: погрешность ${Math.round(position.accuracy)} метров, `
      + `а до пункта ${Math.round(meters)} метров. Обычно при такой погрешности отметка не ставится — `
      + 'рядом с пунктом оказался бы участок в десятки метров.\n\n'
      + 'Вы стоите внутри зоны пункта, посчитанной по этой погрешности, поэтому отметку можно '
      + 'поставить вручную. Запись будет сделана, но место определено грубо: при проверке организатор '
      + 'увидит это по погрешности.\n\n'
      + 'Лучше отойти от деревьев и стен и подождать уточнения. Если ждать нечего — подтвердите отметку.';
    $('emergencyText').style.whiteSpace = 'pre-line';
    state.emergencyPoint = codeOf(loose);
    dialog.classList.remove('hidden');
  }
}

/** Сканер QR: камера и BarcodeDetector, отметка ставится сама. */
let qrStream = null;
let qrTimer = null;
let qrBusy = false;

function startQrScanner() {
  if (qrTimer !== null) return;
  const video = $('qrVideo');

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    setStatus('Камера недоступна в этом браузере', 'error');
    return;
  }

  // В Chrome на Android есть встроенный BarcodeDetector, в Safari его нет —
  // там работает резервный декодер jsQR
  const native = 'BarcodeDetector' in window;
  if (!native && typeof jsQR === 'undefined') {
    setStatus('Камера есть, но читать QR этот браузер не умеет', 'error');
    return;
  }

  navigator.mediaDevices
    .getUserMedia({ video: { facingMode: 'environment' } })
    .then((stream) => {
      qrStream = stream;
      video.srcObject = stream;
      video.play().catch(() => {});
      if (native) {
        const detector = new BarcodeDetector({ formats: ['qr_code'] });
        qrTimer = setInterval(() => {
          detectOnce(detector, video);
          checkQrGone();
        }, 250);
      } else {
        qrTimer = setInterval(() => {
          detectWithJsQr(video);
          checkQrGone();
        }, 250);
      }
    })
    .catch(() => setStatus('Камера недоступна: проверьте разрешение', 'error'));
}

/** Резервный путь для iPhone: кадр в canvas и разбор через jsQR. */
const qrCanvas = document.createElement('canvas');

function detectWithJsQr(video) {
  if (qrBusy || !video.videoWidth) return;
  qrBusy = true;

  const width = Math.min(640, video.videoWidth);
  const height = Math.round(video.videoHeight * (width / video.videoWidth));
  qrCanvas.width = width;
  qrCanvas.height = height;
  const context = qrCanvas.getContext('2d');
  context.drawImage(video, 0, 0, width, height);

  try {
    const image = context.getImageData(0, 0, width, height);
    const found = jsQR(image.data, width, height, { inversionAttempts: 'dontInvert' });
    qrBusy = false;
    if (found && found.data) handleQrText(found.data);
  } catch (error) {
    qrBusy = false;
  }
}

function detectOnce(detector, video) {
  if (qrBusy || !video.videoWidth) return;
  qrBusy = true;
  detector
    .detect(video)
    .then((codes) => {
      qrBusy = false;
      if (codes && codes.length) handleQrText(codes[0].rawValue);
    })
    .catch(() => {
      qrBusy = false;
    });
}

/** Разбор кода с камеры: показываем подтверждение, отметка — по кнопке. */
function handleQrText(raw) {
  if (!state.event || !qrMode()) return;
  const distance = state.event.distance || {};
  const owner = distance.ownerId || (state.event.entry || {}).ownerId || '';
  const parsed = parsePointQr(raw, owner, rogaineMode());

  let code = null;
  let foreign = false;
  if (parsed.error === 'other-kind' || parsed.error === 'foreign') {
    foreign = true;
  } else if (!parsed.error) {
    code = String(parsed.code);
    // В QR коды двузначные («01», «02», «57»), а в базе ориентирования числа
    // без ведущего нуля: «02» — это финиш 2, «01» — старт (3 или 1).
    // Без приведения верный код финиша искали строкой «02» и не находили
    if (!rogaineMode() && /^[0-9]+$/.test(code)) {
      const numeric = String(Number(code));
      if (numeric === '1') {
        const hasStart = (distance.points || []).some((item) => String(codeOf(item)) === '3');
        code = hasStart ? '3' : '1';
      } else {
        code = numeric;
      }
    }
    if (!(distance.points || []).some((item) => String(codeOf(item)) === code)) {
      code = null;
      foreign = true;
    }
  }

  // До отметки известен только номер пункта. Баллы и сумму не считаем вовсе:
  // сумма обязана измениться ровно после записи, а не при наведении камеры
  const label = code
    ? { code, number: labelOf(code), score: null, duplicate: false, total: null }
    : null;
  state.pendingQr = { raw, code, label, foreign, seenAt: Date.now() };
  state.manualRefused = false;
  state.outcomeHints = '';
  renderQrConfirm();

  // Автоматическая отметка: код в кадре — отмечаемся без нажатия, один раз на код.
  // Старт и финиш автоматика не ставит.
  if (settings().autoMark && label && !startOrFinishOf(code) && state.autoQrCode !== code) {
    state.autoQrCode = code;
    markByCode(code, { auto: true });
  }
}

/** Панель подтверждения QR: подпись пункта, предупреждение и кнопки. */
function renderQrConfirm() {
  const box = $('qrConfirm');
  if (!box) return;
  const pending = state.pendingQr;
  if (!qrMode() || !pending) {
    box.classList.add('hidden');
    $('qrHints').classList.add('hidden');
    return;
  }

  const label = pending.label;
  $('qrLabel').textContent = label ? label.number : '';
  const warning = $('qrWarning');
  const auto = Boolean(settings().autoMark);

  let text = '';
  if (!label) {
    text = pending.foreign
      ? 'Код другой дистанции'
      : 'Это не код контрольного пункта — или не вашей дистанции';
  } else if (auto) {
    const kind = startOrFinishOf(label.code);
    if (kind === 'start') text = 'Старт отмечается только вручную: нажмите «Отметить»';
    if (kind === 'finish') text = 'Финиш отмечается только вручную: нажмите «Отметить»';
    if (!kind) text = 'Включена автоматическая отметка: отмечать вручную не нужно';
  }
  warning.textContent = text;
  warning.classList.toggle('hidden', !text);
  $('qrMark').disabled = !label;

  // До отметки показываем ТОЛЬКО номер пункта. После записи под номером
  // ещё 3 секунды висят баллы и «итого» — так же, как подпись отметки
  // в приложении остаётся на экране
  const hints = $('qrHints');
  if (state.outcomeHints && state.outcomeUntil > Date.now()) {
    hints.textContent = state.outcomeHints;
    hints.classList.remove('hidden');
  } else {
    state.outcomeHints = '';
    hints.classList.add('hidden');
  }

  box.classList.remove('hidden');
}

/** Код ушёл из кадра — подтверждение и кнопки убираем, как в приложении. */
function checkQrGone() {
  if (!state.pendingQr) return;
  if (Date.now() - state.pendingQr.seenAt >= CODE_GONE_MILLIS) {
    state.pendingQr = null;
    state.autoQrCode = null;
    state.manualRefused = false;
    renderQrConfirm();
  }
}

function stopQrScanner() {
  if (qrTimer !== null) {
    clearInterval(qrTimer);
    qrTimer = null;
  }
  if (qrStream) {
    qrStream.getTracks().forEach((track) => track.stop());
    qrStream = null;
  }
}

function stopWatch() {
  if (state.watchId !== null && navigator.geolocation) {
    navigator.geolocation.clearWatch(state.watchId);
    state.watchId = null;
  }
}

/** Единое правило периода для активации, экрана отметки и карты. */
function markingPeriodBlock(source) {
  const data = source || {};
  const period = periodState(data);
  if (period === 'BEFORE') return { before: true, time: data.startTime };
  if (period === 'AFTER') return { before: false, time: data.finishTime };
  return null;
}

function showPeriodWarning(before, time) {
  const box = $('periodWarning');
  // Карта открыта на экране события: переносим предупреждение из скрытого
  // экрана отметки в body, иначе оно не покажется.
  if (box && box.parentElement && box.parentElement.id === 'markScreen') {
    document.body.append(box);
  }
  $('periodWarningTitle').textContent = before
    ? 'Событие ещё не началось'
    : 'Событие уже закончилось';
  $('periodWarningText').textContent = before
    ? `Отметка станет доступна ${formatDate(time)}.`
    : `Событие закончилось ${formatDate(time)}.`;
  $('periodWarning').classList.remove('hidden');
}

function locationHintForBrowser() {
  const ua = navigator.userAgent || '';
  if (/iPhone|iPad|iPod/i.test(ua)) {
    return 'Настройки → Safari → Геолокация → Разрешить. Также включите «Службы геолокации» в настройках iPhone.';
  }
  if (/Chrome/i.test(ua) && /Android/i.test(ua)) {
    return 'Настройки телефона → Геолокация → Включить. Затем разрешите геолокацию для этого сайта в Chrome.';
  }
  return 'Включите службы геолокации в настройках устройства и разрешите геолокацию для этого сайта в браузере.';
}

function showLocationWarning(reason) {
  const box = $('locationWarning');
  if (!box) return;
  const denied = reason === 'denied';
  $('locationWarningTitle').textContent = denied
    ? 'Доступ к геолокации запрещён'
    : 'Геолокация выключена';
  $('locationWarningText').textContent = locationHintForBrowser();
  $('locationEnable').textContent = 'Включить';
  box.classList.remove('hidden');
}

function hideLocationWarning() {
  const box = $('locationWarning');
  if (box) box.classList.add('hidden');
}

async function checkLocationAccess() {
  if (!navigator.geolocation) {
    showLocationWarning('unavailable');
    return;
  }
  let probe = true;
  try {
    if (navigator.permissions && navigator.permissions.query) {
      const permission = await navigator.permissions.query({ name: 'geolocation' });
      if (permission.state === 'denied') return showLocationWarning('denied');
      // При вопросе браузер сам покажет разрешение после startWatch.
      if (permission.state === 'prompt') probe = false;
    }
  } catch (error) {
    // Safari может не поддерживать запрос разрешения — проверим запросом GPS
  }
  if (!probe) return;
  // Если разрешение уже выдано, а службы геолокации выключены, ошибка
  // приходит быстро; не ждём 20 секунд основного watch.
  navigator.geolocation.getCurrentPosition(
    hideLocationWarning,
    (error) => {
      if (error && (error.code === 1 || error.code === 2)) {
        showLocationWarning(error.code === 1 ? 'denied' : 'unavailable');
      }
    },
    { enableHighAccuracy: true, maximumAge: 0, timeout: 4000 }
  );
}

function startWatch() {
  if (state.watchId !== null || !navigator.geolocation) return;
  state.watchId = navigator.geolocation.watchPosition(
    (position) => {
      state.position = {
        lat: position.coords.latitude,
        lon: position.coords.longitude,
        accuracy: position.coords.accuracy,
        at: Date.now(),
      };
      // Грубые замеры сразу отбрасываем: при открытии экрана приёмник часто
      // даёт 40–80 м, и такие точки не должны попадать в буфер
      if (position.coords.accuracy > 0 && position.coords.accuracy <= MAX_ACCURACY_METERS) {
        const now = Date.now();
        state.recentFixes = (state.recentFixes || [])
          .filter((fix) => fix.at >= state.markOpenedAt
            && now - fix.at <= FIX_WINDOW_MILLIS)
          .concat({
            lat: position.coords.latitude,
            lon: position.coords.longitude,
            accuracy: position.coords.accuracy,
            at: now,
          })
          .slice(-MAX_RECENT_FIXES);
      }
      hideLocationWarning();
      renderMark();
    },
    (error) => {
      // Снимаем зависший watch: иначе кнопка повторного запроса не сработает
      stopWatch();
      if (error && (error.code === 1 || error.code === 2)) {
        showLocationWarning(error.code === 1 ? 'denied' : 'unavailable');
      }
      if (error && error.code === 1) {
        $('markAccuracy').textContent =
          'Геолокация запрещена. Настройки → Конфиденциальность → '
          + 'Службы геолокации → Safari Websites → Разрешить и включить точную геопозицию.';
      } else {
        $('markAccuracy').textContent = 'GPS недоступен: ' + error.message;
      }
      $('gpsRetry').classList.remove('hidden');
    },
    { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 }
  );
}

/** Звук отметки: тот же файл, что в Android (res/raw/mark_success.ogg). */
const MARK_SOUND_URL = 'sounds/mark_success.wav';
let markAudioContext = null;
let markSoundBuffer = null;
let markSoundLoading = false;

function markAudio() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  if (!markAudioContext) {
    try {
      markAudioContext = new AudioCtx();
    } catch (error) {
      return null;
    }
  }
  return markAudioContext;
}

async function loadMarkSound(context) {
  if (!context || markSoundBuffer || markSoundLoading) return;
  markSoundLoading = true;
  try {
    const response = await fetch(MARK_SOUND_URL);
    if (!response.ok) throw new Error('sound');
    const data = await response.arrayBuffer();
    markSoundBuffer = await context.decodeAudioData(data);
  } catch (error) {
    // Остаётся запасной синтезированный сигнал
  } finally {
    markSoundLoading = false;
  }
}

/** Разблокировка звука на iOS: до первого касания AudioContext спит. */
function unlockMarkSound() {
  const context = markAudio();
  if (!context) return;
  if (context.state === 'suspended') context.resume().catch(() => {});
  loadMarkSound(context);
}

function playFallbackSound(context) {
  const oscillator = context.createOscillator();
  const gain = context.createGain();
  oscillator.frequency.value = 880;
  gain.gain.value = 0.15;
  oscillator.connect(gain).connect(context.destination);
  oscillator.start();
  oscillator.stop(context.currentTime + 0.12);
}

/** Звук и вибрация при отметке — как MarkSoundPlayer и MarkVibrationPlayer. */
function playMarkSound() {
  const current = settings();
  if (current.sound) {
    const context = markAudio();
    if (context) {
      const play = () => {
        try {
          if (markSoundBuffer) {
            const source = context.createBufferSource();
            source.buffer = markSoundBuffer;
            source.connect(context.destination);
            source.start();
          } else {
            loadMarkSound(context);
            playFallbackSound(context);
          }
        } catch (error) {
          // Звук не обязателен: отметка всё равно записана
        }
      };
      if (context.state === 'running') {
        play();
      } else {
        context.resume().then(play).catch(() => {});
      }
    }
  }
  if (current.vibration && navigator.vibrate) navigator.vibrate(60);
}

// Safari разрешает звук только после касания. Разблокируем при первом действии
['pointerdown', 'touchstart', 'keydown'].forEach((event) => {
  window.addEventListener(event, unlockMarkSound, { once: true, passive: true });
});

/* ─────────────────────────── профиль и отправка ─────────────────────────── */

function identity() {
  const saved = readJson(STORAGE.identity, { nick: '', code: '' });
  return { nick: String(saved.nick || '').trim(), code: String(saved.code || '').trim().toUpperCase() };
}

/** Состояние отправки на экране дистанции; на профиле её больше нет. */
function updateSendState() {
  const button = $('detailSend');
  if (!button) return;
  // Как в Android: отправить можно любые отметки, даже без финиша.
  // Статус результата решит протокол — DNS, DNF или DSQ
  button.disabled = !state.event || state.marks.length === 0;
}

/** Время трека: без зоны не принимаем — иначе появятся сдвиги. */
function parseTrackTime(value) {
  const text = String(value || '').trim();
  if (!/[zZ]|[+-]\d{2}:?\d{2}$/.test(text)) return null;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

/** FIT в точки: только записи record с временем и координатами. */
function parseFitTrack(bytes) {
  if (bytes.length < 12) return [];
  const magic = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
  if (magic !== '.FIT') return [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerSize = bytes[0];
  const dataSize = view.getInt32(4, true);
  if (headerSize < 12 || dataSize <= 0) return [];
  const end = Math.min(bytes.length, headerSize + dataSize);
  const definitions = new Map();
  const points = [];
  let offset = headerSize;

  const u16 = (pos, big) => big ? view.getUint16(pos, false) : view.getUint16(pos, true);
  const u32 = (pos, big) => big ? view.getUint32(pos, false) : view.getUint32(pos, true);

  while (offset < end) {
    const header = bytes[offset];
    offset += 1;
    if (header & 0x40) {
      if (offset + 5 > end) break;
      const localType = header & 0x0F;
      const big = bytes[offset + 1] === 1;
      let cursor = offset + 4;
      const count = bytes[cursor];
      cursor += 1;
      const fields = [];
      for (let index = 0; index < count && cursor + 3 <= end; index += 1) {
        fields.push({ number: bytes[cursor], size: bytes[cursor + 1] });
        cursor += 3;
      }
      definitions.set(localType, fields);
      if (cursor < end) {
        const devCount = bytes[cursor];
        cursor += 1 + devCount * 3;
      }
      offset = Math.min(cursor, end);
      continue;
    }
    const fields = definitions.get(header & 0x0F);
    if (!fields) break;
    let cursor = offset;
    let timestamp = null;
    let lat = null;
    let lon = null;
    fields.forEach((field) => {
      if (cursor + field.size > end) return;
      if (field.number === 253) timestamp = u32(cursor, false);
      if (field.number === 0) lat = view.getInt32(cursor, true);
      if (field.number === 1) lon = view.getInt32(cursor, true);
      cursor += field.size;
    });
    offset = cursor;
    if (timestamp && lat !== null && lon !== null) {
      points.push({
        lat: lat * (180 / 2147483648),
        lon: lon * (180 / 2147483648),
        time: (timestamp + 631065600) * 1000
      });
    }
  }
  return points;
}

async function parseTrackFile(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length >= 12 && bytes[8] === 46 && bytes[9] === 70
    && bytes[10] === 73 && bytes[11] === 84) {
    return parseFitTrack(bytes);
  }
  return parseTrackText(new TextDecoder().decode(bytes));
}

/** GPX, TCX и KML (gx:Track) в один список точек. */
function parseTrackText(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) return [];
  const points = [];

  doc.querySelectorAll('trkpt').forEach((node) => {
    const lat = Number(node.getAttribute('lat'));
    const lon = Number(node.getAttribute('lon'));
    const time = parseTrackTime(node.querySelector('time')?.textContent);
    if (Number.isFinite(lat) && Number.isFinite(lon) && time !== null) {
      points.push({ lat, lon, time });
    }
  });

  doc.querySelectorAll('Trackpoint').forEach((node) => {
    const lat = Number(node.querySelector('LatitudeDegrees')?.textContent);
    const lon = Number(node.querySelector('LongitudeDegrees')?.textContent);
    const time = parseTrackTime(node.querySelector('Time')?.textContent);
    if (Number.isFinite(lat) && Number.isFinite(lon) && time !== null) {
      points.push({ lat, lon, time });
    }
  });

  const when = Array.from(doc.getElementsByTagNameNS('*', 'when'));
  const coord = Array.from(doc.getElementsByTagNameNS('*', 'coord'));
  if (when.length && coord.length) {
    const count = Math.min(when.length, coord.length);
    for (let index = 0; index < count; index += 1) {
      const parts = String(coord[index].textContent || '').trim().split(/\s+/);
      const lon = Number(parts[0]);
      const lat = Number(parts[1]);
      const time = parseTrackTime(when[index].textContent);
      if (Number.isFinite(lat) && Number.isFinite(lon) && time !== null) {
        points.push({ lat, lon, time });
      }
    }
  }

  return points.sort((left, right) => left.time - right.time);
}

/** Отметки из трека по той же зоне, что и GPS-отметка, с погрешностью 10 м. */
function bestTrackFix(point, track, after, finish) {
  let best = null;
  track.forEach((fix) => {
    if (fix.time <= after || fix.time > finish) return;
    if (!inZone(point, { lat: fix.lat, lon: fix.lon, accuracy: 10 })) return;
    const distance = distanceMeters(
      Number(point.latitude), Number(point.longitude), fix.lat, fix.lon
    );
    if (!best || distance < best.distance
      || (distance === best.distance && fix.time < best.fix.time)) {
      best = { fix, distance };
    }
  });
  return best ? best.fix : null;
}

function hasOutsideMarks(event, track) {
  const distance = event.distance || {};
  const entry = event.entry || {};
  const start = Number(entry.startTime) || 0;
  const finish = Number(entry.finishTime) || 0;
  const points = distance.points || [];
  return track.some((fix) => (fix.time < start || fix.time > finish)
    && points.some((point) => inZone(point, {
      lat: fix.lat, lon: fix.lon, accuracy: 10
    })));
}

function trackMarks(event, track) {
  const distance = event.distance || {};
  const entry = event.entry || {};
  const start = Number(entry.startTime) || 0;
  const finish = Number(entry.finishTime) || 0;
  const points = distance.points || [];
  const byCode = new Map(points.map((point) => [String(codeOf(point)), point]));
  const order = (distance.order || []).map(String);
  const startCode = order.find((code) => isStart(code, false))
    || points.map((point) => String(codeOf(point))).find((code) => isStart(code, false));
  const startPoint = startCode ? byCode.get(startCode) : null;
  if (!startPoint) return [];

  const others = points.filter((point) => !isStart(String(codeOf(point)), false));
  const firstOther = track.find((fix) => fix.time >= start && fix.time <= finish
    && others.some((point) => inZone(point, { lat: fix.lat, lon: fix.lon, accuracy: 10 })));
  const cutoff = firstOther ? firstOther.time : finish;
  const startFix = track.filter((fix) => fix.time >= start && fix.time <= cutoff
    && inZone(startPoint, { lat: fix.lat, lon: fix.lon, accuracy: 10 })).pop();
  if (!startFix) return [];

  const marks = [{ code: startCode, time: startFix.time }];
  let cursor = startFix.time;
  const sequence = order.length
    ? order.slice(1, -1)
    : points.slice(0, -1).map((point) => String(codeOf(point)))
      .filter((code) => !isStart(code, false) && !isFinish(code, false));
  sequence.forEach((code) => {
    const point = byCode.get(code);
    if (!point) return;
    const fix = bestTrackFix(point, track, cursor, finish);
    if (!fix) return;
    marks.push({ code, time: fix.time });
    cursor = fix.time;
  });
  const finishCode = order.length
    ? order[order.length - 1]
    : points.map((point) => String(codeOf(point))).find((code) => isFinish(code, false));
  const finishPoint = finishCode ? byCode.get(finishCode) : null;
  const finishFix = finishPoint ? bestTrackFix(finishPoint, track, cursor, finish) : null;
  if (finishFix) marks.push({ code: finishCode, time: finishFix.time });
  return marks.sort((left, right) => left.time - right.time);
}

async function importTrackFile(file) {
  const event = state.event;
  if (!event || state.activeId !== event.id) {
    setStatus('Сначала активируйте событие', 'error');
    return;
  }
  const distance = event.distance || {};
  const entry = event.entry || {};
  if (String(distance.markMode || entry.markMode || 'GPS').toUpperCase() !== 'GPS') {
    setStatus('Трек принимается только для GPS-события', 'error');
    return;
  }
  if (distance.trackAllowed === false) {
    setStatus('Автор запретил загрузку трека', 'error');
    return;
  }
  if (!entry.finishTime) {
    setStatus('У события не задано время окончания', 'error');
    return;
  }
  if (Date.now() <= Number(entry.startTime || 0)) {
    setStatus('Событие ещё не началось', 'error');
    return;
  }
  let track = [];
  try {
    track = await parseTrackFile(file);
  } catch (error) {
    setStatus('Не удалось прочитать трек', 'error');
    return;
  }
  if (!track.length) {
    setStatus('В треке нет точек со временем', 'error');
    return;
  }
  const outsideMarks = hasOutsideMarks(event, track);
  state.marks = trackMarks(event, track);
  if (!state.marks.length && outsideMarks) {
    setStatus('Все отметки трека вне периода события', 'error');
    return;
  }
  state.trackLocked = true;
  await sendResult({
    allowEmpty: true,
    windowNote: outsideMarks ? 'часть отметок вне периода события' : ''
  });
}

async function sendResult(options = {}) {
  if (state.sending) return;
  if (!state.marks.length && !options.allowEmpty) {
    setStatus('Отметок нет: по этой дистанции ничего не отмечено, отправлять нечего.', 'error');
    return;
  }

  const who = identity();
  if (!who.nick) {
    setStatus('Укажите ник', 'error');
    showTab('profile');
    return;
  }
  if (who.code.length < 6) {
    setStatus('Укажите код профиля', 'error');
    showTab('profile');
    return;
  }
  writeJson(STORAGE.identity, who);

  // Запрет: отметки не от этой дистанции — отправлять нельзя
  if (!marksMatchDistance()) {
    setStatus('Отметки не соответствуют этой дистанции. Отправлять их нельзя.', 'error');
    return;
  }

  const event = state.event;
  const result = buildResult(event.distance, state.marks, who);
  // Номер попытки назначает СЕРВЕР: клиент отправляет результат как есть

  // Такой результат уже есть: второй раз не записываем и не отправляем
  if ((event.distance.results || []).some((row) => sameResult(row, result))) {
    setStatus('Этот результат уже есть. Повторно он не записан.', 'warn');
    return;
  }

  // Пока запрос идёт, результат уже считается неотправленным: синхронизация
  // не должна выбросить его, пока облако не подтвердило приём.
  // requestId повторяется при повторе из очереди, чтобы сервер не добавил
  // тот же результат второй раз после потерянного ответа
  const requestId = (typeof crypto !== 'undefined' && crypto.randomUUID)
    ? crypto.randomUUID()
    : `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const payload = Object.assign({}, event.distance, { results: [result], requestId });
  queueResult(event.key, result, payload);
  state.sending = true;

  // Как в приложении: результат сначала ложится в дистанцию на устройстве,
  // экраны обновляются сразу, а отправка в облако идёт после
  // Прежние разные результаты не удаляем: новый добавляется к ним,
  // а правило события выберет нужное при показе протокола
  const results = (event.distance.results || []).slice();
  results.push(result);
  event.distance = Object.assign({}, event.distance, { results });
  writeJson(STORAGE.event, event);
  writeJson(STORAGE.event + '.' + event.id, event);
  rememberEvent(event);
  renderHome();
  renderDetail();

  setStatus('Результат сохранён, отправляю…');
  try {
    await callFunction('action=result&key=' + encodeURIComponent(event.key), payload);
    dropPendingResult(event.key, result.userId);
    setStatus('Результат отправлен' + (options.windowNote ? ` · ${options.windowNote}` : ''), 'good');
    renderHome();
    renderDetail();
  } catch (error) {
    setStatus('Результат сохранён, отправится позже: ' + error.message
      + (options.windowNote ? ` · ${options.windowNote}` : ''), 'error');
  } finally {
    state.sending = false;
  }
}

/** Отложенный результат: храним, пока облако не ответит. */
function queueResult(key, result, payload) {
  const list = readJson(STORAGE.pendingResults, []);
  const filtered = list.filter(
    (item) => !(item.key === key && String(item.result.userId) === String(result.userId))
  );
  filtered.push({ key, result, payload });
  writeJson(STORAGE.pendingResults, filtered);
}

/** Убирает результат из очереди после успешной отправки. */
function dropPendingResult(key, userId) {
  const list = readJson(STORAGE.pendingResults, []);
  writeJson(
    STORAGE.pendingResults,
    list.filter((item) => !(item.key === key && String(item.result.userId) === String(userId)))
  );
}

/** Пробуем отправить отложенные результаты — при запуске и после удачной отправки. */
async function flushPendingResults() {
  if (state.sending || state.flushing) return;
  const list = readJson(STORAGE.pendingResults, []);
  if (!list.length) return;
  state.flushing = true;
  const left = [];
  for (const item of list) {
    // Старые записи очереди без полного тела отправить нельзя: функция требует
    // id и порядок пунктов. Результат уже лежит на устройстве, и его можно
    // отправить кнопкой заново — такую запись просто убираем из очереди
    if (!item.payload) continue;
    try {
      await callFunction('action=result&key=' + encodeURIComponent(item.key), item.payload);
    } catch (error) {
      left.push(item);
    }
  }
  writeJson(STORAGE.pendingResults, left);
  state.flushing = false;
}

/**
 * Обновляет открытое событие из облака: результаты, поля, протокол.
 *
 * Протяжка на странице события обновляет только её, а не весь список.
 * Локальные неотправленные результаты сохраняются — это делает mergeResults.
 */
async function refreshCurrentEvent() {
  const current = state.event;
  if (!current || state.syncing) return;
  state.syncing = true;
  setStatus('Обновляю событие…');
  try {
    const full = await callFunction('action=get&id=' + encodeURIComponent(current.id));
    if (!full.distance) throw new Error('событие не найдено в облаке');
    const previous = readJson(STORAGE.event + '.' + current.id, current);
    const localResults = (previous && previous.distance && previous.distance.results) || [];
    const distance = Object.assign({}, full.distance, {
      results: mergeResults(full.distance.results, localResults),
    });
    const kind = full.kind || current.kind;
    const item = {
      id: current.id,
      kind,
      key: current.key,
      distance,
      entry: entryFromCloud(current.entry || {}, full.distance, current.id, kind),
    };
    writeJson(STORAGE.event + '.' + item.id, item);
    writeJson(STORAGE.event, item);
    state.event = item;
    rememberEvent(item);
    renderDetail();
    renderHome();
    setStatus('Событие обновлено', 'good');
  } catch (error) {
    setStatus('Не удалось обновить событие: ' + error.message, 'error');
  } finally {
    state.syncing = false;
  }
}

/* ─────────────────────────── запуск ─────────────────────────── */

/**
 * Протягивание вниз на главном, в облаке и на странице события обновляет данные.
 *
 * На главном это полное обновление скачанного (карточки, результаты,
 * протоколы), в облаке — перечитывание каталога. Жест работает только когда
 * страница прокручена к самому верху, чтобы не мешать обычной прокрутке.
 */
function bindPullToRefresh() {
  const indicator = $('pullIndicator');
  const THRESHOLD = 70;

  // Жест вешаем на сам экран, а не на документ: так его не перехватывают
  // карта и кнопки, и он не конфликтует с прокруткой списков
  const screens = [$('homeScreen'), $('cloudScreen'), $('detailScreen')];

  const atTop = () => {
    const scrolled = window.scrollY
      || (document.scrollingElement && document.scrollingElement.scrollTop)
      || 0;
    return scrolled <= 0;
  };

  const refresh = (screen) => {
    // Протяжка вниз: на главном — проверка хранилища, на экране облака —
    // перечитывание каталога. Просто заход на главный ничего не запрашивает
    if (screen === $('homeScreen')) syncFromCloud().catch(() => {});
    else if (screen === $('detailScreen')) refreshCurrentEvent().catch(() => {});
    else openCloud();
  };

  screens.forEach((screen) => {
    if (!screen) return;
    let startY = null;
    let pulled = 0;

    const show = (text, offset) => {
      indicator.classList.remove('hidden');
      indicator.textContent = text;
      indicator.style.transform = `translateX(-50%) translateY(${Math.min(offset, 90)}px)`;
    };
    const hide = () => {
      indicator.classList.add('hidden');
      indicator.style.transform = '';
    };

    screen.addEventListener('touchstart', (event) => {
      if (event.target && event.target.closest && event.target.closest('#cloudMap, #cloudMapCard')) return;
      if (event.touches.length !== 1 || !atTop()) return;
      startY = event.touches[0].clientY;
      pulled = 0;
    }, { passive: true });

    screen.addEventListener('touchmove', (event) => {
      if (event.target && event.target.closest && event.target.closest('#cloudMap, #cloudMapCard')) return;
      if (startY === null) return;
      pulled = Math.max(0, event.touches[0].clientY - startY);
      if (pulled <= 4) return;
      // Свой жест: иначе браузер делает «потянуть для обновления» страницы
      if (event.cancelable) event.preventDefault();
      show(pulled >= THRESHOLD ? 'Отпустите, чтобы обновить' : 'Потяните, чтобы обновить', pulled);
    }, { passive: false });

    const finish = () => {
      if (startY === null) return;
      const should = pulled >= THRESHOLD;
      startY = null;
      pulled = 0;
      hide();
      if (should) refresh(screen);
    };

    screen.addEventListener('touchend', finish, { passive: true });
    screen.addEventListener('touchcancel', () => {
      startY = null;
      pulled = 0;
      hide();
    }, { passive: true });
  });
}

function bind() {
  const arrowTurn = (bearing, heading) => {
    const screenAngle = Number(
      (window.screen && window.screen.orientation && window.screen.orientation.angle) || 0
    );
    return ((bearing - heading - screenAngle + 540) % 360) - 180;
  };
  const updateHeading = (event, absolute) => {
    // Абсолютный датчик предпочтительнее: обычный deviceorientation на
    // Android может отдавать не компас, а произвольный относительный угол.
    if (absolute) state.headingAbsolute = true;
    else if (state.headingAbsolute) return;
    const compass = Number(event.webkitCompassHeading);
    const alpha = Number(event.alpha);
    const raw = Number.isFinite(compass)
      ? compass
      : (Number.isFinite(alpha) ? (360 - alpha + 360) % 360 : null);
    if (raw === null) return;
    if (!state.headingSeen) {
      state.heading = raw;
      state.headingSeen = true;
    } else {
      // Короткий путь и мягкое сглаживание: магнитный датчик шумит
      const delta = ((raw - state.heading + 540) % 360) - 180;
      state.heading = (state.heading + delta * 0.18 + 360) % 360;
    }
    const now = Date.now();
    if (state.hintBearing !== null && now - state.lastHeadingAt >= 50) {
      state.lastHeadingAt = now;
      const turn = arrowTurn(state.hintBearing, state.heading);
      $('hintArrowPointer').style.transform = `rotate(${turn}deg)`;
    }
  };
  if (window.DeviceOrientationEvent) {
    window.addEventListener('deviceorientationabsolute', (event) => updateHeading(event, true), true);
    window.addEventListener('deviceorientation', (event) => updateHeading(event, false), true);
  }
  $('hintTarget').addEventListener('change', (event) => {
    const eventId = state.event && state.event.id;
    const value = event.target.value;
    if (eventId) {
      try {
        if (value) localStorage.setItem(hintTargetKey(eventId), value);
        else localStorage.removeItem(hintTargetKey(eventId));
      } catch (error) {
        // приватный режим
      }
    }
    renderMark();
  });
  $('tabEvents').addEventListener('click', () => showTab('events'));
  $('tabMark').addEventListener('click', () => showTab('mark'));
  $('tabProfile').addEventListener('click', () => showTab('profile'));

  $('openSettings').addEventListener('click', openSettings);
  $('settingsBack').addEventListener('click', () => showTab('events'));

  document.querySelectorAll('.theme-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      updateSetting('theme', chip.dataset.theme);
      renderSettings();
    });
  });
  $('setLarge').addEventListener('change', (event) => updateSetting('large', event.target.checked));
  $('setShowOnStart').addEventListener('change', (event) => updateSetting('showOnStart', event.target.checked));
  $('setAutoMark').addEventListener('change', (event) => updateSetting('autoMark', event.target.checked));
  $('setHints').addEventListener('change', (event) => {
    updateSetting('hints', event.target.checked);
    renderMark();
  });
  $('setAutoSend').addEventListener('change', (event) => updateSetting('autoSend', event.target.checked));
  $('setSound').addEventListener('change', (event) => updateSetting('sound', event.target.checked));
  $('setVibration').addEventListener('change', (event) => updateSetting('vibration', event.target.checked));
  $('settingsReset').addEventListener('click', () => {
    if (!window.confirm('Вернуть настройки к значениям по умолчанию?')) return;
    saveSettings(Object.assign({}, DEFAULT_SETTINGS));
    renderSettings();
    setStatus('Настройки сброшены', 'good');
  });

  bindPullToRefresh();
  $('homeRefresh').addEventListener('click', () => {
    syncFromCloud().catch(() => {});
  });
  $('openCloud').addEventListener('click', openCloud);
  $('cloudRefresh').addEventListener('click', openCloud);
  $('cloudReverse')?.addEventListener('click', () => {
    writeJson(STORAGE.cloudReverse, readJson(STORAGE.cloudReverse, false) !== true);
    renderCloud();
  });
  const cloudMapToggle = $('cloudMapToggle');
  if (cloudMapToggle) cloudMapToggle.addEventListener('click', async () => {
    cloudMapMode = !cloudMapMode;
    cloudMapToggle.innerHTML = cloudMapMode
      ? '<svg class="icon" width="24" height="24" viewBox="0 0 24 24" aria-hidden="true"><use href="icons.svg#list"></use></svg>'
      : '<svg class="icon" width="24" height="24" viewBox="0 0 24 24" aria-hidden="true"><use href="icons.svg#map"></use></svg>';
    cloudMapToggle.title = cloudMapMode ? 'Показать списком' : 'Показать карту';
    renderCloud();
  });
  $('cloudBack').addEventListener('click', () => showTab('events'));
  $('cloudSearch')?.addEventListener('input', renderCloud);
  $('cloudOnlyMine')?.addEventListener('change', renderCloud);
  $('cloudKind')?.addEventListener('change', renderCloud);
  $('cloudMark')?.addEventListener('change', renderCloud);

  $('groupBack').addEventListener('click', () => showTab('events'));
  $('participantBack').addEventListener('click', () => openDetail());
  $('participantAnalysis').addEventListener('click', openAnalysis);
  $('analysisBack').addEventListener('click', () => showTab('participant', { push: false }));
  $('protoMore').addEventListener('click', () => {
    protocolExpanded = !protocolExpanded;
    renderProtocol(state.event.distance || {});
    if (protocolExpanded) {
      // Строки добавляются над кнопкой: без этого экран остаётся внизу,
      // и кажется, что показаны не все участники.
      requestAnimationFrame(() => {
        $('detailProtocol').scrollIntoView({ block: 'start', behavior: 'smooth' });
      });
    }
  });
  // Назад с дистанции: откуда пришли — туда и возвращаемся.
  // Экран группы при открытии дистанции прячется, поэтому смотрим историю,
  // а не видимость экрана
  $('detailBack').addEventListener('click', () => {
    const previous = navStack[navStack.length - 2];
    if (previous === 'group') {
      renderGroup();
      showTab('group', { push: false });
    } else {
      showTab('events', { push: false });
    }
  });
  $('profileSignOut').addEventListener('click', openSignOutDialog);
  $('detailMarksButton').addEventListener('click', openMyProgress);
  $('detailMapDownload').addEventListener('click', downloadCloudMap);
  $('detailDelete').addEventListener('click', () => {
    if (state.event) openDeleteDialog(state.event.id);
  });
  $('groupDelete').addEventListener('click', () => {
    const group = readJson(STORAGE.group, null);
    const items = (group && group.items) || [];
    if (!items.length) return;
    openGroupDeleteDialog(items[0].groupId || '');
  });
  $('detailActivate').addEventListener('click', () => {
    if (state.activeId === state.event.id) {
      openDeactivateDialog();
    } else {
      activateDistance();
    }
  });
  $('detailMark').addEventListener('click', () => showTab('mark'));
  $('detailTrack').addEventListener('click', () => $('detailTrackFile').click());
  $('detailTrackFile').addEventListener('change', async (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (file) await importTrackFile(file);
  });
  // «Отправить отметки»: если ник и код уже заданы — отправляем сразу,
  // иначе ведём в профиль, где их вводят
  $('detailSend').addEventListener('click', () => {
    const who = identity();
    if (!who.nick || who.code.length < 6) {
      setStatus('Укажите ник и код профиля', 'error');
      showTab('profile');
      return;
    }
    sendResult();
  });
  $('gpsRetry').addEventListener('click', () => {
    stopWatch();
    $('gpsRetry').classList.add('hidden');
    startWatch();
  });
  $('locationEnable').addEventListener('click', () => {
    hideLocationWarning();
    stopWatch();
    startWatch();
  });
  $('locationLater').addEventListener('click', hideLocationWarning);
  $('periodWarningOk').addEventListener('click', () => {
    $('periodWarning').classList.add('hidden');
  });

  $('bigMark').addEventListener('click', markCandidate);

  // Подтверждение кода с камеры: «Отметить» и «Отменить», как в приложении
  $('qrMark').addEventListener('click', () => {
    const pending = state.pendingQr;
    if (!pending || !pending.code) return;
    const kind = startOrFinishOf(pending.code);
    if (settings().autoMark && !kind) {
      state.manualRefused = true;
      $('markHint').textContent = 'Включена автоматическая отметка: нажимать не нужно. '
        + 'Чтобы отмечаться вручную, выключите «Автоматическую отметку» в настройках.';
      $('markHint').classList.add('error');
      return;
    }
    markByCode(pending.code);
  });

  $('qrSkip').addEventListener('click', () => {
    state.pendingQr = null;
    state.autoQrCode = null;
    state.manualRefused = false;
    renderQrConfirm();
    showOutcome('skipped');
  });

  // Аварийная отметка: подтверждение или отказ
  $('emergencyConfirm').addEventListener('click', () => {
    $('emergencyDialog').classList.add('hidden');
    state.emergencyDismissed = true;
    if (state.emergencyPoint) markByCode(String(state.emergencyPoint));
  });
  $('emergencyWait').addEventListener('click', () => {
    $('emergencyDialog').classList.add('hidden');
    state.emergencyDismissed = true;
  });

  // Профиль: рисуем состояние и, если гость, кнопку входа ВК
  renderProfileState();
  renderVkOneTap();

  // Код поддержки нажимается и открывает ту же страницу, что зашита в коде
  $('supportQr').addEventListener('click', () => {
    window.open('https://spasibomir.ru/pay/35620', '_blank', 'noopener');
  });
  $('profileChangeNick').addEventListener('click', openNickDialog);
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

// Уход из приложения (сворачивание, выгрузка вкладки): сохраняем всё сразу
function flushState() {
  if (!state.event) return;
  writeJson(STORAGE.event, state.event);
  if (state.activeId) writeJson(STORAGE.active, state.activeId);
  saveMarks();
}

window.addEventListener('pagehide', flushState);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushState();
});

// Системная кнопка «назад»: на предыдущий экран
window.addEventListener('popstate', () => {
  // Выход кнопкой из полного экрана: экран не меняется
  if (ignoreNextPop) {
    ignoreNextPop = false;
    return;
  }

  // «Назад» в полном экране сворачивает карту и оставляет тот же экран
  if (mapState.fullscreen) {
    mapState.fullscreen = false;
    stopCompass();
    redrawMap();
    history.pushState({ depth: navStack.length }, '');
    return;
  }

  if (navStack.length > 1) navStack.pop();
  const previous = navStack[navStack.length - 1] || 'events';
  showTab(previous, { push: false });
});

document.addEventListener('DOMContentLoaded', async () => {
  // Старый HTML мог остаться в кэше: промежуточный заголовок сплита убираем
  document.querySelectorAll('.split-head').forEach((node) => node.remove());
  // Отложенные результаты: пробуем при запуске, затем по таймеру и при
  // появлении сети — очередь должна разбираться сама, без действий человека
  flushPendingResults().catch(() => {});
  setInterval(() => flushPendingResults().catch(() => {}), 20000);
  window.addEventListener('online', () => flushPendingResults().catch(() => {}));

  // Возврат из ВК: параметры адреса или уже сохранённый профиль
  handleVkRedirectReturn().catch(() => {});
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshIdentityFromStorage();
  });
  bind();
  updateProfileButtons();
  registerServiceWorker();
  // Выбор карты запоминается, как в приложении
  loadMapKind();
  applySettings();

  state.history = loadHistory();
  // Активация и отметки переживают перезапуск и перезагрузку телефона:
  // активной считается дистанция из STORAGE.active, даже если последней
  // открывали другую
  state.activeId = readJson(STORAGE.active, null);

  let saved = readJson(STORAGE.event, null);
  if (state.activeId && (!saved || saved.id !== state.activeId)) {
    const activeSaved = readJson(STORAGE.event + '.' + state.activeId, null);
    const fromHistory = (state.history || []).find((item) => item.id === state.activeId);
    const candidate = (activeSaved && activeSaved.distance)
      ? activeSaved
      : (fromHistory
        ? {
          id: fromHistory.id,
          kind: fromHistory.kind,
          distance: fromHistory.distance,
          entry: fromHistory.entry,
        }
        : null);
    if (candidate) {
      saved = candidate;
      writeJson(STORAGE.event, candidate);
    }
  }

  // Сохранённую копию поднимаем только если событие есть в списке скачанных
  const downloaded = (state.history || []).some((item) => saved && item.id === saved.id);
  if (saved && saved.distance && downloaded) {
    state.event = saved;
    state.marks = loadMarks(saved.id);
    updateSendState();
  } else if (saved && saved.distance) {
    // Запись осталась от удалённой группы: убираем, чтобы не всплывала на главном
    try {
      localStorage.removeItem(STORAGE.event);
    } catch (error) {
      // приватный режим
    }
  }
  // «Открывать экран отметки при запуске» — как в приложении
  const activeRestored = saved && saved.distance && state.activeId === saved.id;

  // При открытии всегда главный экран. Исключение — настройка «открывать
  // экран отметки при запуске», и только если дистанция активна
  const first = activeRestored && settings().showOnStart ? 'mark' : 'events';

  // Под текущим экраном всегда лежит главный: «назад» из события ведёт
  // на список событий, а не закрывает приложение
  navStack = ['events'];
  history.replaceState({ depth: 1 }, '');

  showTab(first, { push: first !== 'events' });

  // Проверка хранилища при старте приложения: один раз за запуск.
  // При каждом возврате на главный её нет — только кнопка и протяжка
  syncFromCloud().catch(() => {});
});

