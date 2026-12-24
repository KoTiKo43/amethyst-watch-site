"use strict";

/* settlement.js - страница "Поселение". Две независимые части.
 *
 * ЧАСТЬ 1. ДАННЫЕ (этап 1 дорожной карты: "данные отдельно от вёрстки").
 * Карточки построек, "Параметры лагеря" и сводка собираются из
 * buildings.json. Новое здание - один блок в JSON, HTML не трогаем.
 * Черновики (status: "draft") на страницу не попадают - это образцы
 * для копирования. Без JavaScript секции остаются каркасами: список
 * параметров показывает запасные числа из HTML (см. комментарий
 * в settlement.html), а сетка карточек - пустой.
 *
 * ЧАСТЬ 2. АНИМАЦИЯ (этап 0 + полировка). Плавное "диагональное"
 * раскрытие карточек построек - см. большой комментарий перед
 * runFlip. Вешается на сетку уже ПОСЛЕ того, как карточки
 * сгенерированы из данных.
 *
 * МИНИ-ЗАДАНИЕ №4 - в самом низу файла. */

/* ================================================================
 * ЧАСТЬ 1. ДАННЫЕ: buildings.json -> карточки и сводки
 * ================================================================ */

const BUILDINGS_URL = "buildings.json";

/* Подписи статусов для бейджа карточки. built/project кроме подписи
   ещё и красят бейдж (CSS по data-status) */
const STATUS_LABEL = { built: "Построено", project: "Проект" };

const grid = document.querySelector(".buildings-grid");
const campList = document.querySelector(".camp-bonuses");
const summarySlot = document.getElementById("camp-summary");

/* Все загруженные здания (включая черновики). Пригодится
   мини-заданию №4 - счётчику построек */
let allBuildings = [];

/* Загрузка данных. Скрипт подключён с defer, так что DOM уже готов.
 * async/await - как в Хронике (ЛР5); ошибки ловим одним try/catch */
async function loadCampData() {
    if (!grid) {
        return; // страница без сетки построек - делать нечего
    }

    try {
        const response = await fetch(BUILDINGS_URL);

        if (!response.ok) {
            throw new Error("HTTP " + response.status);
        }

        renderCamp(await response.json());
    } catch (error) {
        showLoadError(error);
    }
}

/* fetch не работает, когда страницу открыли как файл (file://...).
   Это самый частый случай "данные не грузятся" - говорим о нём
   прямо в тексте ошибки */
function showLoadError(error) {
    console.error("Не удалось загрузить " + BUILDINGS_URL, error);

    const notice = document.createElement("p");
    notice.className = "meta-info";
    notice.textContent =
        "Данные построек не загрузились (" + error.message + "). " +
        "Сайт должен быть открыт через http:// - на GitHub Pages или " +
        "локальным сервером, из папки по двойному клику fetch не работает.";
    grid.replaceChildren(notice);
}

/* Главная сборка: карточки в сетку + пересчёт сводок + анимация */
function renderCamp(data) {
    allBuildings = Array.isArray(data.buildings) ? data.buildings : [];

    /* Черновики прячем: это учебные образцы для мини-задания №3 */
    const visible = allBuildings.filter((b) => b.status !== "draft");

    grid.innerHTML = visible.map(renderBuildingCard).join("");

    const byParam = sumParams(visible);

    updateCampParams(byParam);
    renderCampSummary(visible, byParam);

    initCardAnimations();
}

/* ---------- Шаблоны карточек ---------- */

function renderBuildingCard(b) {
    const badge = STATUS_LABEL[b.status] || b.status;
    const tags = (b.params || []).map((p) =>
        '<span class="building-tag">' + esc(p.name) +
        " <b>" + bonusText(p.bonus) + "</b></span>"
    ).join("");

    return `
<details class="card building" data-status="${esc(b.status)}">
  <summary class="building-header">
    ${b.image ? '<img class="building-banner" src="' + esc(b.image) + '" alt="' + esc(b.imageAlt || "") + '" />' : ""}
    <h3 class="building-name">${esc(b.name)}</h3>
    <span class="building-tags">
      <span class="status-badge">${esc(badge)}</span>
      ${tags}
    </span>
  </summary>
  <div class="building-reveal">
    <div class="building-body">
      <div class="building-dossier">
        ${costBlock(b.cost)}
        ${requirementsBlock(b.requirements)}
        ${b.description ? "<p>" + esc(b.description) + "</p>" : ""}
        ${(b.params || []).length > 0 ? `
        <h4>Параметры лагеря</h4>
        <ul class="building-bonuses">
          ${b.params.map((p) => "<li>" + esc(p.name) + " <b>" + bonusText(p.bonus) + "</b></li>").join("\n          ")}
        </ul>` : ""}
        ${effectsTable(b.effects)}
        ${upgradesBlock(b.upgrades)}
      </div>
    </div>
  </div>
</details>`;
}

