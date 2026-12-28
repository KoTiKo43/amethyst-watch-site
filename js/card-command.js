"use strict";

/* Карточка постройки - два текста из одной формы.
 *
 * 1. Сообщение для бота Discord. Формат тот же, что печатает сам бот
 *    (!карточка Название), поэтому готовый текст можно править руками
 *    и отправлять обратно.
 * 2. Пост на форум по стандартной форме (название, стоимость,
 *    требования к эксплуатации, пассивный и активный эффект) и
 *    сообщения для ветки комментариев к нему - подробности "Открывает",
 *    улучшения, заметки, каждое уходит в ветку отдельно.
 *
 * Здесь только чистые функции без DOM: страница "Мастерская"
 * (js/workshop.js) собирает из формы модель и отдаёт сюда, а владелец
 * сайта может подключить этот файл в Node и сверить формат с ботом.
 *
 * Подключается обычным script: в браузере кладёт функции в
 * window.CardCommand, при require в Node - в module.exports.
 *
 * Модель (обязательных полей нет, пустое - "не отправлять"):
 *   {
 *     name, status, description,
 *     cost: { materials, gold, merit }, staff,
 *     requires: { buildings, contracts, params: [{ name, min }] },
 *     other, notes,                // по одной строке на элемент
 *     params: [{ name, bonus }],
 *     pictures: { banner, bannerOff, reference, referenceOff,
 *                 referenceCaption, gallery, galleryTitle },
 *     effects: [{ caption, columns, rows, remove }],
 *     unlocks: [{ label, name, cost, notes, remove }],
 *     upgrades: [{ name, status, description, cost, staff, other,
 *                  requires: { buildings, contracts, params },
 *                  params, notes, replace, effects, remove }],
 *   }
 * В effects и unlocks колонки, строки и заметки - текст: ячейки через
 * "|", по одной строке таблицы или заметке на строку. effects улучшения -
 * те же таблицы, но принадлежат уровню: в команде они идут внутри блока
 * "улучшение: Название", в посте - в сообщении для ветки. */

