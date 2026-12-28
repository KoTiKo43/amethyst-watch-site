"use strict";

/* settlement.js - страница "Поселение". Две независимые части.
 *
 * ЧАСТЬ 1. ДАННЫЕ. Карточки построек, "Параметры
 * лагеря" и сводка собираются из data/buildings.json; ресурсы склада -
 * из data/resources.json (его ГМ правит одной строкой после сессии);
 * журналы (изучение карты региона и другие записи) - из data/logs.json;
 * обзор "Что можно построить и улучшить" и фильтры карточек -
 * тоже из данных. Новое здание - один блок в JSON, HTML не трогаем.
 * Черновики (status: "draft") на страницу не попадают - это образцы
 * для копирования. Без JavaScript секции остаются каркасами: список
 * параметров и ресурсы показывают запасные числа из HTML (см.
 * комментарий в settlement.html), а сетка карточек - пустой.
 *
 * ЧАСТЬ 2. АНИМАЦИЯ (этап 0 + полировка). Плавное "диагональное"
 * раскрытие карточек построек - см. большой комментарий перед
 * runFlip. Вешается на сетку уже ПОСЛЕ того, как карточки
 * сгенерированы из данных. */

/* ================================================================
 * ЧАСТЬ 1. ДАННЫЕ: data/buildings.json -> карточки и сводки
 * ================================================================ */

const BUILDINGS_URL = "data/buildings.json";

/* склад аванпоста. Отдельный маленький файл, чтобы ГМ
   мог обновлять запасы, не открывая большой data/buildings.json */
const RESOURCES_URL = "data/resources.json";

/* Журналы - записи не про постройки: изучение карты региона,
   прогресс исследований и всё, что ГМ ведёт в формате
   "дата - кто - что". Файл необязательный: не загрузился -
   секция журналов остаётся спрятанной, страница работает дальше */
const LOGS_URL = "data/logs.json";

/* Префикс id карточки журнала - аналог CARD_ID_PREFIX у построек:
   страхует адреса карточек разных видов от совпадения */
const LOG_ID_PREFIX = "log-";

/* Подписи статусов для бейджа карточки. built/project кроме подписи
   ещё и красят бейдж (CSS по data-status) */
const STATUS_LABEL = { built: "Построено", project: "Проект" };

/* Статусы постройки. STATUS_LABEL для валидатора не годится: он
   про рендер, и черновиков (draft) в нём нет специально - они на
   страницу не попадают */
const KNOWN_STATUSES = new Set(["built", "project", "draft"]);

/* У улучшений черновиков не бывает: черновик - это целая
   постройка-образец для копирования */
const KNOWN_UPGRADE_STATUSES = new Set(["built", "project"]);

const grid = document.querySelector(".buildings-grid");
const campList = document.querySelector(".bonuses-list--camp");
const summarySlot = document.getElementById("camp-summary");

/* Список карточек журналов. Секции может не быть на странице -
   тогда logsList === null и весь код журналов молчит */
const logsList = document.querySelector(".camp-logs__list");

/* Все загруженные здания (включая черновики): их видит счётчик
   построек и проверки проектов */
let allBuildings = [];

/* Ресурсы склада из data/resources.json: null - файл не загрузился.
   Тогда страница работает, но проверка "хватает ли материалов"
   в обзоре проектов пропускается (запасы неизвестны) */
let campResources = null;

/* Журналы из data/logs.json: null - файла нет (или не загрузился),
   тогда секция журналов остаётся спрятанной */
let campLogs = null;

/* Итоговые параметры лагеря (та же карта, что питает список
   "Параметры лагеря" и сводку). Заполняется в renderCamp ДО
   отрисовки карточек: вердикт проекта в его досье ("параметр
   Достаток: 0 из 3") сверяется с живыми суммами через checkProject */
let campParamTotals = null;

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

        const data = await response.json();

        /* Ресурсы не критичны для страницы: не загрузились -
           предупреждение в консоль, карточки строятся как обычно */
        try {
            const res = await fetch(RESOURCES_URL);

            if (!res.ok) {
                throw new Error("HTTP " + res.status);
            }

            campResources = await res.json();
        } catch (error) {
            console.warn(
                "Не удалось загрузить " + RESOURCES_URL +
                " - проверка запасов в обзоре проектов отключена",
                error
            );
        }

        /* Журналы не критичны вдвойне: файла может не быть вовсе
           (не каждому поселению он нужен). Не загрузился - прячем
           секцию и пишем в консоль, страница работает дальше */
        try {
            const logsResponse = await fetch(LOGS_URL);

            if (!logsResponse.ok) {
                throw new Error("HTTP " + logsResponse.status);
            }

            campLogs = await logsResponse.json();
        } catch (error) {
            console.info(
                "Не удалось загрузить " + LOGS_URL +
                " - секция журналов спрятана (" + error.message + ")"
            );
        }

        renderCamp(data);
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

/* ================================================================
 * ПРОВЕРКА ДАННЫХ: отчёт ГМу об опечатках в data/buildings.json
 * ================================================================ */

/* Проверка файла целиком. Возвращает { errors, notices }:
   errors - то, из-за чего страница врёт (неизвестный статус,
   бонус строкой, кривая строка таблицы); notices - замечания
   о нормальной жизни кампании (требование ссылается на постройку,
   которую ещё не описали в файле). Плашка на странице появляется
   только из-за errors; notices живут в консоли и ГМа не дёргают */
function validateCampData(data) {
    if (!Array.isArray(data.buildings)) {
        return {
            errors: ["В файле нет массива buildings - карточки строить" +
                " не из чего. Проверь структуру: { \"buildings\": [ ... ] }"],
            notices: [],
        };
    }

    return validateBuildings(data.buildings);
}

/* Проверки двухпроходные: постройки ссылаются друг на друга по
   именам (требования "построено: ..."), и ссылка может указывать
   на блок, описанный ниже по файлу. Поэтому сначала собираем все
   имена (проход 1 - формат полей), и только потом проверяем
   ссылки (проход 2) */
function validateBuildings(buildings) {
    const errors = [];
    const notices = [];
    const byName = new Map(); // имя -> постройка
    const bySlug = new Map(); // слаг ссылки -> имя постройки

    /* Реестр параметров живёт в HTML (список "Параметры лагеря").
       Берём оттуда, чтобы поймать опечатку в требовании-параметре
       ("Достатокк >= 3" не выполнится никогда, а выглядит как
       "ещё не накопили"). На странице без списка - не наша страница,
       проверку пропускаем */
    const knownParams = campList
        ? new Set(Array.from(
            campList.querySelectorAll("li"),
            (li) => li.dataset.param
        ))
        : null;

    /* ---------- Проход 1: формат полей ---------- */
    for (const b of buildings) {
        if (!b.name) {
            errors.push("Постройка без имени (name) - требования и" +
                " сводка различают постройки по именам, эту не найти");
            continue; // имя - ключ ко всем сообщениям ниже
        }

        if (byName.has(b.name)) {
            errors.push("Имя \"" + b.name + "\" встречается дважды -" +
                " вклад одного из дублей потеряется в подсчётах");
        }
        byName.set(b.name, b);

        /* Слаг - адрес карточки в ссылке (раздел "ССЫЛКИ НА
           ПОСТРОЙКИ" ниже). Имена, отличающиеся только регистром
           или знаками ("Таверна" и "таверна!"), дают один адрес:
           ссылка открывала бы только первую карточку */
        const slug = cardSlug(b.name);

        if (slug === "") {
            errors.push(b.name + ": из имени не выходит адрес" +
                " карточки - в нём нет ни букв, ни цифр");
        } else if (bySlug.has(slug)) {
            errors.push("\"" + bySlug.get(slug) + "\" и \"" + b.name +
                "\": имена разные, а адрес #" + slug + " один - ссылка" +
                " откроет только первую из карточек");
        } else {
            bySlug.set(slug, b.name);
        }

        if (!KNOWN_STATUSES.has(b.status)) {
            errors.push(b.name + ": неизвестный статус " +
                JSON.stringify(b.status) +
                " (жду built, project или draft) - карточка не" +
                " красится, не фильтруется и в подсчёты не попадает");
        }

        checkCost(b.name, b.cost, errors);
        checkParams(b.name, b.params, errors);
        checkEffectsRows(b.name, b.effects, errors);
        checkRequirementsFormat(b.name, b.requirements, knownParams, errors);
        checkUnlocks(b.name, b.unlocks, errors);
        checkDossierImages(b.name, b, errors);

        for (const up of b.upgrades || []) {
            const owner = b.name + " → улучшение \"" +
                (up.name || "без имени") + "\"";

            if (!KNOWN_UPGRADE_STATUSES.has(up.status)) {
                errors.push(owner + ": неизвестный статус " +
                    JSON.stringify(up.status) + " (жду built или project)");
            }

            if (b.status !== "built" && up.status === "built") {
                errors.push(owner + ": помечено как построенное, а сама" +
                    " постройка - нет. Улучшение не может быть построено" +
                    " раньше постройки (частая ошибка при копировании блока)");
            }

            checkCost(owner, up.cost, errors);
            checkParams(owner, up.params, errors);
            checkEffectsRows(owner, up.effects, errors);
            checkRequirementsFormat(owner, up.requirements, knownParams, errors);
        }
    }

    /* ---------- Проход 2: ссылки на другие постройки ---------- */
    for (const b of buildings) {
        if (!b.name) {
            continue;
        }

        checkRequirements(b.name, b.requirements, byName, notices);

        for (const up of b.upgrades || []) {
            if (up.name) {
                checkRequirements(b.name + " → " + up.name,
                    up.requirements, byName, notices);
            }
        }
    }

    return { errors: errors, notices: notices };
}