/* Блок "Стоимость строительства". Отсутствующие валюты не печатаем:
   у улучшений бывают только материалы или только золото */
function costBlock(cost) {
    if (!cost) {
        return "";
    }

    const items = [];

    if (cost.materials !== undefined) {
        items.push('<span class="item">материалы: ' + esc(cost.materials) + "</span>");
    }
    if (cost.gold !== undefined) {
        items.push('<span class="item">золото: ' + esc(cost.gold) + "</span>");
    }

    if (items.length === 0) {
        return "";
    }

    return `
        <h4>Стоимость строительства</h4>
        <p class="building-meta">
          ${items.join("\n          ")}
        </p>`;
}

/* Блок "Требования к эксплуатации": персонал, нужные постройки,
   договоры. Порядок пунктов - как в досье на этапе 0 */
function requirementsBlock(req) {
    if (!req) {
        return "";
    }

    const items = [];

    if (req.staff !== undefined) {
        items.push('<span class="item">персонал: ' + esc(req.staff) + "</span>");
    }
    if (req.buildings) {
        items.push('<span class="item">построено: ' + esc(req.buildings.join(", ")) + "</span>");
    }
    if (req.contracts) {
        items.push('<span class="item">договор: ' + esc(req.contracts.join(", ")) + "</span>");
    }

    if (items.length === 0) {
        return "";
    }

    return `
        <h4>Требования к эксплуатации</h4>
        <p class="building-meta">
          ${items.join("\n          ")}
        </p>`;
}

/* Таблица эффектов. Колонки у построек разные (у бара четыре, у
   укреплений одна), поэтому и шапка, и строки едут из данных.
   Выравнивание, как на этапе 0: первая колонка слева, остальные
   по центру */
function effectsTable(effects) {
    if (!effects || !effects.rows || effects.rows.length === 0) {
        return "";
    }

    const head = effects.columns.map((column) =>
        '<th class="ta-c">' + esc(column) + "</th>"
    ).join("");

    const body = effects.rows.map((row) =>
        "          <tr>" + row.map((cell, i) =>
            "<td" + (i > 0 ? ' class="ta-c"' : "") + ">" + esc(cell) + "</td>"
        ).join("") + "</tr>"
    ).join("\n");

    return `
        <div class="table-scroll">
          <table class="bonus-table">
            <caption class="sr-only">${esc(effects.caption)}</caption>
            <thead>
              <tr>${head}</tr>
            </thead>
            <tbody>
${body}
            </tbody>
          </table>
        </div>`;
}

function upgradesBlock(upgrades) {
    if (!upgrades || upgrades.length === 0) {
        return "";
    }

    return `
        <h4>Улучшения</h4>
        ${upgrades.map(renderUpgrade).join("\n        ")}`;
}

function renderUpgrade(up) {
    const items = (up.params || []).map((p) =>
        "<li>Параметр: " + esc(p.name) + " <b>" + bonusText(p.bonus) + "</b></li>"
    );

    /* Заметки - свободный текст; числа со знаком (+2) выделяем
       золотым, как в досье на этапе 0 */
    for (const note of up.notes || []) {
        items.push("<li>" + boldSigned(note) + "</li>");
    }

    return `
        <details class="upgrade"${up.status === "built" ? ' data-status="built"' : ""}>
          <summary>${esc(up.name)}${up.status === "project" ? " (Проект)" : ""}</summary>
          ${costBlock(up.cost)}
          ${requirementsBlock(up.requirements)}
          <ul>
            ${items.join("\n            ")}
          </ul>
        </details>`;
}

/* ---------- Подсчёт параметров лагеря ---------- */

/* Считает вклады в параметры лагеря.
 *
 * Что считаем вкладом (правило подсчёта):
 *   - базовые параметры ПОСТРОЕННОГО здания;
 *   - параметры его ПОСТРОЕННЫХ улучшений: элитный алкоголь в баре,
 *     деревянная стена у укреплений - всё это уже стоит и работает.
 * Если в вашей кампании улучшения в сумму не складываются - убери
 * внутренний цикл по upgrades.
 *
 * Возвращает Map: имя параметра -> Map(имя здания -> вклад здания).
 * Проекты и черновики не считаются вовсе - их вклад ещё не построен */
function sumParams(buildings) {
    const byParam = new Map();

    for (const b of buildings) {
        if (b.status !== "built") {
            continue;
        }

        const sources = [b.params || []];

        for (const up of b.upgrades || []) {
            if (up.status === "built") {
                sources.push(up.params || []);
            }
        }

        for (const list of sources) {
            for (const p of list) {
                if (!byParam.has(p.name)) {
                    byParam.set(p.name, new Map());
                }

                const perBuilding = byParam.get(p.name);
                perBuilding.set(b.name, (perBuilding.get(b.name) || 0) + p.bonus);
            }
        }
    }

    return byParam;
}

