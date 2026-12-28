"use strict";

/* Мастерская постройки - форма, которая собирает готовые тексты:
 * сообщение для бота, пост на форум и сообщения для ветки комментариев.
 *
 * Формат текстов и их проверки - в js/card-command.js (там же
 * модель без DOM). Здесь только связь формы с моделью: читаем поля,
 * собираем повторяющиеся строки и блоки, показываем результат.
 *
 * Данные: data/buildings.json - список построек (чтобы заполнить форму
 * существующей), settlement.html - реестр параметров лагеря
 * (data-param) для списков подсказок. Файлы не загрузились (страницу
 * открыли с диска, а не через сайт) - остаётся режим "новая постройка"
 * с ручным вводом. */

document.addEventListener("DOMContentLoaded", () => {
    const cc = window.CardCommand;
    const BUILDINGS_URL = "data/buildings.json";
    const PARAMS_URL = "settlement.html";

    const form = document.getElementById("workshop-form");
    const pick = document.getElementById("building-pick");
    const loadLine = document.getElementById("workshop-load");
    const resultText = document.getElementById("result-text");
    const resultStatus = document.getElementById("result-status");
    const resultProblems = document.getElementById("result-problems");
    const postText = document.getElementById("post-text");
    const commentsBox = document.getElementById("comments-box");
    const commentsText = document.getElementById("comments-text");
    const commentCopies = document.getElementById("comment-copies");
    const barStatus = document.getElementById("bar-status");
    const pictureOrder = document.getElementById("picture-order");

    /* Кнопка копирования для каждого готового текста целиком */
    const copyButtons = [
        { button: document.getElementById("bar-copy"), area: resultText },
        { button: document.getElementById("bar-copy-post"), area: postText },
    ];

    let buildings = []; // записи data/buildings.json
    let current = null; // запись, которой заполнена форма (null - новая)

    const byId = (id) => document.getElementById(id);
    const text = (id) => byId(id).value;
    const checked = (id) => byId(id).checked;

    /* ================================================================
       Сборка элементов
       ================================================================ */

    let idSeq = 0;

    function make(tag, className, textContent) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (textContent !== undefined) node.textContent = textContent;
        return node;
    }

    /* Поле "подпись + элемент формы" */
    function field(labelText, controlBox, extraClass) {
        const root = make("div", "workshop-form__field" + (extraClass ? " " + extraClass : ""));
        const label = make("label", "workshop-form__label", labelText);
        idSeq += 1;
        controlBox.id = "ws-" + idSeq;
        label.htmlFor = controlBox.id;
        root.append(label, controlBox);
        return root;
    }

    /* Группа без элемента формы: подпись и контейнер строк */
    function group(labelText, ...nodes) {
        const root = make("div", "workshop-form__field");
        root.append(make("span", "workshop-form__label", labelText), ...nodes);
        return root;
    }

    function textInput(listId, placeholder) {
        const input = make("input", "workshop-form__input");
        input.type = "text";
        if (listId) input.setAttribute("list", listId);
        input.placeholder = placeholder || "";
        return input;
    }

    function numberInput() {
        const input = make("input", "workshop-form__input");
        input.type = "number";
        input.min = "0";
        input.step = "any";
        input.inputMode = "decimal";
        input.placeholder = "0";
        return input;
    }

    function area(rows, placeholder) {
        const textarea = make("textarea", "workshop-form__textarea workshop-form__textarea--short");
        textarea.rows = rows;
        textarea.placeholder = placeholder || "";
        return textarea;
    }

    function selectInput(options) {
        const select = make("select", "workshop-form__select");
        for (const [value, title] of options) {
            select.append(new Option(title, value));
        }
        return select;
    }

    function row(...fields) {
        const line = make("div", "workshop-form__row");
        line.append(...fields);
        return line;
    }

    function addButton(title, onClick) {
        const button = make("button", "workshop-form__add", title);
        button.type = "button";
        button.addEventListener("click", onClick);
        return button;
    }

    function checkField(labelText) {
        const label = make("label", "workshop-form__check");
        const input = make("input", "workshop-form__checkbox");
        input.type = "checkbox";
        label.append(input, document.createTextNode(labelText));
        return { label, input };
    }

    /* Три числа стоимости */
    function costInputs(cost) {
        const inputs = { materials: numberInput(), gold: numberInput(), merit: numberInput() };
        for (const key of Object.keys(inputs)) {
            inputs[key].value = cost && cost[key] != null ? cost[key] : "";
        }
        return inputs;
    }

    const readCost = (inputs) => ({
        materials: inputs.materials.value,
        gold: inputs.gold.value,
        merit: inputs.merit.value,
    });

    const costRow = (inputs, extra) => {
        const line = row(field("Материалы", inputs.materials),
            field("Золото", inputs.gold), field("Заслуги", inputs.merit));
        if (extra) line.append(extra);
        return line;
    };

    /* Строка "параметр + число": бонусы постройки и требования-параметры.
     * Число в модели называется по-разному: bonus у бонуса, min у порога */
    function paramItem(value, numberTitle) {
        const root = make("div", "workshop-row");
        root.dataset.item = "";
        const name = textInput("params-list", "Параметр");
        const number = numberInput();
        const drop = make("button", "workshop-row__drop", "Убрать");
        drop.type = "button";
        drop.dataset.drop = "";
        name.value = value.name || "";
        number.value = value.bonus !== undefined ? value.bonus : value.min !== undefined ? value.min : "";
        root.append(field("Параметр", name), field(numberTitle, number), drop);
        return { root, read: () => ({ name: name.value, num: number.value }) };
    }

    /* Список одинаковых строк или блоков: контейнер и сборка одной
     * штуки. Убранное из формы само выпадает из read() */
    function makeList(container, createItem) {
        const items = [];
        const list = {
            fill(values) {
                container.innerHTML = "";
                items.length = 0;
                for (const value of values || []) {
                    list.add(value);
                }
            },
            add(value) {
                const item = createItem(value || {});
                container.append(item.root);
                items.push(item);
                return item;
            },
            read() {
                return items.filter((item) => item.root.isConnected).map((item) => item.read());
            },
        };
        return list;
    }

    /* Блок-fieldset: легенда, инструменты (галочка "удалить" - только у
     * существующего в данных - и кнопка "убрать из формы") и тело.
     * removed - галочка уже стоит (так бывает в восстановленном черновике);
     * removeLabel - подпись галочки ("Удалить у постройки" или "Удалить у улучшения") */
    function blockShell(legendText, existing, removed, removeLabel) {
        const root = make("fieldset", "workshop-block");
        root.dataset.item = "";
        root.append(make("legend", "workshop-block__legend", legendText));

        const tools = make("div", "workshop-block__tools");
        let removeBox = null;
        if (existing) {
            const label = make("label", "workshop-block__remove");
            removeBox = make("input", "workshop-form__checkbox");
            removeBox.type = "checkbox";
            removeBox.dataset.remove = "";
            removeBox.checked = !!removed;
            label.append(removeBox, document.createTextNode(removeLabel || "Удалить у постройки"));
            tools.append(label);
        }
        const drop = make("button", "workshop-block__drop", "Убрать из формы");
        drop.type = "button";
        drop.dataset.drop = "";
        tools.append(drop);

        const body = make("div", "workshop-block__body");
        root.append(tools, body);
        return { root, body, removeBox };
    }

    const isRemoved = (shell) => !!(shell.removeBox && shell.removeBox.checked);

    /* Галочка "удалить у постройки": тело блока приглушается и
     * выключается. Нужно и на клик по галочке, и когда блок создаётся
     * уже с поставленной галочкой (восстановленный черновик) */
    function applyRemoveState(root) {
        const box = root.querySelector("[data-remove]");
        if (!box) {
            return;
        }
        const body = root.querySelector(".workshop-block__body");
        body.classList.toggle("is-off", box.checked);
        for (const controlBox of body.querySelectorAll("input, textarea, select, button")) {
            controlBox.disabled = box.checked;
        }
    }

    /* Таблица эффектов: заголовок (активные, пассивные или свой),
     * колонки и строки через "|". options - для таблиц внутри улучшения:
     * своя легенда блока и своя подпись галочки удаления */
    function effectItem(value, options) {
        const opts = options || {};
        const shell = blockShell(opts.legend || "Таблица эффектов", value.existing, value.remove, opts.removeLabel);
        const kind = selectInput([
            ["active", "Активные эффекты"],
            ["passive", "Пассивные эффекты"],
            ["custom", "Свой заголовок"],
        ]);
        const custom = textInput("", "Например, Добыча");
        const columns = textInput("", "Эффект | Базовый | Улучшенный");
        const rows = area(4, "Отдых конюхов | 5 | 7");
        kind.value = cc.captionKind(value.caption);
        custom.value = kind.value === "custom" ? value.caption || "" : "";
        columns.value = value.columns || "";
        rows.value = value.rows || "";
        shell.body.append(
            row(field("Заголовок", kind), field("Свой заголовок", custom, "workshop-form__field--grow")),
            field("Колонки — через |", columns),
            field("Строки — по одной на строку таблицы, ячейки через |", rows),
        );
        applyRemoveState(shell.root);
        const read = () => ({
            caption: kind.value === "active" ? "Активные эффекты"
                : kind.value === "passive" ? "Пассивные эффекты" : custom.value,
            columns: columns.value,
            rows: rows.value,
            remove: isRemoved(shell),
        });
        return { root: shell.root, read };
    }

    /* Элемент "Открывает": тип, название, цена, заметки */
    function unlockItem(value) {
        const shell = blockShell("Открывает", value.existing, value.remove);
        const label = textInput("unlock-types-list", "Например, Вариант обучения");
        const name = textInput("", "Например, Тренировка Первой Помощи");
        const cost = costInputs(value.cost);
        const notes = area(2, "По одной заметке на строку");
        label.value = value.label || "";
        name.value = value.name || "";
        notes.value = value.notes || "";
        shell.body.append(
            row(field("Тип", label), field("Название", name, "workshop-form__field--grow")),
            costRow(cost),
            field("Заметки", notes),
        );
        applyRemoveState(shell.root);
        const read = () => ({
            label: label.value,
            name: name.value,
            cost: readCost(cost),
            notes: notes.value,
            remove: isRemoved(shell),
        });
        return { root: shell.root, read };
    }

    /* Улучшение (уровень постройки): поля как у постройки, плюс свои
     * таблицы эффектов (то, что даёт именно этот уровень). Без
     * "Открывает" и картинок */
    function upgradeItem(value) {
        const shell = blockShell("Улучшение", value.existing, value.remove);
        const name = textInput("", "Например, Второй уровень");
        const status = selectInput([["project", "Проект"], ["built", "Построено"]]);
        const description = area(2, "Что даёт уровень и как выглядит");
        const cost = costInputs(value.cost);
        const staff = numberInput();
        const requires = textInput("names-list", "Через запятую: Каменный карьер, Кузница");
        const reqParamsBox = make("div", "workshop-form__list");
        const reqParams = makeList(reqParamsBox, (v) => paramItem(v, "Порог"));
        const contracts = textInput("", "Договор с гильдией");
        const other = area(2, "По одному условию на строку: нанят хотя бы один НПС Ученый");
        const paramsBox = make("div", "workshop-form__list");
        const params = makeList(paramsBox, (v) => paramItem(v, "Бонус"));
        const notes = area(2, "По одной заметке на строку");
        const replace = checkField("Замещает базу: уровень пишет новый итог параметра, а не прирост");
        const effectsBox = make("div", "workshop-form__list");
        effectsBox.dataset.upgradeEffects = "";
        const effects = makeList(effectsBox, (v) => effectItem(v, {
            legend: "Таблица эффектов уровня",
            removeLabel: "Удалить у улучшения",
        }));

        name.value = value.name || "";
        status.value = value.status || "project";
        description.value = value.description || "";
        staff.value = value.staff == null ? "" : value.staff;
        requires.value = (value.requires && value.requires.buildings) || "";
        contracts.value = (value.requires && value.requires.contracts) || "";
        other.value = value.other || "";
        notes.value = value.notes || "";
        replace.input.checked = !!value.replace;
        reqParams.fill((value.requires && value.requires.params) || []);
        params.fill(value.params || []);
        effects.fill(value.effects || []);

        shell.body.append(
            row(field("Название", name, "workshop-form__field--grow"), field("Статус", status)),
            field("Описание", description),
            costRow(cost, field("Персонал", staff)),
            row(field("Требует построек", requires, "workshop-form__field--grow"),
                field("Договор", contracts, "workshop-form__field--grow")),
            field("Дополнительные условия", other),
            group("Требуемые параметры поселения", reqParamsBox,
                addButton("+ Требование к параметру", () => {
                    reqParams.add();
                    update();
                })),
            group("Бонусы к параметрам поселения", paramsBox,
                addButton("+ Бонус к параметру", () => {
                    params.add();
                    update();
                })),
            field("Заметки", notes),
            replace.label,
            group("Эффекты уровня — таблицы", effectsBox,
                addButton("+ Таблица эффектов уровня", () => {
                    effects.add();
                    update();
                })),
        );
        applyRemoveState(shell.root);
        const read = () => ({
            name: name.value,
            status: status.value,
            description: description.value,
            cost: readCost(cost),
            staff: staff.value,
            requires: {
                buildings: requires.value,
                contracts: contracts.value,
                params: reqParams.read().map((p) => ({ name: p.name, min: p.num })),
            },
            other: other.value,
            params: params.read().map((p) => ({ name: p.name, bonus: p.num })),
            notes: notes.value,
            replace: replace.input.checked,
            effects: effects.read(),
            remove: isRemoved(shell),
        });
        return { root: shell.root, read };
    }

    /* ================================================================
       Форма <-> модель
       ================================================================ */

    const lists = {
        params: makeList(byId("list-params"), (v) => paramItem(v, "Бонус")),
        reqParams: makeList(byId("list-req-params"), (v) => paramItem(v, "Порог")),
        effects: makeList(byId("list-effects"), effectItem),
        unlocks: makeList(byId("list-unlocks"), unlockItem),
        upgrades: makeList(byId("list-upgrades"), upgradeItem),
    };

    function readCard() {
        return {
            name: text("f-name"),
            status: text("f-status"),
            description: text("f-description"),
            cost: { materials: text("f-materials"), gold: text("f-gold"), merit: text("f-merit") },
            staff: text("f-staff"),
            requires: {
                buildings: text("f-requires"),
                contracts: text("f-contracts"),
                params: lists.reqParams.read().map((p) => ({ name: p.name, min: p.num })),
            },
            other: text("f-other"),
            params: lists.params.read().map((p) => ({ name: p.name, bonus: p.num })),
            notes: text("f-notes"),
            pictures: {
                banner: checked("p-banner"),
                bannerOff: checked("p-banner-off"),
                reference: checked("p-reference"),
                referenceOff: checked("p-reference-off"),
                referenceCaption: text("p-reference-caption"),
                gallery: checked("p-gallery"),
                galleryTitle: text("p-gallery-title"),
            },
            effects: lists.effects.read(),
            unlocks: lists.unlocks.read(),
            upgrades: lists.upgrades.read(),
        };
    }

    function renderCard(card) {
        const picture = card.pictures || {};
        byId("f-name").value = card.name || "";
        byId("f-status").value = card.status || "project";
        byId("f-description").value = card.description || "";
        byId("f-materials").value = card.cost.materials;
        byId("f-gold").value = card.cost.gold;
        byId("f-merit").value = card.cost.merit;
        byId("f-staff").value = card.staff;
        byId("f-requires").value = card.requires.buildings;
        byId("f-contracts").value = card.requires.contracts;
        byId("f-other").value = card.other || "";
        byId("f-notes").value = card.notes || "";
        for (const id of ["p-banner", "p-banner-off", "p-reference", "p-reference-off", "p-gallery"]) {
            byId(id).checked = !!picture[id];
        }
        byId("p-reference-caption").value = picture.referenceCaption || "";
        byId("p-gallery-title").value = picture.galleryTitle || "";
        lists.params.fill(card.params);
        lists.reqParams.fill(card.requires.params);
        lists.effects.fill(card.effects);
        lists.unlocks.fill(card.unlocks);
        lists.upgrades.fill(card.upgrades);
        update();
    }

    /* Замечания, которые видны только с данными под рукой */
    function knownProblems(card) {
        if (!current) return [];
        const problems = [];
        if (cc.normRu(card.name) !== cc.normRu(current.name)) {
            problems.push("Название менять нельзя: бот не переименовывает. " +
                "Новая постройка — отдельно (поле «Начать с»: «Новая постройка»).");
        }
        if (card.status !== "built") {
            const built = (current.upgrades || []).filter((up) => up.status === "built");
            if (built.length) {
                problems.push("У постройки есть построенные улучшения (" + built.map((up) => up.name).join(", ") +
                    "): сначала переведите их в проекты отдельным сообщением, потом меняйте статус постройки.");
            }
        }
        return problems;
    }

    /* Кнопка "скопировать" на каждое сообщение для ветки. Пересобираем,
     * только когда сообщения изменились, иначе кнопки будут заново
     * создаваться на каждое нажатие клавиши */
    let commentKey = ""; // какие сообщения сейчас на странице

    function renderCommentCopies(blocks) {
        const key = JSON.stringify(blocks);
        if (key === commentKey) return commentCopies.querySelectorAll("button");
        commentKey = key;
        commentCopies.innerHTML = "";
        const buttons = blocks.map((block, index) => {
            const button = make("button", "workshop-result__copy", (index + 1) + ". " + block.title);
            button.type = "button";
            button.addEventListener("click", () => copyText(block.text, manualCopy));
            return button;
        });
        commentCopies.append(...buttons);
        return buttons;
    }

    /* Пересобрать готовые тексты и список замечаний - на каждое
     * изменение формы */
    function update() {
        const card = readCard();
        const problems = cc.validate(card).concat(knownProblems(card));

        resultText.value = cc.build(card);
        const texts = cc.postTexts(card);
        postText.value = texts.post;
        commentsText.value = texts.comments;
        commentsBox.hidden = texts.comments === "";
        const commentButtons = renderCommentCopies(cc.commentList(card));
        resultProblems.innerHTML = "";
        for (const problem of problems) {
            resultProblems.append(make("li", "", problem));
        }
        resultProblems.hidden = problems.length === 0;
        resultStatus.textContent = problems.length
            ? "Отправлять рано — поправьте:"
            : "Всё сходится, можно отправлять.";
        resultStatus.classList.toggle("is-problem", problems.length > 0);
        barStatus.textContent = problems.length ? "Замечаний: " + problems.length : "Можно копировать";
        for (const { button } of copyButtons) {
            button.disabled = problems.length > 0;
        }
        for (const button of commentButtons) {
            button.disabled = problems.length > 0;
        }

        const order = cc.pictureOrder(card.pictures);
        pictureOrder.textContent = order.length
            ? "Порядок вложений: " + order.map((what, i) => (i + 1) + " — " + what).join(", ") + "."
            : "Картинки не отмечены — вложения не нужны.";

        if (draftReady) {
            saveDraft();
        }
    }

    /* Кнопки "добавить" и "убрать" - одна подписка на всю форму */
    form.addEventListener("click", (event) => {
        const add = event.target.closest("[data-add]");
        if (add && lists[add.dataset.add]) {
            lists[add.dataset.add].add();
            update();
            return;
        }
        const drop = event.target.closest("[data-drop]");
        if (drop) {
            const item = drop.closest("[data-item]");
            if (item) item.remove();
            update();
        }
    });

    form.addEventListener("input", update);

    /* Галочка "удалить у постройки": тело блока приглушается и выключается */
    form.addEventListener("change", (event) => {
        const box = event.target.closest("[data-remove]");
        if (box) {
            applyRemoveState(box.closest(".workshop-block"));
        }
        update();
    });

    /* Заметка о восстановленном черновике живёт до первого изменения */
    form.addEventListener("input", () => {
        draftNote.hidden = true;
    });

    /* Существующая постройка: форма заполняется её карточкой */
    pick.addEventListener("change", () => {
        current = buildings.find((b) => b.name === pick.value) || null;
        renderCard(cc.cardFromBuilding(current || {}));
    });

    /* ================================================================
       Черновик
       ================================================================ */

    /* Браузер помнит форму: случайная перезагрузка или уход со страницы
     * не стирают набранное. При каждом изменении формы снимок кладётся
     * в localStorage, при следующем визите форма заполняется им.
     * Хранилище недоступно (страница открыта с диска, приватный режим)
     * - ничего не запоминаем, форма работает как раньше */

    const DRAFT_KEY = "amethyst-watch:workshop-draft";
    const DRAFT_VERSION = 1; // номер формы снимка: изменились поля - старые не читаем

    const draftNote = byId("draft-note");

    let draftReady = false; // черновик восстановлен (или его не было)
    let blankSnapshot = ""; // снимок пустой формы: её не сохраняем

    /* Контейнеры блоков, у которых бывает галочка "удалить у постройки" */
    const listContainers = {
        effects: byId("list-effects"),
        unlocks: byId("list-unlocks"),
        upgrades: byId("list-upgrades"),
    };

    function storageGet(key) {
        try {
            return window.localStorage.getItem(key);
        } catch (error) {
            return null;
        }
    }

    function storageSet(key, value) {
        try {
            window.localStorage.setItem(key, value);
        } catch (error) {
            // Хранилище недоступно - черновик не запомнится, это не ошибка
        }
    }

    function storageRemove(key) {
        try {
            window.localStorage.removeItem(key);
        } catch (error) {
            // То же: стирать нечего
        }
    }

    /* Какие блоки списка "существующие" (с галочкой "удалить") - по
     * порядку в списке. В read() этого нет, а черновику нужно: у
     * восстановленного блока галочка должна остаться на месте. У таблиц
     * эффектов внутри улучшений - свой массив на каждое улучшение */
    function existingFlags() {
        const flags = {};
        for (const key of Object.keys(listContainers)) {
            flags[key] = [...listContainers[key].children]
                .map((item) => !!item.querySelector(":scope > .workshop-block__tools [data-remove]"));
        }
        flags.upgradeEffects = [...listContainers.upgrades.children].map((item) =>
            [...item.querySelectorAll("[data-upgrade-effects] > .workshop-block")]
                .map((table) => !!table.querySelector(":scope > .workshop-block__tools [data-remove]")));
        return flags;
    }

    function saveDraft() {
        const card = readCard();

        /* Пустая "новая постройка" черновиком не считается */
        if (!pick.value && JSON.stringify(card) === blankSnapshot) {
            storageRemove(DRAFT_KEY);
            return;
        }

        storageSet(DRAFT_KEY, JSON.stringify({
            version: DRAFT_VERSION,
            pick: pick.value,
            card: card,
            existing: existingFlags(),
        }));
    }

    function loadDraft() {
        const raw = storageGet(DRAFT_KEY);
        if (!raw) {
            return null;
        }

        try {
            const draft = JSON.parse(raw);
            const usable = draft && draft.version === DRAFT_VERSION &&
                draft.card && typeof draft.card === "object";
            return usable ? draft : null;
        } catch (error) {
            return null; // битый снимок - считаем, что черновика нет
        }
    }

    /* Заполняет форму черновиком. Блоки помечаются "существующими",
     * только если постройка из черновика всё ещё есть в данных:
     * постройку удалили или переименовали - её блоки нечего удалять */
    function restoreDraft() {
        const draft = loadDraft();
        if (!draft) {
            return;
        }

        const known = buildings.some((b) => b.name === draft.pick);
        const card = Object.assign({}, draft.card);

        for (const key of Object.keys(listContainers)) {
            const flags = known && draft.existing && Array.isArray(draft.existing[key])
                ? draft.existing[key]
                : [];
            card[key] = (Array.isArray(card[key]) ? card[key] : []).map((item, index) => {
                const copy = Object.assign({}, item);
                if (flags[index]) {
                    copy.existing = true;
                } else {
                    delete copy.existing;
                    delete copy.remove;
                }
                return copy;
            });
        }

        /* Таблицы эффектов внутри улучшений - те же галочки, по своим
         * спискам (одно улучшение - один массив) */
        const tableFlags = known && draft.existing && Array.isArray(draft.existing.upgradeEffects)
            ? draft.existing.upgradeEffects
            : [];
        card.upgrades = (card.upgrades || []).map((up, index) => {
            const copy = Object.assign({}, up);
            copy.effects = (Array.isArray(copy.effects) ? copy.effects : []).map((table, j) => {
                const t = Object.assign({}, table);
                if (tableFlags[index] && tableFlags[index][j]) {
                    t.existing = true;
                } else {
                    delete t.existing;
                    delete t.remove;
                }
                return t;
            });
            return copy;
        });

        current = known ? buildings.find((b) => b.name === draft.pick) : null;
        pick.value = known ? draft.pick : "";

        try {
            renderCard(card);
        } catch (error) {
            /* Снимок не подошёл к форме - начинаем с чистой, снимок
             * больше не храним */
            current = null;
            pick.value = "";
            renderCard(cc.cardFromBuilding({}));
            storageRemove(DRAFT_KEY);
            return;
        }

        draftNote.hidden = false;
    }

    /* "Очистить форму": новая постройка с нуля, черновик стирается.
     * Спрашиваем: набранное назад не вернётся */
    byId("form-reset").addEventListener("click", () => {
        if (!window.confirm("Очистить форму? Набранное исчезнет вместе с черновиком.")) {
            return;
        }
        current = null;
        pick.value = "";
        draftNote.hidden = true;
        renderCard(cc.cardFromBuilding({})); // update() внутри сотрёт черновик: форма пуста
        byId("f-name").focus();
    });

    /* ================================================================
       Копирование
       ================================================================ */

    let statusTimer = null;

    /* На пару секунд пишем в полосу своё, потом возвращаем статус */
    function flashStatus(message) {
        window.clearTimeout(statusTimer);
        barStatus.textContent = message;
        statusTimer = window.setTimeout(update, 2500);
    }

    /* Копирует текст в буфер обмена; не вышло - запасной путь */
    async function copyText(value, fallback) {
        try {
            if (!navigator.clipboard) throw new Error("clipboard unavailable");
            await navigator.clipboard.writeText(value);
            flashStatus("Скопировано");
        } catch (error) {
            fallback();
        }
    }

    const MANUAL_COPY = "Не получилось: выделите текст в поле и скопируйте руками";

    /* Копирует поле целиком. Запасный путь: выделяем текст в поле
     * и копируем старым способом */
    const copyFromField = (area) => copyText(area.value, () => {
        area.focus();
        area.select();
        const copied = document.execCommand("copy");
        flashStatus(copied ? "Скопировано" : MANUAL_COPY);
    });

    /* У отдельного сообщения для ветки своего поля нет - выделять
     * нечего, остаётся скопировать его из общего поля руками */
    const manualCopy = () => flashStatus(MANUAL_COPY);

    for (const { button, area } of copyButtons) {
        button.addEventListener("click", () => copyFromField(area));
    }

    /* ================================================================
       Данные: список построек и реестр параметров
       ================================================================ */

    function fillDatalist(id, values) {
        const list = byId(id);
        list.innerHTML = "";
        for (const value of values) {
            list.append(new Option(value, value));
        }
    }

    fetch(BUILDINGS_URL)
        .then((response) => {
            if (!response.ok) throw new Error(response.status);
            return response.json();
        })
        .then((data) => {
            buildings = data && Array.isArray(data.buildings) ? data.buildings : [];
            for (const b of buildings) {
                pick.append(new Option(b.name + " — " + (cc.STATUS_LABELS[b.status] || b.status), b.name));
            }
            fillDatalist("names-list", buildings.map((b) => b.name));
            fillDatalist("unlock-types-list", [...new Set(buildings
                .flatMap((b) => (b.unlocks || []).map((u) => u.label)).filter(Boolean))]);
            loadLine.textContent = "Построек в файле: " + buildings.length + ". " +
                "Выберите существующую в поле «Начать с» — форма заполнится её карточкой. " +
                "Пустое поле бот не трогает.";
        })
        .catch(() => {
            loadLine.textContent = "Список построек не загрузился (страница открыта не через сайт). " +
                "Можно заполнить только новую постройку.";
        })
        .finally(() => {
            /* Черновик восстанавливаем, когда список построек уже известен
             * (или известно, что его нет): от него зависит, у каких блоков
             * есть галочка "удалить у постройки". До этого момента форму
             * не сохраняем - пустая форма не должна затереть черновик */
            restoreDraft();
            draftReady = true;
            update();
        });

    fetch(PARAMS_URL)
        .then((response) => response.text())
        .then((html) => {
            const page = new DOMParser().parseFromString(html, "text/html");
            fillDatalist("params-list", [...page.querySelectorAll("[data-param]")]
                .map((item) => item.getAttribute("data-param")));
        })
        .catch(() => {
            // Без реестра параметры вводят руками - ничего не сообщаем
        });

    renderCard(cc.cardFromBuilding({}));
    blankSnapshot = JSON.stringify(readCard());
});