/* Параметры [{ name, bonus }]: бонус обязан быть числом. Строка
   "+2" страницу не рушит, но тихо портит все суммы - сложение с
   числом даст склейку строк */
function checkParams(owner, params, problems) {
    for (const p of params || []) {
        if (!p.name) {
            problems.push(owner + ": параметр без имени (name)");
        }

        if (typeof p.bonus !== "number") {
            problems.push(owner + ": параметр \"" + p.name + "\" - бонус " +
                JSON.stringify(p.bonus) + " не число (в JSON - без кавычек)");
        }
    }
}

/* Строки таблиц эффектов обязаны совпадать по длине с колонками.
   Формат допускает одну таблицу объектом - учитываем и это */
function checkEffectsRows(owner, effects, problems) {
    const tables = Array.isArray(effects)
        ? effects
        : (effects ? [effects] : []);

    for (const table of tables) {
        const width = (table.columns || []).length;
        const rows = table.rows || [];

        for (let i = 0; i < rows.length; i++) {
            const cells = Array.isArray(rows[i]) ? rows[i].length : null;

            if (cells !== width) {
                problems.push(owner + ": таблица \"" +
                    (table.caption || "эффекты") + "\", строка " + (i + 1) +
                    " - " + (cells === null ? "не массив" : cells + " ячеек") +
                    " вместо " + width);
            }
        }
    }
}

/* Стоимость: все валюты - числа. Строка "1800" страницу не рушит,
   но тихо портит проверку "хватает ли материалов" склейкой строк */
function checkCost(owner, cost, errors) {
    for (const key of ["materials", "gold", "merit"]) {
        const value = (cost || {})[key];

        if (value !== undefined && typeof value !== "number") {
            errors.push(owner + ": стоимость, поле \"" + key + "\" - " +
                JSON.stringify(value) + " не число (в JSON - без кавычек)");
        }
    }
}

/* Формат требований-параметров: [{ name, min }]. Имя обязано быть
   из реестра "Параметры лагеря" - опечатку в имени страница не
   отличит от нуля, и требование повиснет навсегда */
function checkRequirementsFormat(owner, requirements, knownParams, errors) {
    for (const p of (requirements || {}).params || []) {
        if (!p.name) {
            errors.push(owner + ": требование-параметр без имени (name)");
        } else if (knownParams && !knownParams.has(p.name)) {
            errors.push(owner + ": в требованиях параметр \"" + p.name +
                "\", которого нет в списке \"Параметры лагеря\"" +
                " (settlement.html) - опечатка или новый параметр," +
                " который забыли добавить в список?");
        }

        if (typeof p.min !== "number") {
            errors.push(owner + ": требование-параметр \"" + p.name +
                "\" - порог " + JSON.stringify(p.min) +
                " не число (в JSON - без кавычек)");
        }
    }
}

/* "Открывает": у каждого элемента обязаны быть тип (label - "Вариант
   обучения", "Зачарование", "Решение"...) и имя. Заметки -
   свободный текст, их не проверяем */
function checkUnlocks(owner, unlocks, errors) {
    for (const u of unlocks || []) {
        const name = owner + " → открывает \"" +
            (u.name || "без имени") + "\"";

        if (!u.label) {
            errors.push(name + ": не указан тип (label) - \"Вариант" +
                " обучения\", \"Зачарование\", \"Решение\" и т.п.");
        }

        if (!u.name) {
            errors.push(owner + ": элемент \"Открывает\" без имени (name)");
        }

        checkCost(name, u.cost, errors);
    }
}

/* Картинки досье: у справочной картинки (referenceImage) и у
   картинок галерей обязан быть src - без него на страницу
   попадёт сломанный <img> вместо полезной информации */
function checkDossierImages(owner, building, errors) {
    const ref = building.referenceImage;

    if (ref && !ref.src) {
        errors.push(owner + ": справочная картинка (referenceImage)" +
            " без src - нечего показывать");
    }

    for (const g of building.galleries || []) {
        const title = g.title || "без названия";
        const images = (g.images || []).map((im) =>
            typeof im === "string" ? { src: im } : im
        );

        if (images.length === 0) {
            errors.push(owner + ": галерея \"" + title + "\" пуста -" +
                " нечего показать");
        }

        for (const im of images) {
            if (!im.src) {
                errors.push(owner + ": галерея \"" + title + "\"," +
                    " картинка без src");
            }
        }
    }
}

/* Требования "построено: ...". Это не ошибка, а замечание: кампания
   живёт, и проект может ссылаться на постройку, которую ещё не
   описали в файле (или на черновик-заготовку). Плашкой ГМа дёргать
   не стоит, но в консоли пусть висит - чтобы не потерялось */
function checkRequirements(owner, requirements, byName, notices) {
    for (const name of (requirements || {}).buildings || []) {
        const target = byName.get(name);

        if (!target) {
            notices.push(owner + ": в требованиях указана постройка \"" +
                name + "\", которой пока нет в файле. Если это не" +
                " опечатка - добавь её блок в data/buildings.json, когда" +
                " постройка появится в игре");
        } else if (target.status === "draft") {
            notices.push(owner + ": требуется \"" + name + "\", но она" +
                " пока в черновиках - проект будет недоступен, пока" +
                " черновик не построят");
        }
    }
}

/* Русские окончания для счётчика: 1 проблема, 2 проблемы,
   5 проблем (числа 11-14 - всегда "проблем") */
function problemsWord(count) {
    const ones = count % 10;
    const hundreds = count % 100;

    if (ones === 1 && hundreds !== 11) {
        return "проблема";
    }
    if (ones >= 2 && ones <= 4 &&
        hundreds !== 12 && hundreds !== 13 && hundreds !== 14) {
        return "проблемы";
    }
    return "проблем";
}

/* Печать отчёта. Плашка на странице - только про ошибки: замечания
   о неописанных постройках - нормальное состояние живой кампании,
   и дёргать ими ГМа не надо. Консоль показывает всё: ошибки -
   предупреждениями, замечания - обычными строками */
function reportDataProblems(report) {
    const banner = document.getElementById("data-problems");

    if (banner && report.errors.length > 0) {
        banner.hidden = false;
        banner.textContent =
            "В данных поселения " + report.errors.length + " " +
            problemsWord(report.errors.length) +
            " - в консоли браузера (F12) есть список.";
    }

    if (report.errors.length === 0 && report.notices.length === 0) {
        console.info("data/buildings.json: проверка прошла, ошибок нет");
        return;
    }

    console.groupCollapsed("data/buildings.json: ошибок - " +
        report.errors.length + ", замечаний - " + report.notices.length);

    for (const text of report.errors) {
        console.warn("- " + text);
    }
    for (const text of report.notices) {
        console.info("- " + text);
    }

    console.groupEnd();
}

/* Главная сборка: карточки в сетку + пересчёт сводок + анимация */
function renderCamp(data) {
    allBuildings = Array.isArray(data.buildings) ? data.buildings : [];

    /* Проверка данных: постройки и, если загрузились, журналы.
       Список проблем один на оба файла - плашка и консоль тоже */
    const report = validateCampData(data);

    if (campLogs) {
        report.errors.push(...validateLogs(campLogs));
    }

    reportDataProblems(report);

    /* Суммы параметров - ДО отрисовки карточек: вердикт проекта в
       досье ("параметр Достаток: 0 из 3") сверяется с ними через
       checkProject, а карточки строятся раньше обзора */
    const byParam = sumParams(allBuildings);
    campParamTotals = byParam;

    grid.innerHTML = allBuildings
        .filter((b) => b.status !== "draft")
        .map(renderBuildingCard).join("");

    updateCampParams(byParam);
    updateBuildingsCounter();
    renderCampSummary(allBuildings, byParam);
    updateCampResources();     /* ресурсы склада */
    renderProjectsOverview();  /* обзор проектов */
    renderLogs();              /* журналы (data/logs.json) */
    initBuildingsFilter();     /* фильтры карточек */

    openCardFromLocation();    /* досье по ссылке #имя-постройки */
    initCardAnimations();
}

/* ---------- Шаблоны карточек ---------- */

function renderBuildingCard(b) {
    const badge = STATUS_LABEL[b.status] || b.status;
    const tags = buildingTags(b);
    const affordable = b.status === "project" && checkProject(b).ok ? " is-affordable" : "";

    /* Построено ли. От этого зависит, как показывать параметры:
       золотые числа - работающие бонусы, серые пунктирные -
       плановые, они заработают только после постройки */
    const built = b.status === "built";

    return `
<details class="card building-card${affordable}" id="${CARD_ID_PREFIX}${cardSlug(b.name)}" data-status="${esc(b.status)}">
  <summary class="card__header${b.image ? "" : " card__header--no-banner"}">
    ${b.image ? '<img class="card__banner" src="' + esc(b.image) + '" alt="' + esc(b.imageAlt || "") + '" />' : ""}
    ${referenceImageHtml(b.referenceImage)}
    <h3 class="card__name">${esc(b.name)}</h3>
    <span class="card__tags">
      <span class="card__status">${esc(badge)}</span>
      ${tags}
    </span>
  </summary>
  <div class="card__reveal">
    <div class="card__body">
      <div class="card__dossier">
        ${costBlock(b.cost)}
        ${requirementsBlock(b.requirements)}
        ${b.status === "project" ? projectVerdictBlock(b) : ""}
        ${b.description ? "<p>" + esc(b.description) + "</p>" : ""}
        ${(b.params || []).length > 0 ? `
        <h4>Параметры лагеря${built ? "" : " (запланированы)"}</h4>
        <ul class="bonuses-list${built ? "" : " is-planned"}">
          ${b.params.map((p) => "<li>" + esc(p.name) + " <b>" + bonusText(p.bonus) + "</b></li>").join("\n          ")}
        </ul>
        ${built ? "" : '<p class="meta-info">Бонусы заработают, когда постройку возведут.</p>'}` : ""}
        ${effectsBlocks(b.effects)}
        ${unlocksBlock(b.unlocks)}
        ${notesBlock(b.notes)}
        ${upgradesBlock(b.upgrades)}
        ${galleriesBlock(b.galleries)}
      </div>
    </div>
  </div>
</details>`;
}