/* Сумма вкладов одного параметра по всем зданиям */
function paramTotal(perBuilding) {
    let total = 0;

    for (const value of perBuilding.values()) {
        total += value;
    }

    return total;
}

/* "Параметры лагеря": список в HTML - это реестр названий (порядок
   тоже оттуда), скрипт только вписывает суммы. Названия из данных,
   которых нет в списке, не выбрасываем: добавляем в конец и пишем
   предупреждение в консоль - так опечатка в JSON сразу видна */
function updateCampParams(byParam) {
    if (!campList) {
        return;
    }

    const known = new Set();

    for (const li of campList.querySelectorAll("li")) {
        const name = li.dataset.param;
        known.add(name);

        const perBuilding = byParam.get(name);
        const total = perBuilding ? paramTotal(perBuilding) : 0;

        li.querySelector("b").textContent = bonusText(total);
        li.classList.toggle("is-zero", total === 0);
    }

    for (const [name, perBuilding] of byParam) {
        if (known.has(name)) {
            continue;
        }

        console.warn(
            "В buildings.json есть параметр " + name + ", " +
            "которого нет в списке \"Параметры лагеря\" (settlement.html). " +
            "Добавь его <li> в список - иначе вклад " +
            bonusText(paramTotal(perBuilding)) + " не виден."
        );

        const li = document.createElement("li");
        li.textContent = name + " ";

        const value = document.createElement("b");
        value.textContent = bonusText(paramTotal(perBuilding));
        li.appendChild(value);

        campList.appendChild(li);
    }
}

/* "Сводка по постройкам": таблица-аудит. Колонки - построенные
   здания, строки - параметры в том же порядке, что и в списке
   выше, последняя колонка - "Итого" */
function renderCampSummary(buildings, byParam) {
    if (!summarySlot) {
        return;
    }

    const built = buildings.filter((b) => b.status === "built");

    if (built.length === 0) {
        summarySlot.innerHTML =
            '<p class="meta-info">Пока нет построенных построек - ' +
            "сводка появится вместе с первой из них.</p>";
        return;
    }

    /* Порядок строк - как в списке "Параметры лагеря"; неизвестные
       списку параметры - в конец */
    const rowNames = [];

    if (campList) {
        for (const li of campList.querySelectorAll("li")) {
            if (byParam.has(li.dataset.param)) {
                rowNames.push(li.dataset.param);
            }
        }
    }
    for (const name of byParam.keys()) {
        if (!rowNames.includes(name)) {
            rowNames.push(name);
        }
    }

    const head = '<th class="ta-l">Параметр</th>' +
        built.map((b) => '<th class="ta-c">' + esc(b.name) + "</th>").join("") +
        '<th class="ta-r">Итого</th>';

    const rows = rowNames.map((name) => {
        const perBuilding = byParam.get(name);
        const cells = built.map((b) => {
            const value = perBuilding.get(b.name) || 0;
            return '<td class="ta-c">' + (value === 0 ? "-" : bonusText(value)) + "</td>";
        }).join("");

        return "            <tr>" +
            "<td>" + esc(name) + "</td>" + cells +
            '<td class="ta-r">' + bonusText(paramTotal(perBuilding)) + "</td>" +
            "</tr>";
    }).join("\n");

    summarySlot.innerHTML = `
          <table class="bonus-table params-summary">
            <caption class="sr-only">
              Суммарные бонусы построек к параметрам лагеря
            </caption>
            <thead>
              <tr>${head}</tr>
            </thead>
            <tbody>
${rows}
            </tbody>
          </table>`;
}

/* ---------- Мелкие помощники шаблонов ---------- */

/* Данные приходят из JSON-файла, который ГМ правит руками. Любой
   текст из них уходит в innerHTML, поэтому экранируем всё: опечатка
   со скобкой не должна ломать разметку страницы */
function esc(value) {
    return String(value)
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;");
}

/* 2 -> "+2", 0 -> "0", -1 -> "-1" */
function bonusText(bonus) {
    return bonus > 0 ? "+" + bonus : String(bonus);
}

/* Свободный текст заметок: числа со знаком подсвечиваем золотым,
   как это было в рукописном досье ("...предоставляют +2 временных
   ПЗ"). Сначала экранируем, потом заворачиваем в <b> */
function boldSigned(text) {
    return esc(text).replace(/([+-]\d+)/g, "<b>$1</b>");
}