(function (root) {
    /* Слова-подкоманды старых команд бота. Название, которое начинается
     * с такого слова ("Новая застава"), пишем отдельной строкой
     * "название: ...", иначе бот поймёт его как команду "новая" */
    const SUBCOMMAND_WORDS = [
        "новая", "новую", "новый", "добавить", "добавь",
        "изменить", "поменять", "обновить", "обнови", "поправить",
        "удалить", "снести", "убрать", "убери",
    ];

    const STATUS_LABELS = { project: "Проект", built: "Построено", draft: "Черновик" };

    /* Столько картинок бот берёт в галерею за одно сообщение */
    const MAX_GALLERY_IMAGES = 10;

    /* Заголовки таблиц: короткие слова бот разворачивает в полные
     * подписи, как на странице поселения */
    const CAPTION_ALIAS = {
        "активные": "Активные эффекты",
        "активный": "Активные эффекты",
        "активные эффекты": "Активные эффекты",
        "активный эффект": "Активные эффекты",
        "active": "Активные эффекты",
        "пассивные": "Пассивные эффекты",
        "пассивный": "Пассивные эффекты",
        "пассивные эффекты": "Пассивные эффекты",
        "пассивный эффект": "Пассивные эффекты",
        "passive": "Пассивные эффекты",
    };

    const COST_FIELDS = [["материалы", "materials"], ["золото", "gold"], ["заслуги", "merit"]];

    function normRu(text) {
        return String(text || "").toLowerCase().replace(/ё/g, "е").replace(/\s+/g, " ").trim();
    }

    function isBlank(value) {
        return String(value === undefined || value === null ? "" : value).trim() === "";
    }

    const oneLine = (value) => String(value || "").replace(/\s*\n\s*/g, " ").trim();

    /* Текстовое поле-список: по одной строке на элемент */
    const listLines = (value) => String(value || "").split("\n")
        .map((line) => line.trim()).filter(Boolean);

    /* Точка с запятой внутри одной заметки экранируется, чтобы бот не
     * разбил заметку на две */
    const escapeSemi = (value) => String(value).replace(/;/g, "\\;");

    const splitCells = (line) => String(line).split("|").map((cell) => cell.trim());

    /* Строки "параметр + число", в которых что-то написано: пустую
     * строку формы (добавили и передумали) в команду не пишем */
    const filledParamRows = (list) => (Array.isArray(list) ? list : [])
        .filter((p) => p && (!isBlank(p.name) || !isBlank(p.bonus) || !isBlank(p.min)));

    const blankCost = (cost) => COST_FIELDS.every(([, key]) => isBlank(cost && cost[key]));

    /* Блок формы, в котором ничего не написано */
    const isBlankUnlock = (u) => isBlank(u.label) && isBlank(u.name) && isBlank(u.notes) && blankCost(u.cost);
    const liveTables = (effects) => (Array.isArray(effects) ? effects : [])
        .filter((table) => table && !isBlankTable(table));
    const isBlankUpgrade = (up) => isBlank(up.name) && isBlank(up.description) && blankCost(up.cost) &&
        isBlank(up.staff) && isBlank(up.other) && filledParamRows(up.params).length === 0 &&
        filledParamRows(up.requires && up.requires.params).length === 0 &&
        isBlank(up.requires && up.requires.buildings) && isBlank(up.requires && up.requires.contracts) &&
        isBlank(up.notes) && liveTables(up.effects).length === 0 && !up.replace;

    /* Таблица формы, в которой ничего не написано */
    const isBlankTable = (table) => !table.remove &&
        isBlank(table.caption) && isBlank(table.columns) && isBlank(table.rows);

    function plural(n, one, few, many) {
        const n10 = n % 10;
        const n100 = n % 100;
        if (n10 === 1 && n100 !== 11) return one;
        if (n10 >= 2 && n10 <= 4 && (n100 < 10 || n100 >= 20)) return few;
        return many;
    }

    /* Разворачивает заголовок таблицы так же, как бот: "активные" и
     * "пассивные" - в полные подписи, кавычки снимает */
    function expandCaption(word) {
        if (CAPTION_ALIAS[normRu(word)]) return CAPTION_ALIAS[normRu(word)];
        const quoted = String(word).trim().match(/^[«"'](.+)[»"']$/);
        return (quoted ? quoted[1] : String(word)).trim();
    }

    /* Заголовок для строки "эффекты: ...": короткое слово, если бот
     * развернёт его в тот же заголовок, иначе заголовок в кавычках
     * (то же правило, что у бота, - иначе "Активный эффект" превратился
     * бы в "Активные эффекты" и завёл вторую таблицу) */
    function captionForCommand(caption) {
        const cap = String(caption || "").trim();
        const w = normRu(cap);
        const short = w === "активные эффекты" ? "активные"
            : w === "пассивные эффекты" ? "пассивные" : cap;
        return normRu(expandCaption(short)) === w ? short : "«" + cap + "»";
    }

    /* "активные", "пассивные" или "свой" - для списка в форме */
    function captionKind(caption) {
        const w = normRu(caption);
        if (w === "активные эффекты") return "active";
        if (w === "пассивные эффекты") return "passive";
        return "custom";
    }

    /* Общие поля постройки или улучшения строками карточки */
    function fieldLines(obj) {
        const lines = [];
        if (obj.status) lines.push("статус: " + STATUS_LABELS[obj.status]);
        if (!isBlank(obj.description)) lines.push("описание: " + oneLine(obj.description));
        for (const [label, key] of COST_FIELDS) {
            if (!isBlank(obj.cost && obj.cost[key])) lines.push(label + ": " + String(obj.cost[key]).trim());
        }
        if (!isBlank(obj.staff)) lines.push("персонал: " + String(obj.staff).trim());
        const reqParams = filledParamRows(obj.requires && obj.requires.params);
        if (reqParams.length) {
            lines.push("требует параметры: " + reqParams
                .map((p) => String(p.name).trim() + " " + String(p.min).trim()).join(", "));
        }
        const requires = oneLine(obj.requires && obj.requires.buildings);
        if (requires) lines.push("требует: " + requires);
        const contracts = oneLine(obj.requires && obj.requires.contracts);
        if (contracts) lines.push("договор: " + contracts);
        const other = listLines(obj.other);
        if (other.length) lines.push("доп. условия: " + other.map(escapeSemi).join("; "));
        const params = filledParamRows(obj.params);
        if (params.length) {
            lines.push("параметры: " + params
                .map((p) => String(p.name).trim() + " " + (Number(p.bonus) >= 0 ? "+" : "") + String(p.bonus).trim())
                .join(", "));
        }
        const notes = listLines(obj.notes);
        if (notes.length) lines.push("заметки: " + notes.map(escapeSemi).join("; "));
        if (obj.replace) lines.push("замещает: да");
        return lines;
    }

    /* Проверка модели: возвращает список замечаний (пустой - всё
     * хорошо). Правила те же, что проверит бот, только раньше - чтобы
     * не ждать ответа четверть часа из-за опечатки */
    function validate(card) {
        const problems = [];
        const add = (text) => problems.push(text);
        const isNumber = (value) => isBlank(value) || /^\d+(\.\d+)?$/.test(String(value).replace(/\s+/g, ""));

        const checkCost = (cost, title) => {
            for (const [label, key] of COST_FIELDS) {
                const value = cost ? cost[key] : "";
                if (!isNumber(value)) add(title + ": «" + String(value).trim() + "» — не число (можно оставить пустым).");
            }
        };
        /* Порог (требования) - число без минуса, бонус (параметры) - с минусом */
        const checkParams = (params, title, what) => {
            (params || []).forEach((p, i) => {
                if (!p || (isBlank(p.name) && isBlank(p.bonus) && isBlank(p.min))) return;
                const line = title + ", " + what + " №" + (i + 1);
                const isBonus = p.bonus !== undefined;
                const numberOk = isBonus
                    ? /^-?\d+$/.test(String(p.bonus).trim())
                    : /^\d+$/.test(String(p.min).trim());
                if (isBlank(p.name) || !numberOk) {
                    add(line + ": выберите параметр и укажите число" + (isBonus ? " (можно с минусом)" : "") + ".");
                } else if (String(p.name).includes(",")) {
                    add(line + ": в названии параметра не должно быть запятой.");
                }
            });
        };

        const name = String(card.name || "").trim();
        if (!name) add("Напишите название постройки.");
        if (/[\r\n]/.test(name)) add("Название должно быть в одну строку.");

        checkCost(card.cost, "Стоимость постройки");
        if (!(isBlank(card.staff) || /^\d+$/.test(String(card.staff).trim()))) {
            add("Персонал: нужно целое число (или пусто).");
        }
        checkParams(card.requires && card.requires.params, "Требования", "порог");

        /* Проверка таблиц эффектов - одна для постройки и для улучшений.
         * Дубль заголовка - ошибка только внутри одного хозяина */
        const validateTables = (effects, titleOf, captions) => {
            (effects || []).forEach((table, i) => {
                const caption = String(table.caption || "").trim();
                const title = titleOf(i) + (caption ? " («" + caption + "»)" : "");
                if (table.remove) return;
                if (!caption && isBlank(table.columns) && isBlank(table.rows)) return;
                if (!caption) {
                    add(title + ": нужен заголовок.");
                    return;
                }
                if (captions.has(normRu(caption))) add("Две таблицы с заголовком «" + caption + "» — оставьте одну.");
                captions.add(normRu(caption));
                const columns = splitCells(table.columns);
                if (columns.join("") === "") {
                    add(title + ": перечислите колонки через |.");
                    return;
                }
                if (columns.some((cell) => cell === "")) add(title + ": среди колонок есть пустая — проверьте |.");
                const rows = listLines(table.rows);
                if (rows.length === 0) add(title + ": нет строк с данными.");
                rows.forEach((row, n) => {
                    const cells = splitCells(row);
                    if (cells.length !== columns.length) {
                        add(title + ": в строке " + (n + 1) + " " + cells.length + " " +
                            plural(cells.length, "ячейка", "ячейки", "ячеек") + " вместо " + columns.length +
                            " — проверьте |.");
                    }
                });
            });
        };

        const builtUpgrades = (card.upgrades || []).filter((up) => !up.remove && up.status === "built");
        if (card.status !== "built" && builtUpgrades.length) {
            add("Улучшение нельзя построить раньше постройки: поставьте постройке статус «Построено» или улучшению «" +
                builtUpgrades[0].name + "» — «Проект».");
        }
        checkParams(card.params, "Параметры", "бонус");

        validateTables(card.effects, (i) => "Таблица эффектов №" + (i + 1), new Set());

        const unlockNames = new Set();
        (card.unlocks || []).forEach((u, i) => {
            const title = "«Открывает» №" + (i + 1) + (u.name && u.name.trim() ? " («" + u.name.trim() + "»)" : "");
            if (!u.remove && isBlankUnlock(u)) return;
            if (isBlank(u.label) || isBlank(u.name)) {
                add(title + (u.remove ? ": для удаления нужны и тип, и название."
                    : ": укажите тип (например, Вариант обучения, Зачарование, Снаряжение) и название."));
                return;
            }
            if (u.remove) return;
            const key = normRu(u.name);
            if (unlockNames.has(key)) add("Два элемента «Открывает» с названием «" + u.name.trim() + "» — оставьте один.");
            unlockNames.add(key);
            checkCost(u.cost, title + ", цена");
        });

        const upgradeNames = new Set();
        (card.upgrades || []).forEach((up, i) => {
            const title = "Улучшение №" + (i + 1) + (up.name && up.name.trim() ? " («" + up.name.trim() + "»)" : "");
            if (!up.remove && isBlankUpgrade(up)) return;
            if (isBlank(up.name)) {
                add(title + ": напишите название улучшения.");
                return;
            }
            if (upgradeNames.has(normRu(up.name))) add("Два улучшения с названием «" + up.name.trim() + "» — оставьте одно.");
            upgradeNames.add(normRu(up.name));
            if (up.remove) return;
            checkCost(up.cost, title + ", стоимость");
            if (!(isBlank(up.staff) || /^\d+$/.test(String(up.staff).trim()))) {
                add(title + ": персонал — целое число (или пусто).");
            }
            checkParams(up.params, title, "параметр");
            validateTables(up.effects, (n) => title + ", таблица эффектов №" + (n + 1), new Set());
        });

        const pic = card.pictures || {};
        if (pic.banner && pic.bannerOff) add("Картинки: баннер нельзя и поставить, и убрать — выберите одно.");
        if (pic.reference && pic.referenceOff) add("Картинки: справочную картинку нельзя и поставить, и убрать — выберите одно.");
        if (pic.referenceOff && !isBlank(pic.referenceCaption)) add("Картинки: подпись справочной картинки заполнена, а галочка не стоит.");
        if (!pic.gallery && !isBlank(pic.galleryTitle)) add("Картинки: написано название галереи, а галочка галереи не стоит.");

        return problems;
    }

    /* Собирает сообщение для бота */
    function build(card) {
        const name = String(card.name || "").trim();
        const lines = [];

        if (SUBCOMMAND_WORDS.includes(normRu(name.split(/\s+/)[0]))) {
            lines.push("!постройка", "название: " + name);
        } else {
            lines.push("!постройка " + name);
        }
        lines.push(...fieldLines(card));

        const pic = card.pictures || {};
        if (pic.banner) lines.push("баннер");
        if (pic.bannerOff) lines.push("баннер: нет");
        if (pic.reference) {
            lines.push(isBlank(pic.referenceCaption) ? "справка" : "справка: " + oneLine(pic.referenceCaption));
        }
        if (pic.referenceOff) lines.push("справка: нет");
        if (pic.gallery) lines.push("галерея: " + (oneLine(pic.galleryTitle) || "Галерея"));

        pushTables(lines, card.effects);

        for (const u of card.unlocks || []) {
            if (!u.remove && isBlankUnlock(u)) continue;
            lines.push("");
            const label = String(u.label || "").trim();
            const name2 = String(u.name || "").trim();
            if (u.remove) {
                lines.push("открывает: " + label + " | " + name2, "удалить");
                continue;
            }
            const cost = [];
            for (const [title, key] of COST_FIELDS) {
                if (!isBlank(u.cost && u.cost[key])) cost.push(title + " " + String(u.cost[key]).trim());
            }
            const notes = listLines(u.notes).map(escapeSemi);
            const cells = [label, name2, cost.join(", "), notes.join("; ")];
            if (!notes.length) cells.pop();
            if (!cost.length && !notes.length) cells.pop();
            /* Клетка цены всегда на месте (пустая, если цены нет):
             * иначе заметка встала бы на место цены */
            if (cells.some((cell) => cell.includes("|"))) {
                /* В клетке есть "|" - строкой не выйдет, пишем полями */
                lines.push("открывает:", "тип: " + label, "название: " + name2);
                for (const [title, key] of COST_FIELDS) {
                    if (!isBlank(u.cost && u.cost[key])) lines.push(title + ": " + String(u.cost[key]).trim());
                }
                if (notes.length) lines.push("заметки: " + notes.join("; "));
            } else {
                lines.push("открывает: " + cells.join(" | "));
            }
        }

        for (const up of card.upgrades || []) {
            if (!up.remove && isBlankUpgrade(up)) continue;
            lines.push("", "улучшение: " + String(up.name || "").trim());
            if (up.remove) {
                lines.push("удалить");
                continue;
            }
            lines.push(...fieldLines(up));
            /* Таблицы эффектов уровня - внутри блока улучшения: бот
             * относит "эффекты:" после строки "улучшение:" к нему */
            pushTables(lines, up.effects);
        }

        return lines.join("\n");
    }

    /* Таблицы эффектов разделами "эффекты: заголовок" - для постройки
     * и для улучшения одинаково. Пустую таблицу формы пропускаем,
     * помеченную на удаление - пишем строкой "удалить" */
    function pushTables(lines, tables) {
        for (const table of tables || []) {
            if (isBlankTable(table)) continue;
            lines.push("", "эффекты: " + captionForCommand(table.caption));
            if (table.remove) {
                lines.push("удалить");
                continue;
            }
            lines.push(splitCells(table.columns).join(" | "));
            for (const row of listLines(table.rows)) lines.push(splitCells(row).join(" | "));
        }
    }

    /* ================================================================
       Текст поста на форум
       ================================================================ */
    /* Пост собирается по стандартной форме: название, стоимость
       строительства, требования к эксплуатации, пассивный и активный
       эффект. То, что в настоящих постах идёт ниже текста - подробности
       "Открывает", улучшения, заметки - собирается вторым текстом, для
       ветки комментариев */

    const ACTIVE_CAPTIONS = ["активный эффект", "активные эффекты", "активный", "активные"];
    const PASSIVE_CAPTIONS = ["пассивный эффект", "пассивные эффекты", "пассивный", "пассивные"];

    const isCaption = (caption, words) => words.includes(normRu(caption));
    const num = (value) => (isBlank(value) ? "-" : String(value).trim());
    const signed = (value) => (Number(String(value).trim()) >= 0 ? "+" : "") + String(value).trim();
    const liveUnlocks = (card) => (card.unlocks || []).filter((u) => !u.remove && !isBlankUnlock(u));
    const liveUpgrades = (card) => (card.upgrades || []).filter((up) => !up.remove && !isBlankUpgrade(up));

    /* Цена одной строкой: "материалы 100, заслуги 5000" */
    const costLine = (cost) => COST_FIELDS
        .filter(([, key]) => !isBlank(cost && cost[key]))
        .map(([label, key]) => label + " " + String(cost[key]).trim())
        .join(", ");

    /* Условия строительства одной строкой: заслуги, пороги параметров,
     * нужные постройки, договоры */
    function buildConditions(obj) {
        const parts = [];
        const req = obj.requires || {};
        if (!isBlank(obj.cost && obj.cost.merit)) parts.push("заслуги " + String(obj.cost.merit).trim());
        for (const p of filledParamRows(req.params)) {
            parts.push(String(p.name).trim() + " " + String(p.min).trim() + " или больше");
        }
        const buildings = oneLine(req.buildings).split(",").map((name) => name.trim()).filter(Boolean);
        if (buildings.length) parts.push("требуется постройка — " + buildings.join(", "));
        const contracts = oneLine(req.contracts);
        if (contracts) {
            /* название договора может начинаться со слова "договор" -
             * тогда не повторяем его */
            const isTitled = /^договор/.test(normRu(contracts));
            parts.push(isTitled ? contracts.charAt(0).toUpperCase() + contracts.slice(1) : "договор — " + contracts);
        }
        return parts.join(" / ");
    }

    /* Строки таблицы для поста: одна колонка - просто текст, две -
     * жирная подпись и текст, три и больше - ячейки через "|" (тогда
     * перед строками идёт строка колонок, иначе не понять, что где) */
    function tableLines(table) {
        const lines = [];
        const columns = splitCells(table.columns || "");
        if (columns.length >= 3) lines.push(columns.join(" | "));
        for (const row of listLines(table.rows)) {
            const cells = splitCells(row);
            /* Продолжение предыдущей строки (пустая первая клетка -
             * список вариантов под общей подписью) - просто текст */
            if (cells.length === 1 || (cells.length === 2 && cells[0] === "")) lines.push(cells[cells.length - 1]);
            else if (cells.length === 2) lines.push("**" + cells[0] + ":** " + cells[1]);
            else lines.push(cells.join(" | "));
        }
        return lines;
    }

    /* Таблица эффектов попадает в пост не целиком: активные - в раздел
       "Активный эффект", все остальные (пассивные и со своим заголовком,
       вроде "Добыча") - в "Пассивный эффект"; свой заголовок идёт перед
       строками */
    function effectLines(card) {
        const passive = [];
        const active = [];
        for (const table of card.effects || []) {
            if (table.remove || isBlankTable(table)) continue;
            const lines = tableLines(table);
            if (isCaption(table.caption, ACTIVE_CAPTIONS)) {
                active.push(...lines);
            } else if (isCaption(table.caption, PASSIVE_CAPTIONS)) {
                passive.push(...lines);
            } else {
                passive.push(String(table.caption).trim() + ":", ...lines);
            }
        }
        return { passive, active };
    }

    const paramLine = (p) => "Параметр " + String(p.name).trim() + " " + signed(p.bonus);

    /* Возвращает { post, comments }: текст поста и текст для ветки
       комментариев (пустой, если комментировать нечего) */
    function postTexts(card) {
        const name = String(card.name || "").trim();
        const post = ["# Название Строения:" + (name ? " " + name : "")];
        if (!isBlank(card.description)) post.push("", ...listLines(card.description));

        post.push("", "**Стоимость Строительства:**",
            "Материалы: " + num(card.cost && card.cost.materials),
            "Золото: " + num(card.cost && card.cost.gold),
            "Доп. условия: " + (buildConditions(card) || "-"));
        const other = listLines(card.other).join("; ");
        post.push("", "**Требования к эксплуатации:**",
            "Персонал: " + num(card.staff),
            "Доп. условия: " + (other || "-"));

        const { passive, active } = effectLines(card);
        const passiveLines = filledParamRows(card.params).map(paramLine).concat(passive);
        post.push("", "**Пассивный Эффект:**");
        post.push(...(passiveLines.length ? passiveLines : ["Нет Пассивных Эффектов"]));
        post.push("", "**Активный Эффект:**");
        post.push(...(active.length ? active : ["Нет Активных Эффектов"]));

        const unlocks = liveUnlocks(card);
        if (unlocks.length) {
            post.push("");
            for (const u of unlocks) {
                post.push("Открывает " + String(u.label).trim() + ": **" + String(u.name).trim() + "**");
            }
        }

        /* В ветке каждое сообщение уходит отдельно. В поле страницы они
         * разделены линией "----" - так же, как в сохранённых постах */
        const comments = commentList(card).map((block) => block.text).join("\n\n----\n\n");
        if (comments) post.push("", "Ветка комментариев ниже");
        return { post: post.join("\n"), comments };
    }

    /* Сообщения для ветки комментариев: по одному на каждый "Открывает"
     * и улучшение, в конце - заметки к постройке. title - короткое имя
     * сообщения (для подписи кнопки), text - готовый текст без
     * разделителей */
    function commentList(card) {
        const blocks = [];
        for (const u of liveUnlocks(card)) {
            const name = String(u.name).trim();
            const lines = ["# " + name];
            const cost = costLine(u.cost);
            if (cost) lines.push("**Стоимость:** " + cost);
            lines.push(...listLines(u.notes));
            blocks.push({ title: name || String(u.label).trim() || "Открывает", text: lines.join("\n") });
        }
        for (const up of liveUpgrades(card)) {
            const title = "Улучшение «" + String(up.name).trim() + "»" +
                (up.status === "built" ? "" : " — проект");
            const lines = ["**" + title + "**"];
            if (!isBlank(up.description)) lines.push("", ...listLines(up.description));

            /* Стоимость и условия - той же раскладкой, что в посте
             * постройки: каждая строка отдельно, заслуги - в доп. условиях
             * цены и только там (раньше попадали ещё и в цену одной строкой) */
            const cost = up.cost || {};
            const conditions = buildConditions(up);
            if (!isBlank(cost.materials) || !isBlank(cost.gold) || conditions) {
                lines.push("", "**Стоимость строительства:**",
                    "Материалы: " + num(cost.materials),
                    "Золото: " + num(cost.gold),
                    "Доп. условия: " + (conditions || "-"));
            }

            const other = listLines(up.other).join("; ");
            if (!isBlank(up.staff) || other) {
                lines.push("", "**Требования к эксплуатации:**",
                    "Персонал: " + num(up.staff),
                    "Доп. условия: " + (other || "-"));
            }

            const { passive, active } = effectLines(up);
            const passiveLines = filledParamRows(up.params)
                .map((p) => paramLine(p) + (up.replace ? " (вместо бонуса постройки)" : ""))
                .concat(passive);
            lines.push("", "**Пассивный эффект:**");
            lines.push(...(passiveLines.length ? passiveLines : ["Нет Пассивных Эффектов"]));
            lines.push("", "**Активный эффект:**");
            lines.push(...(active.length ? active : ["Нет Активных Эффектов"]));

            lines.push(...listLines(up.notes));
            blocks.push({ title, text: lines.join("\n") });
        }
        const notes = listLines(card.notes);
        if (notes.length) blocks.push({ title: "Заметки", text: notes.join("\n") });
        return blocks;
    }

    /* Порядок вложений к сообщению: что каким по счёту файлом
     * прикреплять (так же раскладывает вложения бот) */
    function pictureOrder(pic) {
        const order = [];
        if (pic.banner) order.push("баннер");
        if (pic.reference) order.push("справочная картинка");
        if (pic.gallery) order.push("галерея «" + (oneLine(pic.galleryTitle) || "Галерея") + "» (до " + MAX_GALLERY_IMAGES + " картинок)");
        return order;
    }

    /* Модель из записи data/buildings.json - чтобы заполнить форму
     * существующей постройки. Картинки (баннер, галереи) в модель не
     * попадают: страница их не редактирует, бот не тронет. У таблиц,
     * элементов "Открывает" и улучшений ставится existing - в форме у
     * них появляется галочка "удалить" */
    function cardFromBuilding(b) {
        const rows = (list) => (Array.isArray(list) ? list : []).filter((x) => x && typeof x === "object");
        const list = (value) => (Array.isArray(value) ? value : []);
        const costOf = (cost) => {
            const cost2 = cost || {};
            return { materials: cost2.materials ?? "", gold: cost2.gold ?? "", merit: cost2.merit ?? "" };
        };
        const req = b.requirements || {};
        const tables = Array.isArray(b.effects) ? b.effects : (b.effects ? [b.effects] : []);
        /* Таблицы эффектов хозяина - постройки или улучшения - в JSON
         * бывают объектом и массивом */
        const tablesOf = (owner) => (Array.isArray(owner.effects) ? owner.effects : (owner.effects ? [owner.effects] : []));

        return {
            name: b.name || "",
            status: b.status || "project",
            description: b.description || "",
            cost: costOf(b.cost),
            staff: req.staff ?? "",
            requires: {
                buildings: list(req.buildings).join(", "),
                contracts: list(req.contracts).join(", "),
                params: rows(req.params).map((p) => ({ name: p.name || "", min: p.min ?? "" })),
            },
            other: list(req.other).join("\n"),
            params: rows(b.params).map((p) => ({ name: p.name || "", bonus: p.bonus ?? "" })),
            notes: list(b.notes).join("\n"),
            pictures: {
                banner: false, bannerOff: false,
                reference: false, referenceOff: false, referenceCaption: "",
                gallery: false, galleryTitle: "",
            },
            effects: tables.map((t) => ({
                caption: t.caption || "",
                columns: list(t.columns).join(" | "),
                rows: list(t.rows).map((row) => (Array.isArray(row) ? row.join(" | ") : String(row))).join("\n"),
                remove: false,
                existing: true,
            })),
            unlocks: list(b.unlocks).map((u) => ({
                label: u.label || "",
                name: u.name || "",
                cost: costOf(u.cost),
                notes: list(u.notes).join("\n"),
                remove: false,
                existing: true,
            })),
            upgrades: list(b.upgrades).map((u) => ({
                name: u.name || "",
                status: u.status || "project",
                description: u.description || "",
                cost: costOf(u.cost),
                staff: (u.requirements && u.requirements.staff) ?? "",
                requires: {
                    buildings: list(u.requirements && u.requirements.buildings).join(", "),
                    contracts: list(u.requirements && u.requirements.contracts).join(", "),
                    params: rows(u.requirements && u.requirements.params).map((p) => ({ name: p.name || "", min: p.min ?? "" })),
                },
                other: list(u.requirements && u.requirements.other).join("\n"),
                params: rows(u.params).map((p) => ({ name: p.name || "", bonus: p.bonus ?? "" })),
                notes: list(u.notes).join("\n"),
                replace: !!u.paramsReplace,
                effects: tablesOf(u).map((t) => ({
                    caption: t.caption || "",
                    columns: list(t.columns).join(" | "),
                    rows: list(t.rows).map((row) => (Array.isArray(row) ? row.join(" | ") : String(row))).join("\n"),
                    remove: false,
                    existing: true,
                })),
                remove: false,
                existing: true,
            })),
        };
    }

    const api = {
        build,
        validate,
        pictureOrder,
        captionForCommand,
        captionKind,
        cardFromBuilding,
        postTexts,
        commentList,
        normRu,
        SUBCOMMAND_WORDS,
        STATUS_LABELS,
    };

    if (typeof module === "object" && module.exports) {
        module.exports = api;
    }
    root.CardCommand = api;
})(typeof window !== "undefined" ? window : globalThis);