/* ---------- Фронт карточки: теги с итоговыми бонусами ---------- */

/* Итоговые бонусы постройки: собственные параметры плюс параметры
 * ПОСТРОЕННЫХ улучшений, слагаемые по имени параметра.
 *
 * Пример: Система укреплений даёт Военное дело +1, построенная
 * Деревянная стена - ещё +1, и фронт карточки честно показывает
 * "Военное дело +2". Каменная стена пока проект и в сумму не
 * входит: её бонусы ещё не работают. У постройки-проекта
 * учитываются только собственные параметры - улучшения у
 * непостроенного здания стоять не могут.
 *
 * Исключение - улучшение-уровень с paramsReplace: оно пишет в
 * params новый ИТОГ по своим параметрам, а не прирост. "Второй
 * уровень" госпиталя даёт Здоровье +4 целиком, замещая +1 базы, -
 * иначе сумма показала бы +5, чего в игре нет.
 *
 * Через эту же функцию считает sumParams ("Параметры лагеря" и
 * сводка) - правило подсчёта одно, и фронт карточки с итогами
 * разъехаться не могут.
 *
 * Возвращает Map: имя параметра -> суммарный бонус. Порядок - как
 * в JSON: сначала параметры постройки, потом улучшений */
function mergedParams(b) {
    const totals = new Map();

    const add = (list) => {
        for (const p of list) {
            totals.set(p.name, (totals.get(p.name) || 0) + p.bonus);
        }
    };

    add(b.params || []);

    if (b.status === "built") {
        for (const up of b.upgrades || []) {
            if (up.status !== "built") {
                continue;
            }

            /* Уровень замещает базу: по его параметрам старый вклад
               обнуляется, потом добавляется новый итог */
            if (up.paramsReplace) {
                for (const p of up.params || []) {
                    totals.set(p.name, 0);
                }
            }

            add(up.params || []);
        }
    }

    return totals;
}

/* Расшифровка суммы из mergedParams: по каждому параметру - кто и
   сколько дал. Источник - имя самой постройки для её параметров и
   имя улучшения для его. Эту карту использует buildingTags для
   title-подсказки на теге: "Система укреплений +1, Деревянная
   стена +1". У проекта учитываются только собственные параметры -
   как и в mergedParams, правила должны совпадать. Улучшение-уровень
   (paramsReplace) убирает базу из подсказки: вклад госпиталя
   называет "Второй уровень +4", без устаревшего "+1 базы" */
function paramSources(b) {
    const sourcesByParam = new Map();

    const add = (sourceName, list) => {
        for (const p of list) {
            if (!sourcesByParam.has(p.name)) {
                sourcesByParam.set(p.name, new Map());
            }

            const perSource = sourcesByParam.get(p.name);
            perSource.set(sourceName, (perSource.get(sourceName) || 0) + p.bonus);
        }
    };

    add(b.name, b.params || []);

    if (b.status === "built") {
        for (const up of b.upgrades || []) {
            if (up.status !== "built") {
                continue;
            }

            /* Уровень замещает базу: вклад самой постройки по этим
               параметрам больше не действует */
            if (up.paramsReplace) {
                for (const p of up.params || []) {
                    const perSource = sourcesByParam.get(p.name);

                    if (perSource) {
                        perSource.delete(b.name);
                    }
                }
            }

            add(up.name, up.params || []);
        }
    }

    return sourcesByParam;
}

/* Теги на шапке карточки - то, что видно рядом с бейджем статуса:
   один тег на параметр, улучшения своих тегов не плодят, а
   вливаются в общую сумму */
function buildingTags(b) {
    const sourcesByParam = paramSources(b);
    let html = "";

    for (const [name, bonus] of mergedParams(b)) {
        const perSource = sourcesByParam.get(name);
        let titleAttr = "";

        if (perSource && perSource.size > 1) {
            const parts = [];

            for (const [sourceName, sourceBonus] of perSource) {
                parts.push(sourceName + " " + bonusText(sourceBonus));
            }

            titleAttr = ' title="' + esc(parts.join(", ")) + '"';
        }

        html += '<span class="card__tag"' + titleAttr + '>' + esc(name) +
            " <b>" + bonusText(bonus) + "</b></span>";
    }

    return html;
}

/* Пункт строки фактов - "подпись: значение". Подпись чуть ярче
   значения: по ней глаз находит нужный факт, особенно когда значение
   длинное ("доп. условия") */
function metaItem(label, valueHtml) {
    return '<span class="meta-line__item"><span class="meta-line__label">' + label +
        "</span> " + valueHtml + "</span>";
}

/* Блок стоимости. Отсутствующие валюты не печатаем: у улучшений и
   "Открывает"-элементов бывают только материалы, только золото
   или только заслуги. Заголовок можно задать свой ("Стоимость
   обучения"), а можно убрать вовсе - тогда печатается одна
   мета-строка, как внутри "Открывает"-карточек */
function costBlock(cost, heading) {
    if (!cost) {
        return "";
    }

    const items = [];

    if (cost.materials !== undefined) {
        items.push(metaItem("материалы:", esc(cost.materials)));
    }
    if (cost.gold !== undefined) {
        items.push(metaItem("золото:", esc(cost.gold)));
    }
    if (cost.merit !== undefined) {
        items.push(metaItem("заслуги:", esc(cost.merit)));
    }

    /* Доп. условия цены, которых нет в числах: репутация, редкие
       компоненты. Пишутся строкой или массивом строк */
    for (const line of asList(cost.extra)) {
        items.push(metaItem("доп. условия:", esc(line)));
    }

    if (items.length === 0) {
        return "";
    }

    const title = heading === undefined
        ? "Стоимость строительства"
        : heading;

    return `
        ${title ? "<h4>" + esc(title) + "</h4>\n        " : ""}<p class="meta-line">
          ${items.join("\n          ")}
        </p>`;
}

/* Блок "Требования к эксплуатации": персонал, нужные постройки,
   договоры, пороги параметров лагеря и прочие условия свободным
   текстом ("нет дефицита", "шаман Крикун жив и в поселении") */
function requirementsBlock(req) {
    if (!req) {
        return "";
    }

    const items = [];

    if (req.staff !== undefined) {
        items.push(metaItem("персонал:", esc(req.staff)));
    }
    if (req.buildings) {
        items.push(metaItem("построено:", esc(req.buildings.join(", "))));
    }
    if (req.contracts) {
        items.push(metaItem("договор:", esc(req.contracts.join(", "))));
    }
    for (const p of req.params || []) {
        items.push(metaItem("параметр:", esc(p.name) + " ≥ " + esc(p.min)));
    }

    /* Прочие условия эксплуатации ("Доп. условия" из топика Discord):
       присутствие персонажа, отсутствие дефицита.
       other и extra - синонимы, принимаем оба */
    for (const text of [...(req.other || []), ...asList(req.extra)]) {
        items.push(metaItem("доп. условия:", esc(text)));
    }

    if (items.length === 0) {
        return "";
    }

    return `
        <h4>Требования к эксплуатации</h4>
        <p class="meta-line">
          ${items.join("\n          ")}
        </p>`;
}

/* Вторая картинка шапки - справочная (листовка, свиток с
 * услугами). Показывается только в раскрытой карточке, под
 * баннером: шапка открытой карточки - это сайдбар, и справка
 * встаёт "рядом с основной картинкой", как на доске в игре.
 * Свёрнутый фронт карточки остаётся чистым - одна картинка */
function referenceImageHtml(ref) {
    if (!ref || !ref.src) {
        return "";
    }

    return '<img class="card__banner card__reference" src="' +
        esc(ref.src) + '" alt="' + esc(ref.alt || "") + '" />' +
        (ref.caption
            ? '\n    <p class="card__caption">' + esc(ref.caption) + "</p>"
            : "");
}

/* Эффекты постройки. Таблиц может быть НЕСКОЛЬКО - например,
 * активные и пассивные одновременно. В JSON это массив:
 *   "effects": [
 *     { "caption": "Активные эффекты", "columns": [...], "rows": [...] },
 *     { "caption": "Пассивные эффекты", "columns": [...], "rows": [...] }
 *   ]
 *
 * Подпись (caption) печатается видимым заголовком над таблицей */
function effectsBlocks(effects) {
    if (!effects) {
        return "";
    }

    const list = Array.isArray(effects) ? effects : [effects];

    return list.map((table) => {
        const html = effectsTable(table);

        if (html === "") {
            return ""; // пустая таблица пропускается вместе с заголовком
        }

        const heading = table.caption
            ? "\n        <h4>" + esc(table.caption) + "</h4>"
            : "";

        return heading + html;
    }).join("");
}