/* ================================================================
 * ЧАСТЬ 2. АНИМАЦИЯ: "диагональное" раскрытие карточек
 * ================================================================ */

/* Плавное "диагональное" раскрытие карточек построек.
 *
 * Нативный <details> показывает контент мгновенно, а высоту "до auto"
 * CSS анимировать не умеет. Высоту мы побеждаем трюком с треком
 * 0fr -> 1fr (это CSS, секция 4.2.3). Но карточка меняет ещё и ширину:
 * раскрытая занимает всю строку сетки (grid-column: 1 / -1), и этот
 * переход сетка выполняет скачком - карточка "выстреливала" вправо,
 * а соседи прыгали на новые места.
 *
 * Скачок убираем приёмом FLIP (First - Last - Invert - Play):
 *   First  - замеряем прямоугольники всех карточек ДО изменения.
 *            getBoundingClientRect учитывает transform, то есть
 *            возвращает ВИДИМУЮ позицию - то, что нужно;
 *   Last   - переключаем состояние: карточка переезжает на всю
 *            строку или обратно в ячейку;
 *   Invert - каждой сдвинувшейся карточке ставим transform, который
 *            визуально возвращает её на старое место (раскладка уже
 *            новая, но выглядит как старая). Ширину фиксируем
 *            inline-стилем по прежнему значению;
 *   Play   - двойным requestAnimationFrame даём браузеру отрисовать
 *            "инвертированный" кадр и запускаем transition ширины и
 *            transform - той же длительностью, что и трек высоты.
 * В итоге карточка разворачивается одновременно вширь и вниз - "по
 * диагонали", а соседи плавно расезжаются и съезжаются.
 *
 * Баннер постройки - та же диагональ, вторым слоем. При переключении
 * состояния он меняет размер и пропорции разом: свёрнутая карточка
 * показывает широкую обрезку 16:10, раскрытая - картинку целиком в
 * узкой колонке сайдбара (баннер таверны вообще портретный). Морфим
 * его двумя inline-переходами, в темпе остального полёта:
 *   ширина - grid-template-columns самой карточки: первая колонка
 *            стартует "во всю текущую ширину" (баннер стоит как
 *            стоял) и едет к итоговым 320px. Баннер заперт в своей
 *            колонке и не наезжает на досье: левый край досье едет
 *            вместе с правым краем баннера;
 *   высота - height баннера: видимую замораживаем, а цель честно
 *            замеряем, на пару reflow поставив карточку в конечное
 *            состояние. Так JS не повторяет формулы aspect-ratio из
 *            CSS - меняется вёрстка, поменяются и замеры.
 * На узких экранах (<= 720px) открытая карточка в одну колонку и
 * баннер ширину не меняет - там работает только мостик высоты.
 *
 * Прерывание анимации (повторный клик, Esc) не рвёт картинку: у
 * каждой серии свой номер-токен, финализация устаревшей серии
 * отменяется, а её летящие карточки подхватываются новой серией:
 * ширина, треки и баннер заново фиксируются по текущему видимому
 * значению и перенацеливаются на новую цель.
 *
 * Класс .anim на сетке - прогрессивное улучшение: без JS или при
 * prefers-reduced-motion карточки работают как обычные details,
 * просто без анимации (Esc тогда закрывает их мгновенно). */

/* Номер текущей серии анимации. Каждая новая серия инвалидирует
 * финализацию предыдущей - та тихо самоотменяется (см. runFlip) */
let runToken = 0;

/* Подключается после генерации карточек из данных (renderCamp) */
function initCardAnimations() {
    /* Esc и Shift+Esc нужны при любых настройках движения, поэтому
       слушатель клавиатуры вешаем всегда */
    document.addEventListener("keydown", onDocumentKeydown);

    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
        grid.classList.add("anim");
        grid.addEventListener("click", onGridClick);
    }
}

function onGridClick(event) {
    const summary = event.target.closest(".building-header");

    /* Клик мимо шапки карточки (например, по улучшению) не трогаем:
       вложенные details сами умеют сворачиваться */
    if (!summary) {
        return;
    }

    /* Отменяем мгновенное нативное переключение - управляем сами */
    event.preventDefault();

    const card = summary.closest("details.card.building");
    const reveal = card.querySelector(".building-reveal");

    /* Смотрим не только на open, но и на фазу анимации: клик по
       дозакрывающейся карточке должен раскрыть её заново, а не
       "дозакрыть" (is-open уже снят, хотя open ещё true) */
    if (card.open && reveal.classList.contains("is-open")) {
        runFlip([], [card]);
    } else {
        runFlip([card], []);
    }
}

/* Единая функция на обе операции: opening - раскрыть, closing -
 * свернуть. Соседние карточки (не участвующие в переключении) тоже
 * двигаем - иначе они прыгали бы скачком, когда карточка занимает
 * или освобождает полную строку сетки. */