/* Одна таблица эффектов. Колонки у построек разные (у бара четыре,
   у укреплений одна), поэтому и шапка, и строки едут из данных */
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

/* Улучшение (уровень постройки): стоимость, требования, вердикт
 * проекта, бонусы к параметрам, заметки и - если уровень их имеет -
 * собственные таблицы эффектов (у "Второго уровня" постов появляется
 * активный эффект, которого не было на первом). Описание улучшения
 * показываем абзацем перед эффектами */
function renderUpgrade(up) {
    const items = (up.params || []).map((p) =>
        "<li>Параметр: " + esc(p.name) + " <b>" + bonusText(p.bonus) + "</b></li>"
    );

    /* Заметки - свободный текст; числа со знаком (+2) выделяем золотым.
       Записки идут рукописной строкой (блок note), чтобы отличаться
       от строк-правил выше */
    for (const note of up.notes || []) {
        items.push('<li class="note">' + boldSigned(note) + "</li>");
    }

    return `
        <details class="upgrade"${up.status === "built" ? ' data-status="built"' : ""}>
          <summary>${esc(up.name)}${up.status === "project" ? " (Проект)" : ""}</summary>
          ${costBlock(up.cost)}
          ${requirementsBlock(up.requirements)}
          ${up.status === "project" ? projectVerdictBlock(up) : ""}
          ${up.description ? "<p>" + esc(up.description) + "</p>" : ""}
          ${items.length ? `<ul>
            ${items.join("\n            ")}
          </ul>` : ""}
          ${effectsBlocks(up.effects)}
        </details>`;
}

/* ---------- Дополнения и блок "Открывает" ---------- */

/* Примечания постройки - свободный текст: дополнения к инфе,
   которые ГМ оставлял в комментариях к посту или прямо в статье.
   Лежат листком-запиской (рукописный шрифт, блок note--sheet).
   Числа со знаком подсвечиваются золотом, как в заметках
   улучшений */
function notesBlock(notes) {
    const list = asList(notes);

    if (list.length === 0) {
        return "";
    }

    return `
        <h4>Примечания</h4>
        <ul class="card__notes note note--sheet">
          ${list.map((note) => "<li>" + boldSigned(note) + "</li>").join("\n          ")}
        </ul>`;
}

/* Блок "Открывает": варианты обучения, зачарования, решения,
   снаряжение - всё, доступ к чему даёт постройка. В Discord
   детали живут в комментариях к топику; здесь - сворачиваемые
   блоки рядом с улучшениями */
function unlocksBlock(unlocks) {
    if (!unlocks || unlocks.length === 0) {
        return "";
    }

    return `
        <h4>Открывает</h4>
        ${unlocks.map(renderUnlock).join("\n        ")}`;
}

function renderUnlock(u) {
    const items = (u.notes || []).map((note) =>
        "<li>" + boldSigned(note) + "</li>"
    );

    /* Заметки внутри - записки (блок note): панель "Открывает" уже
       своя рамка, хватает рукописной строки. Без заметок (например,
       помощник, который просто доступен) - пустого списка не выводим */
    return `
        <details class="unlock">
          <summary><span class="unlock__kind">${esc(u.label)}:</span> ${esc(u.name)}</summary>
          ${costBlock(u.cost, "")}
          ${items.length ? `<ul class="note">
            ${items.join("\n            ")}
          </ul>` : ""}
        </details>`;
}

/* Галереи скриншотов - свёрнутые блоки внизу досье. Каждая
 * галерея - своя тема ("Инфузии Элтэя", "Чертежи"): заголовок,
 * необязательная подводка и сетка миниатюр. Клик по миниатюре
 * открывает оригинал в новой вкладке - отдельный лайтбокс
 * не заводим. loading="lazy" важен: скриншотов бывает много,
 * грузим только те, что видны на экране */
function galleriesBlock(galleries) {
    if (!galleries || galleries.length === 0) {
        return "";
    }

    return galleries.map((g) => {
        /* Путь можно написать и строкой, и объектом с подписью */
        const images = (g.images || []).map((im) =>
            typeof im === "string" ? { src: im } : im
        );

        if (images.length === 0) {
            return "";
        }

        const thumbs = images.map((im) =>
            '<a class="gallery__item" href="' + esc(im.src) +
            '" target="_blank" rel="noopener">' +
            '<img src="' + esc(im.src) + '" alt="' +
            esc(im.alt || im.caption || "") + '" loading="lazy" />' +
            (im.caption
                ? '<span class="gallery__caption">' + esc(im.caption) + "</span>"
                : "") +
            "</a>"
        ).join("\n            ");

        return `
        <details class="gallery">
          <summary>${esc(g.title || "Галерея")} <span class="gallery__count">${images.length} ${imagesWord(images.length)}</span></summary>
          ${g.note ? '<p class="meta-info">' + esc(g.note) + "</p>" : ""}
          <div class="gallery__grid">
            ${thumbs}
          </div>
        </details>`;
    }).join("");
}

/* ---------- Подсчёт параметров лагеря ---------- */

/* Считает вклады в параметры лагеря.
 *
 * Правило подсчёта живёт в mergedParams - той же функцией считает
 * и фронт карточки, так что тег "Военное дело +2" и колонка
 * "Система укреплений" в сводке разойтись не могут. Считаются
 * параметры построенного здания плюс параметры его ПОСТРОЕННЫХ
 * улучшений; проекты и черновики не считаются вовсе - их вклад
 * ещё не построен.
 *
 * Возвращает Map: имя параметра -> Map(имя здания -> вклад здания,
 * уже включающий его улучшения) */