function runFlip(opening, closing) {
    if (opening.length === 0 && closing.length === 0) {
        return;
    }

    const token = ++runToken;
    const cards = Array.from(
        grid.querySelectorAll("details.card.building")
    );

    /* Подчищаем "застрявшую" карточку, если она есть: прошлую серию
       прервали до старта перехода высоты ([open] уже стоит, is-open
       добавить не успели) - такая карточка открыта с пустым досье.
       Возвращаем её в закрытое состояние ещё до замеров */
    for (const card of cards) {
        const reveal = card.querySelector(".building-reveal");

        if (card.open && !reveal.classList.contains("is-open") &&
            !card.classList.contains("is-closing")) {
            card.open = false;
            /* Застрявшая могла нести и устаревший transform (серию
               оборвали между INVERT и PLAY): без сброса он исказил бы
               замеры FIRST. Со снятым [open] и чистым transform
               карточка стоит в своей ячейке как ни в чём не бывало */
            card.style.transform = "";
        }
    }

    /* ---------- FIRST: видимые прямоугольники "до" ---------- */
    const before = new Map(
        cards.map((card) => [card, card.getBoundingClientRect()])
    );

    /* Баннеры меряем отдельно - у них своя пара "заморозка -> цель":
       ширина едет треками колонок, высота - собственным мостиком */
    const beforeBanners = new Map();

    for (const card of cards) {
        const banner = card.querySelector(".building-banner");

        if (banner) {
            beforeBanners.set(card, banner.getBoundingClientRect());
        }
    }

    /* ---------- Переключение состояния (оно же Last) ----------
       Ширину пока не трогаем - зафиксируем её ниже, при замерах,
       чтобы той же командой подхватить карточки, которые летят
       с прошлой серии.

       is-open (старт высоты) тоже НЕ здесь, а двумя кадрами позже,
       в PLAY: [open] вынимает досье из display:none, и если is-open
       попадёт в тот же стиль-батч, браузер покажет досье сразу
       развёрнутым - переход из display:none не запускается. Сначала
       досье должно отрисоваться свёрнутым (0fr), потом раскрываться */
    for (const card of closing) {
        card.classList.add("is-closing"); // вернуть в ячейку (CSS)
    }
    for (const card of opening) {
        card.classList.remove("is-closing");
        card.open = true; // [open] - карточка переехала на всю строку
    }

    /* На время полёта: клип по горизонтали, z-index и запрет
       растягивания по высоте строки (все три правила - в CSS) */
    grid.classList.add("is-flipping");

    /* ---------- INVERT ---------- */
    const widthTargets = new Map();  // карточка -> ширина в конце (px)
    const trackTargets = new Map();  // карточка -> grid-template-columns
    const bannerTargets = new Map(); // карточка -> { banner, height }

    for (const card of cards) {
        /* transform должен встать мгновенно - гасим переходы на кадр
           инверсии. Для карточки, летящей с прошлой серии, это же
           останавливает её ширину, поэтому ниже ширина фиксируется
           по текущему ВИДИМОМУ значению - без скачка. Заодно снимаем
           height мостика (см. финализацию), если он не долетел */
        card.style.transition = "none";
        card.style.transform = "";
        card.style.height = "";

        const was = before.get(card);
        const now = card.getBoundingClientRect(); // раскладка уже новая

        const dx = was.left - now.left;
        const dy = was.top - now.top;

        if (dx !== 0 || dy !== 0) {
            card.style.transform = "translate(" + dx + "px, " + dy + "px)";
        }

        const inRun = opening.includes(card) || closing.includes(card);

        /* Ширина анимируется у участников серии - и у карточек, чья
           ширина уже летит с прошлой серии (их надо перенацелить).
           Цель - "естественная" ширина в новом состоянии: отпускаем
           width и меряем, какой карточка была бы без фиксации (вся
           строка при открытии, своя ячейка при закрытии) */
        if (inRun || card.style.width !== "") {
            const visible = before.get(card).width;

            card.style.width = ""; // растянулась бы как обычно
            widthTargets.set(card, card.getBoundingClientRect().width);
            card.style.width = visible + "px"; // заморозка по факту
        }

        /* ---------- Баннер: морфим вместе с коробкой ----------
           Участник серии меняет пропорции баннера скачком, летящая
           с прошлой серии карточка - на середине своего морфа. Обоих
           ловим одинаково: freeze по видимому состоянию, цель - по
           конечному. Карточки, которых касаются inline-стили полёта
           (даже с прошлой серии), тоже в деле */
        const banner = card.querySelector(".building-banner");
        const bannerFlies = inRun ||
            card.style.gridTemplateColumns !== "" ||
            (banner !== null && banner.style.height !== "");

        if (banner === null || !bannerFlies) {
            continue;
        }

        /* Freeze: баннер стоит точно как до клика. Для свежей
           сворачивающейся это её текущий естественный размер (no-op),
           для раскрытия и сирот - видимая высота полёта */
        banner.style.transition = "none";
        banner.style.height = beforeBanners.get(card).height + "px";

        /* Направление: участник - по спискам серии; карточка-сирота -
           по остаткам классов: is-closing ей достался от прерванного
           закрытия, [open] - от прерванного открытия */
        const closingDir = closing.includes(card) ||
            (!opening.includes(card) &&
                card.classList.contains("is-closing"));
        const openingDir = !closingDir &&
            (opening.includes(card) || card.open);

        if (!closingDir && !openingDir) {
            continue; // застрявшую уже закрыли выше: inline и так естественный
        }

        /* Цель: на пару reflow ставим карточку в КОНЕЧНОЕ состояние
           (ширина-цель, у закрывающейся - ещё и без [open]), меряем
           естественную высоту баннера и естественные треки, возвращаем
           всё как было. Промежуточные кадры не рисуются - это один
           JS-такт */
        const savedWidth = card.style.width;
        const savedOpen = card.open;

        card.style.width = widthTargets.get(card) + "px";
        banner.style.height = "";

        if (closingDir) {
            card.open = false; // конечное состояние сворачивания
        }

        bannerTargets.set(card, {
            banner: banner,
            height: banner.getBoundingClientRect().height,
        });

        /* Естественные треки ОТКРЫТОЙ карточки при целевой ширине -
           это цель для раскрывающейся (у закрывающейся цель строим
           сами, а эти не нужны) */
        let openTracks = null;

        if (openingDir) {
            openTracks = getComputedStyle(card).gridTemplateColumns;
        }

        /* Вернули "полётное" состояние и померили стартовые треки
           при ЗАМОРОЖЕННОЙ ширине (у закрывающейся это её текущие
           треки, у летящей сироты - середина прошлого полёта) */
        if (savedOpen !== card.open) {
            card.open = savedOpen;
        }
        card.style.width = savedWidth;
        /* Возвращаем заморозку высоты: transition не умеет ехать из
           auto, оба конца мостика обязаны быть в пикселях */
        banner.style.height = beforeBanners.get(card).height + "px";

        const currentTracks = getComputedStyle(card).gridTemplateColumns;

        /* Две колонки у открытой карточки только на широких экранах.
           На узком (media <= 720px) баннер ширину не меняет - там
           достаточно мостика высоты */
        if (currentTracks.split(" ").length === 2) {
            if (openingDir) {
                /* Старт строим сами: первая колонка во всю ТЕКУЩУЮ
                   ширину - баннер начинает ровно со своего закрытого
                   размера, вторая (досье) пока схлопнута в ноль */
                card.style.gridTemplateColumns =
                    before.get(card).width + "px 0px";
                trackTargets.set(card, openTracks);
            } else {
                /* Свёртывание: баннер растёт из сайдбара в постер,
                   досье-колонка съезжает в ноль */
                card.style.gridTemplateColumns = currentTracks;
                trackTargets.set(
                    card,
                    widthTargets.get(card) + "px 0px"
                );
            }
        }
    }

    /* ---------- Финализация серии ---------- */
    let finished = false;
    let timer = null;
    const listeners = new AbortController();

    /* Длительность и кривую читаем в PLAY из CSS самого трека (там
       они зависят от направления: 0.45s / 0.3s) - а пользуются ими
       и запуск переходов, и таймер, и мостик высоты в финализации */
    let duration = null;
    let easing = null;

    /* Финал - по концу перехода высоты. transitionend всплывает от
       потомков (hover-переходы и т.п.), поэтому фильтруем и цель, и
       свойство */
    function onTransitionEnd(event) {
        if (event.target === event.currentTarget &&
            event.propertyName === "grid-template-rows") {
            finish();
        }
    }

    function finish() {
        /* Серию сменили: наша финализация не нужна и опасна - она
           разобрала бы inline-стили, которыми сейчас управляет новая
           серия. Снимаем своих слушателей и уходим, не трогая DOM */
        if (token !== runToken) {
            listeners.abort();
            clearTimeout(timer);
            return;
        }

        if (finished) {
            return;
        }

        finished = true;
        listeners.abort();
        clearTimeout(timer);

        /* Прятать контент можно только теперь: до этого момента высоту
           досье анимировал трек 0fr -> 1fr. Кроме участников серии,
           здесь же корректно догоняются и "осиротевшие" карточки,
           чьё закрытие прервала новая серия.

           Баннер к этому моменту доехал до закрытого размера ещё в
           полёте, так что перестройка шапки из сайдбара в постер
           остаётся почти непрерывной - остаются пара пикселей разницы
           отступов. Их сглаживает мостик height: замеряем высоты до
           и после open = false и тем же приёмом First/Last/Invert
           доводим коробку transition'ом. Важно: именно height, а не
           max-height - мостик должен ДЕРЖАТЬ коробку выше контента,
           а max-height умеет только ограничивать её сверху */
        const bridged = [];

        for (const card of cards) {
            const reveal = card.querySelector(".building-reveal");

            if (card.open && !reveal.classList.contains("is-open")) {
                const was = card.getBoundingClientRect().height;
                card.open = false;
                const now = card.getBoundingClientRect().height;

                if (Math.abs(was - now) > 1) {
                    bridged.push({ card: card, from: was, to: now });
                }
            }
        }

        /* Костыли серии больше не нужны: карточки уже в конечных
           состояниях, inline-значения совпадают с естественными */
        for (const card of cards) {
            card.style.transition = "";
            card.style.transform = "";
            card.style.width = "";
            card.style.gridTemplateColumns = ""; // треки - назад к CSS
            card.classList.remove("is-closing");

            const banner = card.querySelector(".building-banner");

            if (banner) {
                banner.style.height = "";
                banner.style.transition = "";
            }
        }

        /* Карточка уже вернулась в свою ячейку (это случилось ещё при
           переключении, инверсия держала её на старом месте). Мгновенный
           скролл - та же страховка видимости, что и раньше */
        if (closing.length > 0) {
            rescueHeader(closing[0], false);
        }

        if (bridged.length === 0) {
            grid.classList.remove("is-flipping");
            return;
        }

        /* Мостик: сначала коробка стоит на старой высоте (в том же
           кадре, что и open = false - промежуточную высоту никто
           не видит), затем доводим её transition'ом */
        for (const item of bridged) {
            item.card.style.height = item.from + "px";
        }

        requestAnimationFrame(function () {
            requestAnimationFrame(function () {
                for (const item of bridged) {
                    item.card.style.transition =
                        "height " + duration + " " + easing;
                    item.card.style.height = item.to + "px";
                }
            });
        });

        /* Снимаем мостик одним таймером, когда он доехал. is-flipping
           держим до конца мостика: пока коробка выше своей ячейки,
           соседи не должны растягиваться под неё */
        setTimeout(function () {
            if (token !== runToken) {
                return; // серию сменили: новая серия всё подчистила сама
            }

            for (const item of bridged) {
                item.card.style.height = "";
                item.card.style.transition = "";
            }

            grid.classList.remove("is-flipping");
        }, parseFloat(duration) * 1000 + 150);
    }

    /* ---------- PLAY ----------
       "Инвертированный" кадр обязан реально отрисоваться, иначе
       браузер склеит стили в один кадр и переход не запустится.
       Двойной requestAnimationFrame - классическая страховка */
    requestAnimationFrame(function () {
        requestAnimationFrame(function () {
            if (token !== runToken) {
                return; // серию уже сменили
            }

            /* Высота стартует только теперь: досье уже отрисовано
               свёрнутым, и 0fr -> 1fr запустится как положено */
            for (const card of opening) {
                card.querySelector(".building-reveal").classList.add("is-open");
            }
            for (const card of closing) {
                card.querySelector(".building-reveal").classList.remove("is-open");
            }

            /* Темп читаем из CSS уже после переключения is-open:
               у раскрытия и сворачивания длительности разные */
            const sample = (opening[0] || closing[0]).querySelector(
                ".building-reveal"
            );
            const sampleStyle = getComputedStyle(sample);
            duration = sampleStyle.transitionDuration; // "0.45s" / "0.3s"
            easing = sampleStyle.transitionTimingFunction;

            /* Ширина, позиция и треки колонок - тем же темпом, что и
               высота. Треки интерполируются попарно (px с px), так что
               первая колонка и баннер в ней едут плавно */
            const transition =
                "width " + duration + " " + easing + ", " +
                "transform " + duration + " " + easing + ", " +
                "grid-template-columns " + duration + " " + easing;

            for (const card of cards) {
                card.style.transition = transition;
                card.style.transform = "";

                if (widthTargets.has(card)) {
                    card.style.width = widthTargets.get(card) + "px";
                }

                if (trackTargets.has(card)) {
                    card.style.gridTemplateColumns = trackTargets.get(card);
                }
            }

            /* Баннеры: высота тем же темпом (ширину ведут треки) */
            for (const item of bannerTargets.values()) {
                item.banner.style.transition =
                    "height " + duration + " " + easing;
                item.banner.style.height = item.height + "px";
            }

            /* Вооружаем финал здесь, а не при запуске серии: если
               серию прервали до этого кадра, она не оставит после
               себя ни слушателей, ни таймера */
            for (const card of opening.concat(closing)) {
                card.querySelector(".building-reveal").addEventListener(
                    "transitionend",
                    onTransitionEnd,
                    { signal: listeners.signal }
                );
            }

            /* Страховка на случай "transitionend не случился"
               (вкладка в фоне, transition: none) - таймер с запасом */
            timer = setTimeout(finish, parseFloat(duration) * 1000 + 250);
        });
    });

    /* Карточка переезжает на отдельную строку - мягко скроллим за
       ней (scrollIntoView ориентируется на раскладку, transform ему
       не мешает) */
    if (opening.length > 0) {
        rescueHeader(opening[0], true);
    }
}

/* После перестройки сетки шапка может выпрыгнуть из вида: карточка
   переезжает на отдельную строку и меняет высоту. block: "nearest"
   скроллит минимально - только если шапка реально не видна.
   При открытии скроллим плавно, при закрытии - мгновенно. */
function rescueHeader(card, smooth) {
    card.querySelector(".building-header").scrollIntoView({
        behavior: smooth ? "smooth" : "auto",
        block: "nearest",
    });
}

/* Закрытие по клавише Escape (мини-задание).
 *
 * Esc       - закрывает верхнюю открытую карточку;
 * Shift+Esc - закрывает сразу все открытые.
 *
 * Селектор "details.card.building[open]" принципиален: он не цепляет
 * вложенные details улучшений (те тоже открываются через [open], но
 * по Esc закрывать нужно именно карточки).
 *
 * Отдельная забота - фокус. После клика по шапке фокус остаётся на
 * <summary>, и первое же нажатие клавиши переводит его в режим
 * :focus-visible - вокруг шапки расцветает жёлтая рамка. Поэтому
 * после закрытия фокус снимаем (blur). Клавиатурным пользователям
 * рамка всё равно остаётся: пока они ходят по шапкам Tab'ом,
 * focus-visible включён по-честному */
function onDocumentKeydown(event) {
    if (event.key !== "Escape") {
        return;
    }

    const openCards = Array.from(
        grid.querySelectorAll("details.card.building[open]")
    );

    if (openCards.length === 0) {
        /* Закрывать нечего, но фокус с шапки снять стоит: иначе само
           нажатие Esc "включит" жёлтую рамку на сфокусированной
           шапке закрытой карточки */
        releaseFocus();
        return;
    }

    /* У Chrome есть встроенное поведение: Esc сам закрывает открытый
       <details> - мгновенно и без нашей анимации. Отменяем его и
       закрываем по-своему */
    event.preventDefault();

    if (!grid.classList.contains("anim")) {
        /* prefers-reduced-motion: анимировать нечем, закрываем сразу */
        for (const card of openCards) {
            card.open = false;
        }
    } else if (event.shiftKey) {
        runFlip([], openCards); // Shift+Esc - все открытые
    } else {
        runFlip([], [openCards[0]]); // Esc - верхняя открытая
    }

    releaseFocus();
}