function sumParams(buildings) {
    const byParam = new Map();

    for (const b of buildings) {
        if (b.status !== "built") {
            continue;
        }

        for (const [name, bonus] of mergedParams(b)) {
            if (!byParam.has(name)) {
                byParam.set(name, new Map());
            }

            byParam.get(name).set(b.name, bonus);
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
            "В data/buildings.json есть параметр " + name + ", " +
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
          <table class="bonus-table bonus-table--summary">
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

/* ================================================================
 * РЕСУРСЫ СКЛАДА
 * ================================================================ */

/* "Ресурсы лагеря": значения из data/resources.json вписываются в чипы.
   Поле updated необязательное: есть - покажем дату
   "запасы на ...", нет - чип даты остаётся спрятанным. Без
   JavaScript в чипах видны запасные числа из HTML */
function updateCampResources() {
    if (!campResources) {
        return;
    }

    for (const chip of document.querySelectorAll(".camp-params__resources [data-resource]")) {
        const value = campResources[chip.dataset.resource];

        if (value !== undefined) {
            chip.querySelector("b").textContent = value;
        }
    }

    const dateChip = document.querySelector(".camp-params__resources .resource-chip--date");

    if (dateChip && campResources.updated) {
        dateChip.querySelector("b").textContent = campResources.updated;
        dateChip.hidden = false;
    }
}

/* ================================================================
 * ЧТО МОЖНО ПОСТРОИТЬ И УЛУЧШИТЬ
 * ================================================================ */

/* Проверяет один проект (постройку или улучшение со статусом
 * "project"): можно ли строить его ПРЯМО СЕЙЧАС.
 *
 * Что проверяем - по данным, которые у нас есть:
 *   - требование "построено": все ли нужные постройки возведены;
 *   - требование-параметр: хватает ли текущих сумм лагеря
 *     ("Достаток >= 3" сверяется с тем же расчётом, что питает
 *     список "Параметры лагеря" и сводку);
 *   - стоимость: хватает ли материалов, золота и заслуг со склада
 *     (data/resources.json); не хватает - считаем, сколько именно.
 * Персонал, договоры и прочие условия НЕ проверяем: в данных нет
 * списка нанятых и подписанных договоров - они остаются в
 * требованиях как текст.
 *
 * Возвращает { ok, missing }: ok - строить можно, missing - список
 * того, чего не хватает. Если data/resources.json не загрузился,
 * проверка запасов пропускается: ok означает "требования выполнены",
 * а текст обзора добавит оговорку про неизвестные запасы */
function checkProject(project) {
    const missing = [];

    const builtNames = new Set(
        allBuildings
            .filter((b) => b.status === "built")
            .map((b) => b.name)
    );

    const req = project.requirements || {};

    if (req.buildings) {
        const notBuilt = req.buildings.filter(
            (name) => !builtNames.has(name)
        );

        if (notBuilt.length > 0) {
            missing.push("постройки: " + notBuilt.join(", "));
        }
    }

    /* Требования-параметры - по живым суммам лагеря */
    if (campParamTotals) {
        for (const p of req.params || []) {
            const perBuilding = campParamTotals.get(p.name);
            const current = perBuilding ? paramTotal(perBuilding) : 0;

            if (current < p.min) {
                missing.push("параметр " + p.name + ": " +
                    bonusText(current) + " из " + p.min);
            }
        }
    }

    if (campResources && project.cost) {
        const lackingMaterials =
            (project.cost.materials || 0) - (campResources.materials || 0);
        const lackingGold =
            (project.cost.gold || 0) - (campResources.gold || 0);
        const lackingMerit =
            (project.cost.merit || 0) - (campResources.merit || 0);

        if (lackingMaterials > 0) {
            missing.push("материалов: " + lackingMaterials);
        }
        if (lackingGold > 0) {
            missing.push("золота: " + lackingGold);
        }
        if (lackingMerit > 0) {
            missing.push("заслуг: " + lackingMerit);
        }
    }

    return { ok: missing.length === 0, missing: missing };
}

/* Все проекты поселения: постройки-проекты плюс улучшения-проекты
   у ПОСТРОЕННЫХ зданий. Улучшать непостроенное бессмысленно -
   такие улучшения в обзор не берём */
function collectProjects() {
    const entries = [];

    for (const b of allBuildings) {
        if (b.status === "project") {
            entries.push({ owner: null, project: b });
        } else if (b.status === "built") {
            for (const up of b.upgrades || []) {
                if (up.status === "project") {
                    entries.push({ owner: b.name, project: up });
                }
            }
        }
    }

    return entries;
}

/* Обзор "Что можно построить и улучшить": каждый проект с вердиктом.
   Доступные поднимаются наверх - это и есть ответ "что делать
   дальше". Одна проверка (checkProject) кормит и обзор, и строку
   в досье карточки - вердикты не могут разойтись.

   Сам обзор свёрнут в разворачиваемый список: плитки проектов
   нужны по делу ("что строим дальше?"), а постоянно отталкивать
   карточки построек вниз им незачем. Счётчики вынесены в
   заголовок - даже свёрнутым видно главное: сколько проектов
   и сколько из них доступно прямо сейчас */
function renderProjectsOverview() {
    const slot = document.getElementById("projects-overview");

    if (!slot) {
        return;
    }

    const entries = collectProjects()
        .map((entry) => {
            entry.verdict = checkProject(entry.project);
            return entry;
        })
        .sort((a, b) => Number(b.verdict.ok) - Number(a.verdict.ok));

    if (entries.length === 0) {
        slot.innerHTML =
            '<p class="meta-info">Проектов нет - всё задуманное ' +
            "уже построено.</p>";
        return;
    }

    const rows = entries.map((entry) => {
        const v = entry.verdict;
        const owner = entry.owner
            ? ' <span class="projects-overview__owner">— улучшение постройки «' +
              esc(entry.owner) + "»</span>"
            : "";

        const verdict = v.ok
            ? (campResources
                ? "Доступно: требования выполнены, материалов хватает"
                : "Требования выполнены; запасы неизвестны (data/resources.json не загрузился)")
            : "Не хватает: " + esc(v.missing.join("; "));

        /* Персонал и договоры не проверяются - показываем как есть */
        const req = entry.project.requirements || {};
        const notes = [];

        if (req.staff !== undefined) {
            notes.push("персонал: " + esc(req.staff));
        }
        if (req.contracts) {
            notes.push("договор: " + esc(req.contracts.join(", ")));
        }

        return `
    <li class="projects-overview__row ${v.ok ? "is-ok" : "is-blocked"}">
      <p class="projects-overview__name">${esc(entry.project.name)}${owner}</p>
      <p class="projects-overview__verdict">${verdict}</p>
      ${notes.length > 0 ? '<p class="meta-info">' + notes.join(" · ") + "</p>" : ""}
    </li>`;
    }).join("");

    const ready = entries.filter((entry) => entry.verdict.ok).length;
    const builds = entries.filter((entry) => entry.owner === null).length;
    const upgrades = entries.length - builds;

    slot.innerHTML =
        '<details class="projects-overview__fold">\n' +
        "  <summary>Проектов: " + entries.length +
        " · построить: " + builds +
        " · улучшить: " + upgrades +
        " · доступно сейчас: " + ready + "</summary>\n" +
        '  <div class="projects-overview__body">\n' +
        (ready > 0
            ? '    <p class="projects-overview__ready">Доступно прямо сейчас: ' +
              ready + " из " + entries.length + "</p>\n"
            : "") +
        '    <ul class="projects-overview">' + rows + "\n    </ul>\n" +
        "  </div>\n" +
        "</details>";
}

/* Строка-вердикт в досье проекта (постройки или улучшения): можно
   ли строить прямо сейчас. Та же проверка, что и в обзоре, -
   карточка не может противоречить обзору */
function projectVerdictBlock(project) {
    const v = checkProject(project);

    const text = v.ok
        ? (campResources
            ? "Можно строить: требования выполнены, материалов хватает"
            : "Требования выполнены; запасы материалов не проверялись")
        : "Пока нельзя: " + v.missing.join("; ");

    return '\n        <p class="projects-overview__verdict ' +
        (v.ok ? "is-ok" : "is-blocked") + '">' + esc(text) + "</p>";
}

/* ================================================================
 * ЖУРНАЛЫ (data/logs.json): карта региона и другие записи
 * ================================================================ */

/* Журнал - не постройка: у него нет ни статуса, ни стоимости,
 * зато есть лента записей "дата - кто - что". Карточка журнала
 * собирает из записей два вида:
 *   - сводка "Текущий статус": по каждому региону берётся
 *     ПОСЛЕДНЯЯ запись (свежие добавляются в конец файла, как
 *     сообщения в ветку Discord) и рисуется полоской прогресса;
 *   - "Вся история": все записи, свежие сверху.
 * Запись без региона (просто текст) в сводку не попадает - ей
 * нечего обновлять, - но в истории видна.
 *
 * Как у построек, у журнала может быть баннер (image и imageAlt)
 * - карта региона, обложка исследования. Свёрнутая карточка
 * режет её до 16/10, раскрытая показывает целиком */

function renderLogs() {
    const section = document.getElementById("camp-logs");

    if (!section || !logsList || !campLogs) {
        if (campLogs && Array.isArray(campLogs.logs) &&
            campLogs.logs.length > 0 && !section) {
            console.warn(
                "В " + LOGS_URL + " есть журналы, а на странице нет" +
                " секции с id=\"camp-logs\" (settlement.html) -" +
                " показывать их негде"
            );
        }

        return;
    }

    const logs = Array.isArray(campLogs.logs) ? campLogs.logs : [];

    if (logs.length === 0) {
        return;
    }

    logsList.innerHTML = logs.map(renderLogCard).join("");

    /* Секция спрятана в HTML до тех пор, пока журналов нет */
    section.hidden = false;
}

function renderLogCard(log) {
    const entries = Array.isArray(log.entries) ? log.entries : [];
    const current = logCurrentStatus(entries);
    const slug = log.slug || cardSlug(log.name || "");

    /* Сводка "Текущий статус": одна строка на регион */
    let statusTable = "";

    if (current.length > 0) {
        const head = '<th class="ta-l">Регион</th>' +
            '<th class="ta-c">Прогресс</th>' +
            '<th class="ta-c">Обновлено</th>' +
            '<th class="ta-l">Кто</th>';

        const body = current.map(([region, entry]) =>
            "            <tr>" +
            "<td>" + esc(region) + "</td>" +
            '<td class="ta-c">' + progressCell(entry) + "</td>" +
            '<td class="ta-c">' + esc(formatDate(entry.date)) + "</td>" +
            "<td>" + esc(entry.author || "") + "</td>" +
            "</tr>"
        ).join("\n");

        statusTable = `
        <h4>Текущий статус</h4>
        <div class="table-scroll">
          <table class="bonus-table bonus-table--log">
            <caption class="sr-only">Текущий статус по регионам</caption>
            <thead>
              <tr>${head}</tr>
            </thead>
            <tbody>
${body}
            </tbody>
          </table>
        </div>`;
    }

    /* История: свежие записи сверху */
    const history = entries.slice().reverse().map((entry) =>
        '<li><b class="log-card__date">' + esc(formatDate(entry.date)) + "</b>" +
        (entry.author
            ? ' <span class="log-card__author">· ' + esc(entry.author) + "</span>"
            : "") +
        " — " + logEntryLine(entry) + "</li>"
    ).join("\n            ");

    return `
<details class="card log-card" id="${LOG_ID_PREFIX}${esc(slug)}">
  <summary class="card__header${log.image ? "" : " card__header--no-banner"}">
    ${log.image ? '<img class="card__banner" src="' + esc(log.image) + '" alt="' + esc(log.imageAlt || "") + '" />' : ""}
    <h3 class="card__name">${esc(log.name || "Журнал")}</h3>
    <span class="card__tags">
      <span class="card__status card__status--log">журнал</span>
      <span class="card__tag">${entries.length} ${entriesWord(entries.length)}</span>
    </span>
  </summary>
  <div class="card__reveal">
    <div class="card__body">
      <div class="card__dossier">
        ${log.intro ? "<p>" + esc(log.intro) + "</p>" : ""}
        ${statusTable}
        <details class="log-card__history">
          <summary>Вся история (${entries.length})</summary>
          <ul class="log-card__entries">
            ${history}
          </ul>
        </details>
      </div>
    </div>
  </div>
</details>`;
}

/* Последняя запись по каждому региону, регионы со свежими
 * обновлениями - выше. "Последняя" - последняя в файле: журнал
 * заполняется как ветка в Discord, новые сообщения приходят
 * в конец. Сортировка - по дате этой записи (запись в формате
 * ГГГГ-ММ-ДД сравнивается как строка, и это работает) */
function logCurrentStatus(entries) {
    const latest = new Map();

    for (const entry of entries) {
        if (entry.region) {
            latest.set(entry.region, entry); // перезаписали - стала текущей
        }
    }

    return Array.from(latest.entries()).sort((a, b) =>
        String(b[1].date || "").localeCompare(String(a[1].date || ""))
    );
}

/* Прогресс записи: "5/15" или "100%". Если узнаваемо - считаем
 * проценты для полоски, иначе полоски не будет - останется текст.
 * Возвращает число 0-100 или null */
function parseProgress(value) {
    if (typeof value !== "string") {
        return null;
    }

    let match = value.match(/^(\d+)\s*\/\s*(\d+)$/);

    if (match) {
        const done = Number(match[1]);
        const total = Number(match[2]);

        return total > 0
            ? Math.min(100, Math.max(0, Math.round(done / total * 100)))
            : null;
    }

    match = value.match(/^(\d+(?:[.,]\d+)?)\s*%/);

    if (match) {
        return Math.min(100, Math.max(0, Number(match[1].replace(",", "."))));
    }

    return null;
}

/* Ячейка прогресса в сводке: полоска + число как в журнале */
function progressCell(entry) {
    if (entry.progress === undefined) {
        return "—";
    }

    const percent = parseProgress(entry.progress);
    const bar = percent === null
        ? ""
        : '<span class="progress-bar"><span class="progress-bar__fill" style="width:' +
          percent + '%"></span></span> ';

    return bar + "<b>" + esc(entry.progress) + "</b>";
}

/* "2026-07-27" -> "27.07.2026". Дата не в ISO - печатаем как
 * есть: лучше кривая дата, чем пропавшая */
function formatDate(date) {
    const match = String(date || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);

    return match
        ? match[3] + "." + match[2] + "." + match[1]
        : String(date || "");
}

/* Строка записи в истории: регион - прогресс - свободный текст,
 * что-нибудь из этого может отсутствовать */
function logEntryLine(entry) {
    const bits = [];

    if (entry.region) {
        bits.push(esc(entry.region));
    }
    if (entry.progress !== undefined) {
        bits.push("<b>" + esc(entry.progress) + "</b>");
    }
    if (entry.text) {
        bits.push(esc(entry.text));
    }

    return bits.join(" — ") || "(пустая запись)";
}

/* Проверка data/logs.json - та же философия, что и у построек: ГМ
   правит файл руками, опечатки должны находиться сами. Проблемы
   едут в общий список с постройками (плашка и консоль одни) */
function validateLogs(data) {
    if (!Array.isArray(data.logs)) {
        return [LOGS_URL + ": нет массива logs - журналы не собрать." +
            " Проверь структуру: { \"logs\": [ ... ] }"];
    }

    const problems = [];
    const bySlug = new Map();

    for (const log of data.logs) {
        if (!log.name) {
            problems.push("Журнал без имени (name) в " + LOGS_URL +
                " - карточку не открыть и не сослать");
            continue;
        }

        if (log.image !== undefined && typeof log.image !== "string") {
            problems.push("Журнал \"" + log.name + "\": image - " +
                JSON.stringify(log.image) +
                " не строка (жду путь к картинке)");
        }

        const slug = log.slug || cardSlug(log.name);

        if (slug === "") {
            problems.push(log.name + ": из имени журнала не выходит" +
                " адрес карточки - в нём нет ни букв, ни цифр");
        } else if (bySlug.has(slug)) {
            problems.push("Журналы \"" + bySlug.get(slug) + "\" и \"" +
                log.name + "\": адрес #" + LOG_ID_PREFIX + slug +
                " один - ссылка откроет только первую карточку");
        } else {
            bySlug.set(slug, log.name);
        }

        const entries = log.entries;

        if (!Array.isArray(entries) || entries.length === 0) {
            problems.push("Журнал \"" + log.name + "\": нет записей" +
                " (entries) - карточке нечего показать");
            continue;
        }

        entries.forEach((entry, i) => {
            const where = "Журнал \"" + log.name + "\", запись " + (i + 1);

            if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.date || "")) {
                problems.push(where + ": дата " + JSON.stringify(entry.date) +
                    " не в формате ГГГГ-ММ-ДД (например, 2026-07-27)");
            }

            if (!entry.author) {
                problems.push(where + ": нет автора (author)");
            }

            if (!entry.region && !entry.text) {
                problems.push(where + ": нет ни региона (region), ни" +
                    " текста (text) - запись не видна в истории");
            }

            if (entry.progress !== undefined &&
                parseProgress(entry.progress) === null) {
                problems.push(where + ": прогресс " +
                    JSON.stringify(entry.progress) +
                    " не похож на \"5/15\" или \"100%\" - полоска не нарисуется");
            }
        });
    }

    return problems;
}

/* ================================================================
 * ФИЛЬТРЫ КАРТОЧЕК
 * ================================================================ */

/* Кнопки "Все / Построено / Проекты" над сеткой. Карточки не
   удаляются, а прячутся атрибутом hidden - фильтр обратим, и
   открытая карточка не закрывается при переключении.
   Активная кнопка подсвечивается классом is-active */
function initBuildingsFilter() {
    const bar = document.querySelector(".buildings-filter");

    if (!bar) {
        return;
    }

    bar.addEventListener("click", (event) => {
        const btn = event.target.closest(".buildings-filter__btn");

        if (!btn) {
            return;
        }

        for (const other of bar.querySelectorAll(".buildings-filter__btn")) {
            const active = other === btn;

            other.classList.toggle("is-active", active);
            other.setAttribute("aria-pressed", active ? "true" : "false");
        }

        applyBuildingsFilter(btn.dataset.filter);
    });
}

/* Скрытие задаём атрибутом hidden, а не классом: для <details> это
   штатный способ. Важно: у ОТКРЫТОЙ карточки в CSS стоит display:
   grid, который перебивает браузерное скрытие [hidden] - поэтому
   в styles.css есть правило details.card.building-card[hidden] */
function applyBuildingsFilter(filter) {
    for (const card of grid.querySelectorAll("details.card.building-card")) {
        card.hidden = filter !== "all" && card.dataset.status !== filter;
    }
}

/* ================================================================
 * ССЫЛКИ НА ПОСТРОЙКИ (досье по ссылке из чата)
 * ================================================================ */

/* Префикс id карточки в разметке. Сам адрес - без префикса:
   "#падший-дракон", а id элемента - "building-падший-дракон".
   Префикс страхует от совпадения с id других блоков страницы */
const CARD_ID_PREFIX = "building-";

/* Какая открытая карточка сейчас названа в адресе страницы.
   null - адрес про постройки ничего не говорит */
let hashCard = null;

/* Слаг имени: "Падший дракон" -> "падший-дракон". Всё, кроме букв
   (латиница и кириллица) и цифр, превращается в дефисы, дефисы по
   краям срезаются. Одно правило кормит и id карточки, и адрес, и
   валидатор - они не могут разойтись */
function cardSlug(name) {
    return String(name)
        .toLowerCase()
        .replace(/[^a-zа-яё0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
}

/* Адрес-хэш карточки: у постройки - id без префикса "building-",
 * у журнала - без префикса "log-". Префиксы живут только в id
 * на странице, в адресе их нет: ссылки у построек и журналов
 * одинакового вида - "#имя", старые ссылки не ломаются */
function cardHash(card) {
    if (card.id.startsWith(CARD_ID_PREFIX)) {
        return card.id.slice(CARD_ID_PREFIX.length);
    }

    if (card.id.startsWith(LOG_ID_PREFIX)) {
        return card.id.slice(LOG_ID_PREFIX.length);
    }

    return card.id;
}

/* Открытие досье по ссылке: settlement.html#падший-дракон
   показывает страницу сразу с раскрытой карточкой.

   Открытие идёт БЕЗ анимации: open и is-open ставятся в одном
   синхронном куске кода до первой отрисовки - браузер не успевает
   нарисовать свёрнутое состояние, и переход 0fr -> 1fr просто не
   запускается. Карточка появляется уже раскрытой; лететь ей на
   пустой странице не к чему.

   Кириллицу браузер держит в адресе в перекодированном виде
   (%D0%BF...), поэтому decodeURIComponent. Битая последователь-
   ность процентов кидает ошибку - ловим: адрес не обязан быть
   корректным, страница должна просто открыться */
function openCardFromLocation() {
    let slug = "";

    try {
        slug = decodeURIComponent(location.hash.slice(1));
    } catch (error) {
        return;
    }

    /* Адрес одинакового вида у обоих видов карточек ("#имя"),
       поэтому пробуем оба префикса id: сначала постройку
       ("building-..."), потом журнал ("log-..."). Последняя
       попытка - точный id - ловит ссылки, в которых префикс
       вписали руками */
    const card = document.getElementById(CARD_ID_PREFIX + slug) ||
        document.getElementById(LOG_ID_PREFIX + slug) ||
        document.getElementById(slug);

    if (!card) {
        return; // адрес не про карточку (или опечатка) - просто страница
    }

    card.open = true;
    card.querySelector(".card__reveal").classList.add("is-open");

    /* Адрес уже называет эту карточку - дальнейшие клики должны
       продолжать историю адреса с неё */
    hashCard = card;

    card.querySelector(".card__header").scrollIntoView({
        behavior: "auto",
        block: "start",
    });
}

/* Обновление адреса после открытия/закрытия. Правило одно:
 * адрес называет ровно одну открытую карточку - последнюю, что
 * открыли, - либо пуст, если открытых не осталось.
 *   - открыли карточку - она становится карточкой адреса;
 *   - закрыли НЕ её - адрес не трогаем (названная всё ещё открыта);
 *   - закрыли её - адрес переходит к последней оставшейся открытой
 *     карточке или чистится.
 *
 * history.replaceState меняет адрес БЕЗ записи в историю (пишет как раз pushState). 
 * Открытия не должны засорять кнопку "назад": она обязана листать страницы сайта, а не карточки.
 *
 * Вызывается из runFlip - через него проходят клики, Esc и
 * Shift+Esc, то есть все способы открыть и закрыть карточку */
function syncLocationHash(opening, closing) {
    if (opening.length > 0) {
        hashCard = opening[0];
    } else if (closing.includes(hashCard)) {
        hashCard = lastOpenedCard(closing);
    } else {
        return;
    }

    if (hashCard !== null) {
        history.replaceState(null, "", "#" + cardHash(hashCard));
    } else {
        history.replaceState(
            null, "", location.pathname + location.search
        );
    }
}

/* Все карточки обеих секций - построек и журналов. FLIP, Esc и
   адрес страницы обращаются с ними одинаково */
function allCards() {
    const cards = Array.from(
        grid.querySelectorAll("details.card.building-card")
    );

    if (logsList) {
        cards.push(...logsList.querySelectorAll("details.card.log-card"));
    }

    return cards;
}

/* Последняя открытая карточка страницы в порядке DOM (порядок DOM -
   это порядок в data/buildings.json и data/logs.json), не считая перечис-
   ленных в exclude. null - открытых не осталось */
function lastOpenedCard(exclude) {
    let last = null;

    for (const card of allCards()) {
        if (card.open && !exclude.includes(card)) {
            last = card;
        }
    }

    return last;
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

/* Поле-список, которое удобно писать и строкой, и массивом:
   "extra": "текст" и "extra": ["текст", "текст"] работают
   одинаково */
function asList(value) {
    if (value === undefined || value === null) {
        return [];
    }

    return Array.isArray(value) ? value : [value];
}

/* Русские окончания для счётчиков: 1 запись, 2 записи, 5 записей
   и 11-14 исключений - та же арифметика, что у problemsWord */
function pluralWord(count, one, few, many) {
    const ones = count % 10;
    const hundreds = count % 100;

    if (ones === 1 && hundreds !== 11) {
        return one;
    }

    if (ones >= 2 && ones <= 4 &&
        hundreds !== 12 && hundreds !== 13 && hundreds !== 14) {
        return few;
    }

    return many;
}

function entriesWord(count) {
    return pluralWord(count, "запись", "записи", "записей");
}

function imagesWord(count) {
    return pluralWord(count, "изображение", "изображения", "изображений");
}

/* Свободный текст заметок: числа со знаком подсвечиваем золотым,
   как это было в рукописном досье ("...предоставляют +2 временных
   ПЗ"). Сначала экранируем, потом заворачиваем в <b> */
function boldSigned(text) {
    return esc(text).replace(/([+-]\d+)/g, "<b>$1</b>");
}

/* ---------- Подстраховка для картинок ---------- */

/* Заглушка для картинки, файл которой не загрузился. Путь в JSON
 * опечатать легко, а молча пропавшая картинка - самый коварный
 * вид ошибки: ГМ смотрит на страницу и не понимает, чего не
 * хватает. Заглушка честно говорит "файла нет", подсказка при
 * наведении и консоль называют путь.
 *
 * Событие error не всплывает, поэтому слушаем его на фазе
 * ЗАХВАТА на document: так ловятся и картинки, которые ещё
 * только появятся на странице (их рисует скрипт из JSON) */
const MISSING_IMAGE_SRC = "data:image/svg+xml," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="270">' +
    '<rect width="480" height="270" fill="rgb(46, 34, 73)"/>' +
    '<rect x="1" y="1" width="478" height="268" fill="none" stroke="rgb(58, 43, 94)" stroke-width="2"/>' +
    '<text x="240" y="130" text-anchor="middle" fill="rgb(156, 143, 196)" font-family="sans-serif" font-size="20">Картинка не загрузилась</text>' +
    '<text x="240" y="158" text-anchor="middle" fill="rgb(156, 143, 196)" font-family="sans-serif" font-size="14">путь - в подсказке и в консоли (F12)</text>' +
    '</svg>'
);

document.addEventListener("error", function (event) {
    const img = event.target;

    if (!(img instanceof HTMLImageElement) || img.dataset.loadFailed) {
        return;
    }

    /* Путь читаем ДО подмены: после неё src - уже наша заглушка */
    const path = img.getAttribute("src") || "";

    img.dataset.loadFailed = "1"; // защита от повторных ошибок
    img.title = "Файл не найден: " + path;
    img.src = MISSING_IMAGE_SRC;

    console.warn(
        "Картинка не загрузилась: " + (path || "(без src)") +
        " - проверь, что файл загружен в репозиторий и путь в JSON совпадает"
    );
}, true);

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

    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
        return;
    }

    /* Сетка построек и список журналов - одна воронка: клики, Esc
       и FLIP работают с карточками обоих видов одинаково */
    for (const container of [grid, logsList]) {
        if (!container) {
            continue;
        }

        container.classList.add("anim");
        container.addEventListener("click", onCardClick);
    }
}

function onCardClick(event) {
    const summary = event.target.closest(".card__header");

    /* Клик мимо шапки карточки (по улучшению, галерее, истории
       журнала) не трогаем: вложенные details сами умеют
       сворачиваться */
    if (!summary) {
        return;
    }

    /* Отменяем мгновенное нативное переключение - управляем сами */
    event.preventDefault();

    const card = summary.closest("details.card");
    const reveal = card.querySelector(".card__reveal");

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
    const cards = allCards();

    /* Подчищаем "застрявшую" карточку, если она есть: прошлую серию
       прервали до старта перехода высоты ([open] уже стоит, is-open
       добавить не успели) - такая карточка открыта с пустым досье.
       Возвращаем её в закрытое состояние ещё до замеров */
    for (const card of cards) {
        const reveal = card.querySelector(".card__reveal");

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

    /* Адрес страницы вслед за карточками: открытие и закрытие
       меняет ссылку - см. раздел "ССЫЛКИ НА ПОСТРОЙКИ" */
    syncLocationHash(opening, closing);

    /* ---------- FIRST: видимые прямоугольники "до" ---------- */
    const before = new Map(
        cards.map((card) => [card, card.getBoundingClientRect()])
    );

    /* Баннеры меряем отдельно - у них своя пара "заморозка -> цель":
       ширина едет треками колонок, высота - собственным мостиком */
    const beforeBanners = new Map();

    for (const card of cards) {
        const banner = card.querySelector(".card__banner");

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

    /* Финальные высоты соседей. Пока идёт полёт, карточки не тянутся
       на высоту ряда (align-self: start в правиле is-flipping) - иначе
       они дёргались бы в самый разгар анимации. Но без мостика они
       прыгали и в конце: класс снимался, и соседи разом вытягивались
       на высоту ряда. Поэтому меряем раскладку, которая получится в
       конце, и до неё высоту соседей ведём мостиком height - тем же
       темпом, что и полёт.

       Замер - на один JS-такт, промежуточный кадр не рисуется: на
       время снимаем is-flipping (чтобы действовало растягивание),
       закрываем закрывающиеся, раскрываемому ставим развернутое досье,
       ширины отпускаем в естественные.

       Летящие с прошлой серии карточки замеру мешают: до их inline-целей
       переходы ещё едут, и замер ловил бы середину полёта вместо
       финала. Поэтому на время замера снимаем с карточек всё "полётное"
       (переходы, мостик высоты, ширины, треки, высоту баннера, едущее
       досье). Видимые значения после замера не теряются: коробку и
       баннер инверсия ниже замораживает по прямоугольникам FIRST,
       видимые треки и прерванное досье возвращаем здесь же */
    const finalHeights = new Map();
    (function () {
        const saved = cards.map((card) => {
            const banner = card.querySelector(".card__banner");
            const reveal = card.querySelector(".card__reveal");
            const flight = {
                open: card.open,
                width: card.style.width,
                height: card.style.height,
                /* Треки вернём не целью прошлой серии, а видимыми: с них
                   инверсия стартует новый полёт */
                tracks: card.style.gridTemplateColumns,
                bannerHeight: banner !== null ? banner.style.height : "",
                dossier: null // видимая развернутость досье, доля 0..1
            };

            if (flight.tracks !== "") {
                flight.tracks = getComputedStyle(card).gridTemplateColumns;
            }

            const flying = reveal.getAnimations().find(
                (animation) => animation.transitionProperty === "grid-template-rows"
            );

            if (flying !== undefined) {
                /* Ход перехода уже с учётом его кривой. Конец перехода -
                   1fr, пока is-open стоит, и 0fr после его снятия */
                const progress = flying.effect.getComputedTiming().progress;

                if (typeof progress === "number") {
                    const target = reveal.classList.contains("is-open") ? 1 : 0;

                    flight.dossier = (1 - target) * (1 - progress) + target * progress;
                }
            }

            return flight;
        });

        grid.classList.remove("is-flipping");
        for (const [index, card] of cards.entries()) {
            const banner = card.querySelector(".card__banner");
            const reveal = card.querySelector(".card__reveal");

            card.style.transition = "none";
            card.style.height = "";
            card.style.width = "";
            card.style.gridTemplateColumns = "";

            if (banner !== null) {
                banner.style.transition = "none";
                banner.style.height = "";
            }

            /* Закрытыми в итоге стоят закрываемые и "осиротевшие" (их
               закрытие прервала эта серия). У раскрываемых [open] уже
               стоит, но is-open им дают только в PLAY - развернутым
               досье здесь стоит лишь на время замера */
            const willClose = closing.includes(card) ||
                (!opening.includes(card) && card.open &&
                    !reveal.classList.contains("is-open"));

            if (willClose) {
                card.open = false;
                continue;
            }

            /* Едущее досье замирает на цели своего перехода */
            if (opening.includes(card) || saved[index].dossier !== null) {
                reveal.style.transition = "none";
            }

            if (opening.includes(card)) {
                reveal.classList.add("is-open");
            }
        }
        for (const card of cards) {
            finalHeights.set(card, card.getBoundingClientRect().height);
        }
        for (const [index, card] of cards.entries()) {
            const flight = saved[index];
            const reveal = card.querySelector(".card__reveal");

            card.open = flight.open;
            card.style.height = flight.height;
            card.style.width = flight.width;
            card.style.gridTemplateColumns = flight.tracks;

            const banner = card.querySelector(".card__banner");

            if (banner !== null) {
                banner.style.height = flight.bannerHeight;
            }

            if (opening.includes(card)) {
                reveal.classList.remove("is-open");
            }

            /* Досье возвращаем к жизни от ВИДИМОЙ развернутости: у
               раскрываемой она нулевая (is-open снимаем здесь), у
               прерванной - середина её перехода. Сначала фиксируем её
               в fr, даём браузеру пересчитать стили и отпускаем.
               Без пересчёта браузер увидел бы смену трека уже с
               включённым переходом и стартовал бы не от того значения:
               досье раскрывалось бы скачком */
            const fraction = flight.dossier !== null ? flight.dossier
                : (opening.includes(card) ? 0 : null);

            if (fraction !== null) {
                reveal.style.transition = "none";
                reveal.style.gridTemplateRows = fraction + "fr";
                void reveal.offsetHeight;
                reveal.style.gridTemplateRows = "";
                reveal.style.transition = "";
            }
        }
        grid.classList.add("is-flipping");
    })();

    /* ---------- INVERT ---------- */
    const widthTargets = new Map();  // карточка -> ширина в конце (px)
    const trackTargets = new Map();  // карточка -> grid-template-columns
    const bannerTargets = new Map(); // карточка -> { banner, height }
    const heightTargets = new Map(); // сосед -> финальная высота (px)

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

        /* Сосед (не участник серии): видимой высотой управляет мостик
           height. Без него карточка в полёте стоит на естественной
           высоте (правило is-flipping отменяет растягивание) и прыгает
           дважды: в начале - с высоты ряда на свою, в конце - обратно.
           Мостик держит видимую высоту "до" и ведёт её к финальной.

           Участники серии - тем же мостиком, только всегда: их ряд
           может быть выше их собственной высоты. Сворачиваемая кончает
           полёт не на своей высоте, а сразу на высоте ряда; раскрываемая
           не проваливается в момент клика. Досье при этом меняется
           внутри коробки, и места всегда хватает.

           Журналы (они не в сетке построек) мостиком не трогаем: их
           коробка одна в своем ряду и никуда не растягивается, а полёт
           вёлся бы с обрезкой досье */
        const finalHeight = finalHeights.get(card);
        const wasStretched = Math.abs(now.height - was.height) > 1;
        const willChange = Math.abs(finalHeight - was.height) > 1;
        const isBuilding = inRun && grid.contains(card);

        if (isBuilding || (!inRun && (wasStretched || willChange))) {
            card.style.height = was.height + "px";
            heightTargets.set(card, finalHeight);
        }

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
        const banner = card.querySelector(".card__banner");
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
           JS-такт.

           Полётные треки на это время снимаем: у летящей с прошлой
           серии карточки они ещё в пути, и цель, измеренная поверх
           них, была бы не конечной, а случайной */
        const savedWidth = card.style.width;
        const savedOpen = card.open;
        const savedTracks = card.style.gridTemplateColumns;

        card.style.width = widthTargets.get(card) + "px";
        card.style.gridTemplateColumns = "";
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
        card.style.gridTemplateColumns = savedTracks;
        /* Возвращаем заморозку высоты: transition не умеет ехать из
           auto, оба конца мостика обязаны быть в пикселях */
        banner.style.height = beforeBanners.get(card).height + "px";

        const currentTracks = getComputedStyle(card).gridTemplateColumns;

        /* Две колонки у открытой карточки только на широких экранах.
           На узком (media <= 720px) баннер ширину не меняет - там
           достаточно мостика высоты */
        if (currentTracks.split(" ").length === 2) {
            if (openingDir) {
                /* Старт у летящей с прошлой серии - её видимые треки
                   (их вернул замер финальных высот): иначе досье-
                   колонка схлопнулась бы в ноль скачком. У свежей
                   раскрываемой строим сами: первая колонка во всю
                   ТЕКУЩУЮ ширину - баннер начинает ровно со своего
                   закрытого размера, вторая (досье) схлопнута в ноль */
                card.style.gridTemplateColumns = savedTracks !== ""
                    ? currentTracks
                    : before.get(card).width + "px 0px";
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

    /* Соседи доехали до финальной высоты: снимаем мостик и тем же
       тактом возвращаем растягивание (снимая is-flipping) - ряд сейчас
       ровно той высоты, до которой они доехали, скачка нет */
    function releaseHeights() {
        for (const card of heightTargets.keys()) {
            card.style.height = "";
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
            const reveal = card.querySelector(".card__reveal");

            if (!card.open || reveal.classList.contains("is-open")) {
                continue;
            }

            /* На мостике height коробка уже доехала до финальной высоты
               и держит её до снятия is-flipping: закрыть - и достаточно,
               перезамер и второй мостик не нужны */
            if (heightTargets.has(card)) {
                card.open = false;
                continue;
            }

            const was = card.getBoundingClientRect().height;
            card.open = false;
            const now = card.getBoundingClientRect().height;

            if (Math.abs(was - now) > 1) {
                bridged.push({ card: card, from: was, to: now });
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

            const banner = card.querySelector(".card__banner");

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
            releaseHeights();
            grid.classList.remove("is-flipping");
            return;
        }

        /* Мостик: сначала коробка стоит на старой высоте (в том же
           кадре, что и open = false - промежуточную высоту никто
           не видит), затем доводим её transition'ом */
        for (const item of bridged) {
            item.card.style.height = item.from + "px";
        }

        /* В фоновой вкладке кадры запаздывают: таймер ниже может
           снять мостик раньше, чем выполнится старт transition'а.
           Поздний старт тогда вернул бы коробке снятую высоту */
        let bridgeReleased = false;

        requestAnimationFrame(function () {
            requestAnimationFrame(function () {
                if (bridgeReleased) {
                    return;
                }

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

            bridgeReleased = true;
            for (const item of bridged) {
                item.card.style.height = "";
                item.card.style.transition = "";
            }

            releaseHeights();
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
                card.querySelector(".card__reveal").classList.add("is-open");
            }
            for (const card of closing) {
                card.querySelector(".card__reveal").classList.remove("is-open");
            }

            /* Темп читаем из CSS уже после переключения is-open:
               у раскрытия и сворачивания длительности разные */
            const sample = (opening[0] || closing[0]).querySelector(
                ".card__reveal"
            );
            const sampleStyle = getComputedStyle(sample);
            duration = sampleStyle.transitionDuration; // "0.45s" / "0.3s"
            easing = sampleStyle.transitionTimingFunction;

            /* Ширина, позиция и треки колонок - тем же темпом, что и
               высота. Треки интерполируются попарно (px с px), так что
               первая колонка и баннер в ней едут плавно. Соседям тем же
               переходом едет и высота (мостик к высоте ряда) */
            const transition =
                "width " + duration + " " + easing + ", " +
                "transform " + duration + " " + easing + ", " +
                "grid-template-columns " + duration + " " + easing;
            const heightTransition = ", height " + duration + " " + easing;

            for (const card of cards) {
                card.style.transition = transition +
                    (heightTargets.has(card) ? heightTransition : "");
                card.style.transform = "";

                if (widthTargets.has(card)) {
                    card.style.width = widthTargets.get(card) + "px";
                }

                if (trackTargets.has(card)) {
                    card.style.gridTemplateColumns = trackTargets.get(card);
                }

                if (heightTargets.has(card)) {
                    card.style.height = heightTargets.get(card) + "px";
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
                card.querySelector(".card__reveal").addEventListener(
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
    card.querySelector(".card__header").scrollIntoView({
        behavior: smooth ? "smooth" : "auto",
        block: "nearest",
    });
}

/* Закрытие по клавише Escape.
 * Esc       - закрывает верхнюю открытую карточку;
 * Shift+Esc - закрывает сразу все открытые.
 */
function onDocumentKeydown(event) {
    if (event.key !== "Escape") {
        return;
    }

    const openCards = allCards().filter((card) => card.open);

    if (openCards.length === 0) {
        releaseFocus();
        return;
    }

    event.preventDefault();

    if (!grid.classList.contains("anim")) {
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

/* Снимаем фокус, если он внутри сетки карточек */
function releaseFocus() {
    const focused = document.activeElement;

    if (focused && focused !== document.body &&
        (grid.contains(focused) ||
            (logsList && logsList.contains(focused)))) {
        focused.blur();
    }
}

function updateBuildingsCounter() {
    const counter = document.getElementById("buildings-counter");

    if (!counter) {
        return;
    }

    const built = allBuildings.filter(b => b.status === "built").length;
    const projects = allBuildings.filter(b => b.status === "project").length;

    counter.textContent = "Построено: " + built + " · Проекты: " + projects;
}

/* Поехали: скрипт подключён с defer, DOM уже построен */
loadCampData();