/* Снимаем фокус, если он внутри сетки карточек. После закрытия
   карточки он всё равно потерялся бы (контент спрятан) - так уводим
   его в body заранее и без жёлтой рамки */
function releaseFocus() {
    const focused = document.activeElement;

    if (focused && focused !== document.body && grid.contains(focused)) {
        focused.blur();
    }
}

/* ================================================================
 * МИНИ-ЗАДАНИЕ №4 - счётчик построек над сеткой
 * ------------------------------------------------------------
 * В settlement.html уже готово место: <span id="buildings-counter">
 * в абзаце под заголовком "Постройки". Напиши функцию, которая
 * выводит туда строку вида "Построено: 2 · Проекты: 0" и вызови её
 * в renderCamp рядом с updateCampParams.
 *
 * Всё нужное уже есть:
 *   - данные лежат в переменной allBuildings (её заполняет renderCamp);
 *   - "построенные" - это allBuildings.filter(b => b.status === "built"),
 *     "проекты" - b.status === "project" (черновики не считаем);
 *   - количество - .length у массива;
 *   - найти элемент - document.getElementById("buildings-counter");
 *   - записать текст - свойство .textContent (или innerHTML, если
 *     захочешь выделить числа тегом <b>, как в метках карточек).
 *
 * Как проверить себя: открой buildings.json, найди черновик
 * "Каменный карьер" и поставь ему "status": "project" - после
 * обновления страницы счётчик должен показать "Проекты: 1".
 * ================================================================ */

/* Поехали: скрипт подключён с defer, DOM уже построен */
loadCampData();
