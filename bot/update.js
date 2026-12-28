#!/usr/bin/env node
"use strict";

/* ==================================================================
 * ЖУРНАЛЬНЫЙ БОТ "АМЕТИСТОВЫЙ ДОЗОР"
 *
 * Как это работает. Скрипт:
 *
 *   1. читает из Discord новые сообщения канала для команд;
 *   2. выполняет их (!запись, !ресурсы, !постройка, !эффекты,
 *      !картинка, !открывает и т.д.), правя data/logs.json,
 *      data/resources.json и data/buildings.json;
 *   3. делает коммит и отправляет его в репозиторий - после этого
 *      GitHub Pages сам пересобирает сайт;
 *   4. отвечает в канале: реакция "V" на выполненную команду,
 *      "X" на ошибку, плюс сообщение с пояснением.
 *
 *   Картинки ГМ присылает вложением к сообщению с командой
 *   !картинка: бот скачивает файл с серверов Discord, сохраняет
 *   в img/settlement/ и прописывает путь в buildings.json.
 *   Загружать файлы на GitHub руками и знать пути не нужно.
 *
 *   Перед работой бот проверяет, что ему разрешено писать в канал.
 *   Если нет - останавливается с подсказкой, как выдать право, а
 *   команды остаются в канале непрочитанными и выполнятся после
 *   починки (поэтому они не "сгорают" молча, без ответа).
 *
 *   Если ответить не удалось уже по ходу работы - бот не молчит:
 *   в конце запуска пишет причину, и запуск в Actions становится
 *   красным, чтобы это было видно без чтения журнала.
 *
 *   На время смены бот помечает себя в Discord "В сети" (статус
 *   "Смотрит канал команд") - так видно, что смена идёт. В остальное
 *   время он "не в сети", и это нормально: постоянного подключения
 *   у него нет и не нужно.
 *
 * Пока скрипт не запущен, команды не пропадают: они остаются в
 * канале как обычные сообщения и будут выполнены при следующем
 * запуске. Удалённое до запуска сообщение не выполняется вовсе.
 * Это и есть "буферизация" - машина, работающая 24/7, не нужна.
 *
 * Чтобы одно и то же сообщение не выполнялось дважды, скрипт
 * хранит в bot/state.json отметку (id последнего обработанного
 * сообщения).
 *
 * Отмена (!отмена) устроена через git revert: бот находит свой
 * последний коммит с данными и делает обратный коммит, поэтому
 * ручные правки файлов позже не затираются. Картинки ездят в том
 * же коммите, что и данные, - отмена убирает и их.
 *
 * Устанавливать библиотеки не нужно: используется Node.js 24
 * (встроенный fetch) и git, уже имеющийся на машине Actions.
 *
 * Настройки приходят из окружения (см. .github/workflows/bot.yml):
 *   DISCORD_BOT_TOKEN - секрет: токен бота из Discord Developer Portal
 *   BOT_CHANNEL_ID    - переменная: id текстового канала с командами
 *   BOT_TZ            - необязательная переменная: часовой пояс
 *                       (по умолчанию Europe/Samara)
 *
 * Самопроверка без Discord и репозитория:  node bot/update.js --test
 * ================================================================== */

const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

/* ------------------------- настройки ------------------------------ */

const API = "https://discord.com/api/v10";
const PREFIX = process.env.BOT_PREFIX || "!";
const TZ = process.env.BOT_TZ || "Europe/Moscow";
const CHANNEL_ID = process.env.BOT_CHANNEL_ID || "";

/* Пути к файлам данных. Если когда-нибудь переименуешь файлы или
 * папку data - поправь эти две строки (и папку в workflow). */
const LOGS_PATH = "data/logs.json";
const RESOURCES_PATH = "data/resources.json";

/* Постройки живут в data/buildings.json (после рефакторинга).
 * На всякий случай признаём и старое место - в корне репозитория. */
const BUILDINGS_CANDIDATES = ["data/buildings.json", "buildings.json"];

/* Отметка о том, докуда прочитан канал. Лежит в репозитории,
 * чтобы переживать между запусками Actions. */
const STATE_PATH = "bot/state.json";

/* Команды !запись/!заметка/!исправить работают с первым журналом
 * из data/logs.json (сейчас это "Изучение карты региона"). Заведёте
 * второй журнал - скажите, добавлю выбор. */
const DEFAULT_JOURNAL = 0;

/* Префиксы коммитов: по ним бот ищет свои коммиты для отмены.
 * Менять нельзя, не сломается только отмена. */
const BOT_COMMIT_TAG = "🤖 Бот: ";
const STATE_COMMIT_TAG = "🤖 Бот: маркер";

const BRANCH = process.env.GITHUB_REF_NAME || "main";

/* Не обрабатываем больше этого числа сообщений за один запуск:
 * защита от внезапно разросшегося канала. Остальное - со
 * следующего запуска. */
const MAX_MESSAGES_PER_SHIFT = 500;

/* Куда класть картинки, присланные вложениями (команда !картинка).
 * Если у сайта другая папка картинок поселения - поправь здесь. */
const IMAGES_DIR = "img/settlement";

/* Верхний предел размера картинки-вложения. Discord обычно сам
 * сжимает скриншоты до пары мегабайт, но большие файлы раздувают
 * репозиторий - больше 8 МБ не берём. */
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/* Сколько картинок-вложений берём из одного сообщения (для галереи
 * можно прислать сразу несколько). */
const MAX_ATTACHMENTS_PER_MESSAGE = 10;

/* ---------------------- мелкие помощники -------------------------- */

function fail(message) {
    console.error("ОШИБКА: " + message);
    process.exit(1);
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/* Сегодня в формате ГГГГ-ММ-ДД (поле date в журнале) */
function todayISO() {
    return new Intl.DateTimeFormat("en-CA", {
        timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
    }).format(new Date());
}

/* Сегодня в формате ДД.ММ.ГГГГ (поле updated в resources.json) */
function todayDot() {
    return new Intl.DateTimeFormat("ru-RU", {
        timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
    }).format(new Date());
}

/* "2026-07-27" -> "27.07.2026" (для сообщений в Discord) */
function formatDateRu(iso) {
    const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
    return m ? m[3] + "." + m[2] + "." + m[1] : String(iso || "");
}

/* Склонение: 1 запись, 2 записи, 5 записей */
function plural(n, one, few, many) {
    const d10 = n % 10;
    const d100 = n % 100;
    if (d10 === 1 && d100 !== 11) return one;
    if (d10 >= 2 && d10 <= 4 && (d100 < 12 || d100 > 14)) return few;
    return many;
}

/* ------------------- разбор дат и прогресса ----------------------- */

/* Понимает 15.01, 15.01.2027 и 2027-01-15, возвращает "2027-01-15".
 * Год не указан - берётся текущий. Ненастоящую дату (30.02)
 * отвергает: null. */
function parseDate(token) {
    let d, mo, y;
    let m = token.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
    if (m) {
        d = Number(m[1]); mo = Number(m[2]); y = Number(m[3]);
    } else {
        m = token.match(/^(\d{1,2})\.(\d{1,2})$/);
        if (m) {
            d = Number(m[1]); mo = Number(m[2]); y = Number(todayISO().slice(0, 4));
        } else {
            m = token.match(/^(\d{4})-(\d{2})-(\d{2})$/);
            if (m) {
                y = Number(m[1]); mo = Number(m[2]); d = Number(m[3]);
            } else {
                return null;
            }
        }
    }
    const check = new Date(Date.UTC(y, mo - 1, d));
    if (check.getUTCFullYear() !== y ||
        check.getUTCMonth() !== mo - 1 ||
        check.getUTCDate() !== d) {
        return null;
    }
    return y + "-" + String(mo).padStart(2, "0") + "-" + String(d).padStart(2, "0");
}

/* Похоже ли слово на попытку написать дату (для понятных ошибок) */
function looksLikeDate(token) {
    return /^\d{1,2}\.\d{1,2}(\.\d{4})?$/.test(token);
}

/* Прогресс: "7/15", "7 / 15", "100%", "50 %". Возвращает
 * нормализованный вид ("7/15" или "100%") либо null. Правила те же,
 * что у страницы "Поселение" (parseProgress в settlement.js):
 * знаменатель должен быть больше нуля. */
function parseProgress(token) {
    let m = token.match(/^(\d+)\s*\/\s*(\d+)$/);
    if (m) {
        return Number(m[2]) > 0 ? m[1] + "/" + m[2] : null;
    }
    m = token.match(/^(\d+(?:[.,]\d+)?)\s*%$/);
    if (m) {
        return m[1].replace(",", ".") + "%";
    }
    return null;
}

/* Похоже ли слово на попытку написать прогресс */
function looksLikeProgress(token) {
    return /^[\d\s/.,%]+$/.test(token);
}

/* Разбор хвоста команд !запись и !исправить:
 *   [дата] Регион [прогресс] [| свободный текст]
 * Всё, кроме региона, необязательно. Возвращает либо
 * { date, region, progress, text }, либо { error: "..." }. */
function parsePayload(rest) {
    let text;
    const pipe = rest.indexOf("|");
    if (pipe !== -1) {
        text = rest.slice(pipe + 1).trim();
        rest = rest.slice(0, pipe).trim();
    }

    const tokens = rest.split(/\s+/).filter(Boolean);

    let date;
    if (tokens.length > 0) {
        const parsed = parseDate(tokens[0]);
        if (parsed) {
            date = parsed;
            tokens.shift();
        } else if (looksLikeDate(tokens[0])) {
            return { error: "не понял дату «" + tokens[0] + "» — пример: 15.01 или 15.01.2027" };
        }
    }

    let progress;
    if (tokens.length > 0) {
        const tail = tokens[tokens.length - 1];
        if (looksLikeDate(tail) && parseDate(tail) === null) {
            return { error: "не понял дату «" + tail + "» — пример: 15.01 или 15.01.2027" };
        }
        const parsed = parseProgress(tail);
        if (parsed !== null) {
            progress = parsed;
            tokens.pop();
        } else if (looksLikeProgress(tail)) {
            return { error: "не понял прогресс «" + tail + "» — пример: 7/15 или 100%" };
        }
    }

    const region = tokens.join(" ");
    return {
        date,
        region: region || undefined,
        progress,
        text: text || undefined,
    };
}

/* !заметка [дата] текст - дата (если есть) и всё остальное текстом */
function parseNotePayload(rest) {
    const tokens = rest.split(/\s+/).filter(Boolean);
    let date;
    if (tokens.length > 1) {
        const parsed = parseDate(tokens[0]);
        if (parsed) {
            date = parsed;
            tokens.shift();
        } else if (looksLikeDate(tokens[0])) {
            return { error: "не понял дату «" + tokens[0] + "» — пример: 15.01 или 15.01.2027" };
        }
    }
    const text = tokens.join(" ");
    if (!text) {
        return { error: "напиши текст — пример: !заметка Нашли заброшенную дорогу" };
    }
    return { date, text };
}

/* ----------------------- работа с данными ------------------------- */

function loadJson(filePath) {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

/* Пишем с теми же 4 пробелами отступа, что и остальные JSON сайта,
 * и сохраняем наличие/отсутствие пустой строки в конце файла. */
function writeJson(filePath, data, trailingNewline) {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 4) + (trailingNewline ? "\n" : ""));
}

/* Первый журнал из data/logs.json (или null) */
function defaultJournal(ctx) {
    const logs = Array.isArray(ctx.logs.logs) ? ctx.logs.logs : [];
    const journal = logs[DEFAULT_JOURNAL] || null;
    if (journal && !Array.isArray(journal.entries)) {
        journal.entries = [];
    }
    return journal;
}

/* Куда встать новой записи с датой date: после всех записей с датой
 * не больше её - журнал остаётся хронологическим, как на сайте. */
function entryInsertIndex(entries, date) {
    let i = entries.length;
    while (i > 0 && String(entries[i - 1].date || "") > date) {
        i--;
    }
    return i;
}

/* Встречался ли уже такой регион (без учёта регистра) - чтобы
 * предупредить о возможной опечатке в названии. */
function regionKnown(logsData, region) {
    const needle = region.trim().toLowerCase();
    return logsData.logs.some((log) =>
        (Array.isArray(log.entries) ? log.entries : []).some(
            (e) => typeof e.region === "string" && e.region.trim().toLowerCase() === needle
        )
    );
}

/* Текущий статус по регионам - та же логика, что на странице
 * "Поселение" (logCurrentStatus в settlement.js): для каждого
 * региона берётся последняя запись в файле, список сортируется
 * по датам от свежих к старым. */
function currentStatus(entries) {
    const latest = new Map();
    for (const entry of entries) {
        if (entry.region) {
            latest.set(entry.region, entry);
        }
    }
    return Array.from(latest.entries())
        .sort((a, b) => String(b[1].date || "").localeCompare(String(a[1].date || "")));
}

/* Запись одной строкой для сообщений в Discord */
function entryLine(entry) {
    const bits = [];
    if (entry.region) bits.push(entry.region);
    if (entry.progress !== undefined) bits.push("**" + entry.progress + "**");
    if (entry.text) bits.push(entry.text);
    return bits.join(" — ") || "(пустая запись)";
}

/* Последние записи с номерами: 1 - самая свежая. Эти же номера
 * понимают !исправить и !удалить. */
function lastEntriesLines(journal, count) {
    const entries = journal.entries || [];
    return entries.slice(-count).reverse().map((e, i) =>
        (i + 1) + ". " + formatDateRu(e.date) + " · " + (e.author || "?") + " · " + entryLine(e)
    );
}

/* ---------------------------- ресурсы ----------------------------- */

const RESOURCE_ALIASES = {
    "материалы": "materials", "материал": "materials", "materials": "materials",
    "золото": "gold", "gold": "gold",
    "заслуги": "merit", "заслуга": "merit", "merit": "merit",
};
const RESOURCE_LABELS = { materials: "материалы", gold: "золото", merit: "заслуги" };

/* Разбор хвоста !ресурсы: пусто (показать), "материалы +500" и т.п.
 * Минус бывает типографским (при копировании с телефона) - приводим
 * к обычному дефису. */
function parseResourcesArgs(rest) {
    const tokens = rest.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) {
        return { info: true };
    }
    if (tokens.length !== 2) {
        return { error: "пример: !ресурсы материалы +500" };
    }
    const field = RESOURCE_ALIASES[tokens[0].toLowerCase()];
    if (!field) {
        return { error: "не знаю ресурс «" + tokens[0] + "» — есть материалы, золото и заслуги" };
    }
    const op = tokens[1].replace(/−/g, "-").replace(/＋/g, "+");
    const m = op.match(/^([+=-])\s*(\d+)$/);
    if (!m) {
        return { error: "не понял число «" + tokens[1] + "» — примеры: +500, -200, =10" };
    }
    return { field, op: m[1], value: Number(m[2]) };
}

/* -------------------------- постройки ----------------------------- */

/* Где лежит data/buildings.json: после рефакторинга - в папке data,
 * но на всякий случай признаём и старое место в корне репозитория. */
let buildingsPathCache = null;
function buildingsPath() {
    if (!buildingsPathCache) {
        buildingsPathCache = BUILDINGS_CANDIDATES.find((p) => fs.existsSync(p)) || BUILDINGS_CANDIDATES[0];
    }
    return buildingsPathCache;
}

/* Нормализованный вид имени для сравнения: регистр и "ё" не важны,
 * лишние пробелы схлопываются. */
function normRu(s) {
    return String(s || "").toLowerCase().replace(/ё/g, "е").replace(/\s+/g, " ").trim();
}

/* Слаг карточки - та же логика, что у страницы (cardSlug в
 * settlement.js). Двум постройкам нельзя давать имена с одним
 * слагом: ссылка открывала бы только первую карточку. */
function slugOf(name) {
    return String(name).toLowerCase()
        .replace(/[^a-zа-яё0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
}

/* Подписи статусов - как на странице. draft (черновик) страница
 * не показывает вовсе: это заготовки для копирования. */
const STATUS_RU = { built: "Построено", project: "Проект", draft: "Черновик" };

/* ГМ пишет статус русскими словами - понимаем и их, и ключи
 * из JSON (built / project / draft). */
function parseStatusWord(word) {
    const w = normRu(word).replace(/!+$/, "");
    if (["built", "построено", "построен", "построена", "готово", "готов", "возведено"].includes(w)) return "built";
    if (["project", "проект", "план", "планируется", "запланировано"].includes(w)) return "project";
    if (["draft", "черновик", "образец"].includes(w)) return "draft";
    return null;
}

/* Все постройки и их улучшения одним списком: команды ищут по
 * имени и то, и другое. Вызывать после buildingsIssue(). */
function allTargets(ctx) {
    const out = [];
    for (const b of ctx.buildings.buildings) {
        out.push({ kind: "building", building: b, name: b.name || "" });
        for (const up of b.upgrades || []) {
            out.push({ kind: "upgrade", building: b, upgrade: up, name: up.name || "" });
        }
    }
    return out;
}

function targetLabel(t) {
    return t.kind === "building"
        ? t.name
        : "улучшение «" + t.name + "» (у «" + (t.building.name || "?") + "»)";
}

/* Поиск по имени: точное совпадение, потом уникальное начало
 * названия. { target } | { ambiguous: [подписи] } | null. */
function matchTarget(ctx, query) {
    const q = normRu(query);
    if (!q) return null;
    const targets = allTargets(ctx);
    const exact = targets.filter((t) => normRu(t.name) === q);
    if (exact.length === 1) return { target: exact[0] };
    if (exact.length > 1) return { ambiguous: exact.map(targetLabel) };
    const prefix = targets.filter((t) => normRu(t.name).startsWith(q));
    if (prefix.length === 1) return { target: prefix[0] };
    if (prefix.length > 1) return { ambiguous: prefix.map(targetLabel) };
    return null;
}

/* Только постройки (для "в какую постройку добавить улучшение") */
function matchBuilding(ctx, query) {
    const q = normRu(query);
    const list = ctx.buildings.buildings;
    const exact = list.filter((b) => normRu(b.name) === q);
    if (exact.length === 1) return { building: exact[0] };
    if (exact.length > 1) return { ambiguous: exact.map((b) => b.name) };
    const prefix = list.filter((b) => normRu(b.name).startsWith(q));
    if (prefix.length === 1) return { building: prefix[0] };
    if (prefix.length > 1) return { ambiguous: prefix.map((b) => b.name) };
    return null;
}

/* Отделяет имя постройки от хвоста команды. Имена бывают
 * многословные ("Бар Тёплого ветра"), а после имени в командах
 * !эффекты/!картинка/!открывает ещё что-то есть (заголовок
 * таблицы, "справка", название галереи). Перебираем разрезы от
 * самого длинного имени к короткому: первый, где имя находится
 * однозначно, и есть правильный. Вернёт { target, tail } либо
 * { target: null, ambiguous, tail } - что нашлось вместо него. */
function splitTargetTail(ctx, rest) {
    const tokens = String(rest).split(/\s+/).filter(Boolean);
    /* Сначала пробуем всю строку как имя: хвоста может не быть
     * вовсе ("!картинка Конюшни" - это баннер, а не "не понял") */
    const whole = matchTarget(ctx, tokens.join(" "));
    if (whole && whole.target) {
        return { target: whole.target, tail: "" };
    }
    let ambiguous = (whole && whole.ambiguous) || null;
    for (let i = tokens.length - 1; i >= 1; i--) {
        const found = matchTarget(ctx, tokens.slice(0, i).join(" "));
        if (found && found.target) {
            return { target: found.target, tail: tokens.slice(i).join(" ") };
        }
        if (found && found.ambiguous && !ambiguous) {
            ambiguous = found.ambiguous;
        }
    }
    return { target: null, tail: tokens.join(" "), ambiguous };
}

/* Заголовок таблицы эффектов. Короткие слова "активные" и
 * "пассивные" разворачиваются в полные подписи, как на сайте;
 * остальное - свободный заголовок ("Добыча", "Особые услуги"...).
 * Кавычки вокруг своего заголовка снимаем. */
const EFFECTS_CAPTION_ALIAS = {
    "активные": "Активные эффекты", "активный": "Активные эффекты",
    "активные эффекты": "Активные эффекты", "активный эффект": "Активные эффекты",
    "active": "Активные эффекты",
    "пассивные": "Пассивные эффекты", "пассивный": "Пассивные эффекты",
    "пассивные эффекты": "Пассивные эффекты", "пассивный эффект": "Пассивные эффекты",
    "passive": "Пассивные эффекты",
};

function parseEffectsCaption(word) {
    const w = normRu(word);
    if (EFFECTS_CAPTION_ALIAS[w]) return EFFECTS_CAPTION_ALIAS[w];
    const quoted = String(word).trim().match(/^[«"'](.+)[»"']$/);
    return (quoted ? quoted[1] : String(word)).trim();
}

/* Обратное превращение для показа: заголовок из JSON превращаем
 * в слово для команды, чтобы ответ бота можно было скопировать,
 * поправить и отправить обратно. */
function captionShort(caption) {
    const w = normRu(caption);
    if (w === "активные эффекты") return "активные";
    if (w === "пассивные эффекты") return "пассивные";
    return String(caption || "").trim();
}

/* Заголовок таблицы для показа в команде: короткое слово (активные /
 * пассивные), если оно превращается обратно в тот же заголовок, -
 * иначе заголовок в кавычках. "Активный эффект" без кавычек бот
 * развернул бы во "Активные эффекты" и не нашёл бы такую таблицу.
 * Так выданный бот текст можно скопировать и отправить обратно. */
function captionForCommand(caption) {
    const cap = String(caption || "").trim() || "эффекты";
    const short = captionShort(cap);
    return normRu(parseEffectsCaption(short)) === normRu(cap) ? short : "«" + cap + "»";
}

/* Разбор строк таблицы эффектов (всё после строки команды):
 * первая непустая строка - колонки, остальные - строки данных.
 * Ячейки разделяются вертикальной чертой "|". Страница требует,
 * чтобы в каждой строке было ровно столько ячеек, сколько
 * колонок, - проверяем сразу и объясняем, где не сошлось.
 * lineOffset - сколько строк сообщения стоит перед таблицей (в
 * карточке постройки таблица не сразу после команды), чтобы совет
 * называл настоящую строку.
 * Возвращает { columns, rows } либо { error }. */
function parseEffectsTableLines(lines, lineOffset) {
    const offset = lineOffset || 0;
    const rows = [];
    let columns = null;
    let lineNo = 0;
    for (const raw of lines) {
        lineNo++;
        const line = String(raw).replace(/\r/g, "").trim();
        if (!line) continue;
        const cells = line.split("|").map((c) => c.trim());
        if (columns === null) {
            columns = cells;
            if (columns.some((c) => c === "")) {
                return { error: "в строке с колонками есть пустая ячейка - проверь разделители |" };
            }
        } else if (cells.length !== columns.length) {
            return {
                error: "строка " + (lineNo + offset) + " сообщения: " + cells.length + " " +
                    plural(cells.length, "ячейка", "ячейки", "ячеек") + " вместо " + columns.length +
                    " (колонок в шапке). Проверь количество «|» в строке",
            };
        } else {
            rows.push(cells);
        }
    }
    if (columns === null) {
        return { error: "после команды нужны строки таблицы: сначала колонки, потом данные - пример в !помощь" };
    }
    if (rows.length === 0) {
        return { error: "в таблице нет строк с данными - первая строка это колонки, дальше сами данные" };
    }
    return { columns, rows };
}

/* Таблицы эффектов постройки одним списком: в buildings.json
 * эффекты бывают и одной таблицей-объектом, и массивом - бот
 * всегда пишет массивом, но читать обязан оба варианта */
function effectsListOf(building) {
    return Array.isArray(building.effects)
        ? building.effects
        : (building.effects ? [building.effects] : []);
}

/* Поля формы для "!постройка/!улучшение новая|изменить": каждая
 * строка - "поле: значение", поле - по-русски или ключом из JSON. */
const FIELD_ALIASES = {
    "название": ["название", "имя", "name", "title"],
    "статус": ["статус", "состояние", "status"],
    "картинка": ["картинка", "изображение", "image", "img", "фото", "баннер"],
    "описание": ["описание", "description", "инфо"],
    "материалы": ["материалы", "материал", "materials"],
    "золото": ["золото", "gold"],
    "заслуги": ["заслуги", "заслуга", "merit"],
    "персонал": ["персонал", "штат", "staff", "люди"],
    "параметры": ["параметры", "параметр", "бонусы", "params"],
    "заметки": ["заметки", "заметка", "notes"],
    "требует": ["требует", "требования", "требуются", "зависимости"],
    "требует параметры": ["требует параметры", "требует параметр",
        "требует-параметры", "требует-параметр", "требуются параметры",
        "требуются параметр"],
    "договор": ["договор", "договоры", "контракт", "контракты", "contracts"],
    "доп. условия": ["доп. условия", "доп условия", "доп.условия", "доп-условия", "допусловия", "условия", "прочее", "other"],
    "замещает": ["замещает", "заменяет", "замещение", "уровень", "paramsreplace"],
};
const FIELD_KEYS_RU = "название, статус, картинка, описание, материалы, золото, заслуги, персонал, параметры, заметки, требует, требует параметры, договор, доп. условия, замещает";
const FIELD_BY_ALIAS = {};
for (const [key, aliases] of Object.entries(FIELD_ALIASES)) {
    FIELD_BY_ALIAS[normRu(key)] = key;
    for (const a of aliases) FIELD_BY_ALIAS[normRu(a)] = key;
}

/* Поля формы "!открывает добавить": те же, что у построек, плюс
 * "тип" (Вариант обучения, Зачарование, Решение, Снаряжение...).
 * Остальные поля построек (статус, картинка, требования...) для
 * "Открывает" смысла не имеют - команда их честно отклонит */
const UNLOCK_FIELD_ALIASES = Object.assign({}, FIELD_ALIASES, {
    "тип": ["тип", "вид", "категория", "label"],
});
const UNLOCK_FIELD_BY_ALIAS = {};
for (const [key, aliases] of Object.entries(UNLOCK_FIELD_ALIASES)) {
    UNLOCK_FIELD_BY_ALIAS[normRu(key)] = key;
    for (const a of aliases) UNLOCK_FIELD_BY_ALIAS[normRu(a)] = key;
}
const UNLOCK_ALLOWED_KEYS = ["тип", "название", "материалы", "золото", "заслуги", "заметки"];

/* Строки формы (всё после первой строки команды). Возвращает
 * { fields: {поле: значение}, unknown: [строки] } либо { error }.
 * byAlias - какая карта полей (у построек и у "Открывает" они разные). */
function parseFormLines(lines, byAlias) {
    const map = byAlias || FIELD_BY_ALIAS;
    const fields = {};
    const unknown = [];
    for (const raw of lines) {
        const line = String(raw).replace(/\r/g, "").trim();
        if (!line) continue;
        const m = line.match(/^([^:]{1,40}?)\s*:\s*(.*)$/);
        const key = m ? map[normRu(m[1])] : null;
        if (!key) {
            unknown.push(line);
            continue;
        }
        if (fields[key] !== undefined) {
            return { error: "поле «" + m[1].trim() + "» указано дважды — оставь одно значение" };
        }
        fields[key] = m[2].trim();
    }
    return { fields, unknown };
}

/* "нет", "без", прочее отсутствие значения в поле формы */
function isNoWord(value) {
    return ["нет", "нету", "без", "none", "-", "—"].includes(normRu(value));
}

/* Делит значение поля-списка по разделителю. Разделитель можно
 * экранировать обратной косой чертой ("\;" - точка с запятой внутри
 * одной заметки): так карточку печатает сам бот (см.
 * escapeListValue), и она копируется обратно без потерь.
 * Пустые куски отбрасываются. */
function splitList(value, sep) {
    const s = String(value);
    const out = [];
    let cur = "";
    for (let i = 0; i < s.length; i++) {
        if (s[i] === "\\" && s[i + 1] === sep) {
            cur += sep;
            i++;
        } else if (s[i] === sep) {
            out.push(cur);
            cur = "";
        } else {
            cur += s[i];
        }
    }
    out.push(cur);
    return out.map((x) => x.trim()).filter(Boolean);
}

/* Обратное превращение для карточки: точка с запятой внутри одной
 * заметки экранируется, чтобы при обратной отправке заметка не
 * распалась на две */
function escapeListValue(value) {
    return String(value).replace(/;/g, "\\;");
}

/* Да/нет из поля формы ("замещает: да"). Всё прочее - null */
function parseYesNo(value) {
    const w = normRu(value);
    if (["да", "yes", "true", "верно"].includes(w)) return true;
    if (["нет", "no", "false", "не"].includes(w)) return false;
    return null;
}

/* Число из значения формы: "3000", "3 000", "1.5". Не число - null. */
function parseFormNumber(value) {
    const cleaned = String(value).replace(/\s+/g, "").replace(",", ".");
    if (!/^-?\d+(\.\d+)?$/.test(cleaned)) return null;
    return Number(cleaned);
}

function numberErrorText(field, value) {
    return field + ": не понял число «" + value + "» — пример: 3000 (можно с пробелами: 3 000)";
}

/* Параметры лагеря: "Военное дело +1, Торговля +1" → массив
 * [{ name, bonus }], как в buildings.json (bonus - число!). */
function parseParamsValue(value) {
    const out = [];
    for (const chunk of String(value).split(",")) {
        const part = chunk.trim();
        if (!part) continue;
        const m = part.match(/^(.+?)\s*([+-]?\d+)$/);
        if (!m) {
            return { error: "не понял параметр «" + part + "» — пример: параметры: Военное дело +1, Торговля +1" };
        }
        out.push({ name: m[1].trim(), bonus: Number(m[2]) });
    }
    if (out.length === 0) {
        return { error: "пусто — пример: параметры: Военное дело +1, Торговля +1" };
    }
    return { params: out };
}

function paramsLine(params) {
    if (!Array.isArray(params) || params.length === 0) return "";
    return params.map((p) => p.name + " " + (p.bonus >= 0 ? "+" : "") + p.bonus).join(", ");
}

/* Требования-параметры: "Достаток 3, Военное дело 2" ->
 * [{ name, min }] для requirements.params. Порог - просто число
 * (сайт сравнит его с живой суммой лагеря и напишет "0 из 3"). */
function parseReqParamsValue(value) {
    const out = [];
    for (const chunk of String(value).split(",")) {
        const part = chunk.trim();
        if (!part) continue;
        const m = part.match(/^(.+?)\s*(?:>=|≥)?\s*(\d+)$/);
        if (!m) {
            return { error: "не понял параметр «" + part + "» — пример: требует параметры: Достаток 3, Военное дело 2" };
        }
        const min = Number(m[2]);
        if (min < 0) {
            return { error: "порог параметра не бывает отрицательным" };
        }
        out.push({ name: m[1].trim(), min });
    }
    if (out.length === 0) {
        return { error: "пусто — пример: требует параметры: Достаток 3, Военное дело 2" };
    }
    return { params: out };
}

/* Реестр "Параметры лагеря" живёт в settlement.html (data-param).
 * Читаем его, чтобы поймать опечатку в имени параметра: параметра
 * нет в списке - бонус не отразится в сводке на странице. */
function knownCampParams() {
    const set = new Set();
    try {
        const html = fs.readFileSync("settlement.html", "utf8");
        for (const m of html.matchAll(/data-param="([^"]+)"/g)) {
            set.add(m[1]);
        }
    } catch {
        /* settlement.html рядом нет - проверка имён просто не сработает */
    }
    return set;
}

function paramWarning(name, warnings) {
    const known = knownCampParams();
    if (known.size > 0 && !known.has(name)) {
        warnings.push("параметра «" + name + "» нет в списке «Параметры лагеря» на странице — проверь написание, иначе бонус не попадёт в сводку");
    }
}

/* Картинка: локальный путь обязан существовать в репозитории,
 * иначе карточка покажет сломанное изображение. Внешние адреса
 * (https://...) проверить нельзя - пропускаем. */
function checkImagePath(value) {
    const v = String(value).trim();
    return /^https?:\/\//i.test(v) ? true : fs.existsSync(v);
}

/* !статус Название | статус - разделителем может быть | или :,
 * берём последний из них в строке. */
function splitStatusArg(rest) {
    let cut = -1;
    for (const sep of ["|", ":"]) {
        const i = rest.lastIndexOf(sep);
        if (i > cut) cut = i;
    }
    if (cut === -1) {
        return { error: "нужен разделитель — пример: !статус Конюшни | построено" };
    }
    return { name: rest.slice(0, cut).trim(), word: rest.slice(cut + 1).trim() };
}

/* Смена статуса с правилами страницы: улучшение не строится раньше
 * постройки; постройку нельзя "разобрать", пока у неё есть
 * построенные улучшения. Возвращает текст проблемы или null. */
function statusChangeProblem(target, next) {
    if (target.kind === "upgrade") {
        if (next === "draft") {
            return "у улучшений черновиков не бывает — только построено или проект";
        }
        if (next === "built" && target.building.status !== "built") {
            return "улучшение не может быть построено раньше самой постройки «" +
                target.building.name + "» — сначала переведи её: !статус " +
                target.building.name + " | построено";
        }
        return null;
    }
    const builtUps = (target.building.upgrades || []).filter((u) => u.status === "built");
    if (next !== "built" && builtUps.length > 0) {
        return "у «" + target.building.name + "» есть построенные улучшения (" +
            builtUps.map((u) => u.name).join(", ") +
            ") — сначала переведи их в проекты или удали";
    }
    return null;
}

/* Общая проверка "можно ли работать с постройками": текст ошибки
 * или null. */
function buildingsIssue(ctx) {
    if (!ctx.buildings) {
        return ctx.buildingsError
            ? "не смог прочитать " + ctx.bPath + " (" + ctx.buildingsError + ") — файл правили руками? Нужен владелец репозитория"
            : "не нашёл " + ctx.bPath + " — это часть сайта, позови владельца репозитория";
    }
    if (!Array.isArray(ctx.buildings.buildings)) {
        return "в " + ctx.bPath + " нет списка buildings — позови владельца репозитория";
    }
    return null;
}

/* Стоимость/персонал/требования/параметры/заметки из формы -
 * общий кусок для "!постройка новая" и "!улучшение новая".
 * Возвращает { patch, warnings } либо { error }. */
function buildFormExtras(fields, buildings, warnings) {
    const patch = {};
    const cost = {};
    let hasCost = false;
    for (const pair of [["материалы", "materials"], ["золото", "gold"], ["заслуги", "merit"]]) {
        if (fields[pair[0]] === undefined) continue;
        const n = parseFormNumber(fields[pair[0]]);
        if (n === null) return { error: numberErrorText(pair[0], fields[pair[0]]) };
        if (n < 0) return { error: pair[0] + ": отрицательное число нельзя" };
        cost[pair[1]] = n;
        hasCost = true;
    }
    if (hasCost) patch.cost = cost;

    const req = {};
    let hasReq = false;
    if (fields["персонал"] !== undefined) {
        const n = parseFormNumber(fields["персонал"]);
        if (n === null) return { error: numberErrorText("персонал", fields["персонал"]) };
        req.staff = n;
        hasReq = true;
    }
    if (fields["требует"] !== undefined) {
        const names = fields["требует"].split(",").map((s) => s.trim()).filter(Boolean);
        for (const other of names) {
            if (!buildings.some((b) => normRu(b.name) === normRu(other))) {
                warnings.push("постройки «" + other + "» пока нет в файле — если она появится позже, требование сойдётся");
            }
        }
        req.buildings = names;
        hasReq = true;
    }
    if (fields["требует параметры"] !== undefined && !isNoWord(fields["требует параметры"])) {
        const parsed = parseReqParamsValue(fields["требует параметры"]);
        if (parsed.error) return { error: parsed.error };
        for (const p of parsed.params) paramWarning(p.name, warnings);
        req.params = parsed.params;
        hasReq = true;
    }
    if (fields["договор"] !== undefined && !isNoWord(fields["договор"])) {
        req.contracts = fields["договор"].split(",").map((s) => s.trim()).filter(Boolean);
        hasReq = true;
    }
    if (fields["доп. условия"] !== undefined && !isNoWord(fields["доп. условия"])) {
        /* фразы бывают с запятыми - делим точкой с запятой */
        req.other = splitList(fields["доп. условия"], ";");
        hasReq = true;
    }
    if (hasReq) patch.requirements = req;

    if (fields["параметры"] !== undefined) {
        const parsed = parseParamsValue(fields["параметры"]);
        if (parsed.error) return { error: parsed.error };
        for (const p of parsed.params) paramWarning(p.name, warnings);
        patch.params = parsed.params;
    }

    if (fields["заметки"] !== undefined && fields["заметки"] !== "") {
        patch.notes = splitList(fields["заметки"], ";");
    }
    return { patch };
}

/* ------------------------------ git ------------------------------- */

function git(args) {
    return execFileSync("git", args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
    });
}

function gitOk(args) {
    try {
        git(args);
        return true;
    } catch {
        return false;
    }
}

/* Последний коммит бота с данными (для отмены). Пропускает
 * коммиты-маркеры, чужие коммиты и коммиты, уже отменённые
 * раньше (git пишет в теле revert-коммита "This reverts commit …"). */
function lastBotDataCommit(excludeShas) {
    const exclude = new Set(excludeShas || []);
    const out = git(["log", "-n", "80", "--format=%H%x09%s%x1f%b%x1e"]);
    const reverted = new Set();
    const commits = [];
    for (const record of out.split("\x1e")) {
        if (!record.trim()) continue;
        const [head, ...bodyParts] = record.split("\x1f");
        const [sha, subject] = head.trim().split("\t");
        commits.push({ sha, subject: (subject || "").trim() });
        const body = bodyParts.join("\x1f");
        for (const m of body.match(/This reverts commit ([0-9a-f]{7,40})\./g) || []) {
            reverted.add(m.replace("This reverts commit ", "").replace(/\.$/, ""));
        }
    }
    for (const c of commits) {
        if (c.subject.startsWith(BOT_COMMIT_TAG) &&
            !c.subject.startsWith(STATE_COMMIT_TAG) &&
            !reverted.has(c.sha) &&
            !exclude.has(c.sha)) {
            return c.sha;
        }
    }
    return null;
}

function pushWithRetry() {
    const push = ["push", "origin", "HEAD:" + BRANCH];
    if (gitOk(push)) return true;
    /* Не пушилось - возможно, в репозиторий успели закоммитить с
     * сайта. Подтягиваем и пробуем ещё раз. */
    if (gitOk(["pull", "--rebase", "--autostash", "origin", BRANCH]) && gitOk(push)) {
        return true;
    }
    return false;
}

/* ------------------------- картинки ------------------------------- */

/* Расширение файла из типа вложения (content_type), а если Discord
 * его не сказал - из имени файла. Не картинка вовсе - null. */
function imageExt(att) {
    const byType = {
        "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif",
        "image/webp": ".webp", "image/avif": ".avif",
    };
    const type = String(att.content_type || "").toLowerCase();
    if (byType[type]) return byType[type];
    if (type && !type.startsWith("image/")) return null;
    const m = String(att.filename || "").toLowerCase()
        .match(/\.(png|jpe?g|gif|webp|avif|bmp)$/);
    if (!m) return null;
    return m[1] === "jpeg" ? ".jpg" : "." + m[1];
}

/* Скачивает картинку-вложение и возвращает { buffer, ext }.
 * Ошибки - обычным Error с человеческим текстом: команда поймает
 * и покажет в Discord. Размер проверяем до скачивания. */
async function fetchImageAttachment(att) {
    if (att.content_type && !String(att.content_type).toLowerCase().startsWith("image/")) {
        throw new Error("вложение «" + (att.filename || "?") + "» не картинка (бот умеет только картинки)");
    }
    const ext = imageExt(att);
    if (!ext) {
        throw new Error("не понял формат файла «" + (att.filename || "?") + "» - пришли png, jpg, gif или webp");
    }
    if (att.size && att.size > MAX_IMAGE_BYTES) {
        throw new Error("картинка «" + (att.filename || "?") + "» весит " +
            Math.round(att.size / 1024 / 1024) + " МБ - это много для репозитория, сожми до 8 МБ");
    }
    const res = await fetch(att.url);
    if (!res.ok) {
        throw new Error("не смог скачать вложение с серверов Discord (HTTP " + res.status + ") - попробуй прислать ещё раз");
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length > MAX_IMAGE_BYTES) {
        throw new Error("картинка «" + (att.filename || "?") + "» весит " +
            Math.round(buffer.length / 1024 / 1024) + " МБ - сожми до 8 МБ");
    }
    return { buffer, ext };
}

/* Пишет скачанную картинку в репозиторий и запоминает путь:
 * коммит в конце смены заберёт её вместе с данными, а !отмена
 * внутри смены - уберёт с диска */
function placeImageFile(ctx, filePath, buffer) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, buffer);
    ctx.imageFiles.push(filePath);
    ctx.counts.images++;
}

/* Убирает последствия ещё не закоммиченных картинок этой смены:
 * новые файлы удаляет, перезаписанные - восстанавливает из git */
function discardImageFiles(ctx) {
    for (const p of ctx.imageFiles) {
        if (!gitOk(["checkout", "HEAD", "--", p])) {
            try {
                fs.rmSync(p);
            } catch {
                /* файла уже нет - не страшно */
            }
        }
    }
    ctx.imageFiles = [];
}

/* Путь баннера: img/settlement/<слаг постройки><расширение>.
 * Файл с таким именем уже бывает - перезаписываем, это и есть
 * "заменить картинку" */
function bannerImagePath(building, ext) {
    return IMAGES_DIR + "/" + slugOf(building.name) + ext;
}

/* Путь справочной картинки (листовка, свиток с услугами) */
function referenceImagePath(building, ext) {
    return IMAGES_DIR + "/" + slugOf(building.name) + "-справка" + ext;
}

/* Папка галереи постройки. Если галерея уже с картинками - кладём
 * новые рядом со старыми, чтобы всё было в одном месте; для новой
 * галереи - своя папка img/settlement/<слаг постройки> */
function galleryDir(building, gallery) {
    const images = (gallery && Array.isArray(gallery.images)) ? gallery.images : [];
    for (const im of images) {
        const src = typeof im === "string" ? im : (im && im.src);
        if (src) {
            const dir = path.dirname(String(src));
            if (dir && dir !== "." && dir !== "/") return dir;
        }
    }
    return IMAGES_DIR + "/" + slugOf(building.name);
}

/* Свободное имя для новой картинки галереи: 01.png, 02.png...
 * Существующие не трогаем, пропускаем занятые номера */
function nextGalleryPath(dir, ext) {
    let n = 1;
    while (n < 999) {
        const candidate = dir + "/" + String(n).padStart(2, "0") + ext;
        if (!fs.existsSync(candidate)) return candidate;
        n++;
    }
    return dir + "/" + Date.now() + ext;
}

/* --------------------------- Discord ------------------------------ */

let TOKEN = "";

async function api(path, options, attempt) {
    options = options || {};
    attempt = attempt || 1;
    const res = await fetch(API + path, {
        method: options.method || "GET",
        headers: {
            Authorization: "Bot " + TOKEN,
            ...(options.body ? { "Content-Type": "application/json" } : {}),
        },
        /* Тело запроса - сам текст сообщения. Однажды эту строку
         * забыли: Discord получал пустой запрос, отвечал "invalid
         * JSON" (код 50109), и бот ставил реакции, но не писал
         * ответы. Больше не забываем. */
        body: options.body,
    });
    if (res.status === 429 && attempt < 4) {
        const data = await res.json().catch(() => ({}));
        await sleep((data.retry_after || 1) * 1000);
        return api(path, options, attempt + 1);
    }
    if (!res.ok) {
        /* Discord объясняет отказ своими словами (например,
         * "Missing Permissions") - показываем их, иначе причину
         * угадать невозможно. */
        let detail = "";
        try {
            const data = await res.json();
            if (data && data.message) {
                detail = ": " + data.message + (data.code ? " (код " + data.code + ")" : "");
            }
        } catch {
            /* тело ответа не разобрать - покажем просто код статуса */
        }
        const err = new Error("Discord " + path + " ответил " + res.status + detail);
        err.status = res.status;
        throw err;
    }
    return res.status === 204 ? null : res.json();
}

const postMessage = (content) =>
    api("/channels/" + CHANNEL_ID + "/messages", {
        method: "POST",
        body: JSON.stringify({ content }),
    });

const addReaction = (messageId, emoji) =>
    api("/channels/" + CHANNEL_ID + "/messages/" + messageId +
        "/reactions/" + encodeURIComponent(emoji) + "/@me", {
        method: "PUT",
    });

/* Проверка "могу ли я писать в этот канал": отправляем заведомо
 * ПУСТОЕ сообщение. Discord пустые не принимает, поэтому в канале
 * ничего не появится, - но по причине отказа видно, выдано ли право:
 * "нет прав" (403) - писать нельзя, "пустое сообщение" (400) - можно. */
async function checkCanSpeak() {
    try {
        await postMessage("");
        return { ok: true };
    } catch (e) {
        if (e && e.status === 403) {
            return { ok: false, why: e.message };
        }
        /* Любой другой отказ (например, "пустое сообщение") означает,
         * что право писать у бота есть. */
        return { ok: true };
    }
}

/* ------------------ статус "В сети" на время смены ----------------- */

/* Бот не держит с Discord постоянного подключения, поэтому в списке
 * участников он всегда выглядит "не в сети" - работе это не мешает.
 * Чтобы смену было видно глазом, на время работы скрипт открывает с
 * Discord живое соединение (то самое, через которое обычные боты
 * сидят в сети) и помечает бота "В сети". Когда смена заканчивается,
 * соединение закрывается, и бот снова "не в сети" - так задумано.
 *
 * Это украшение: не включилось - пишем строчку в журнал и работаем
 * дальше, на команды и ответы это не влияет никак. */
async function openPresence() {
    const closer = {
        ws: null, hb: null, giveUp: null, hardStop: null,
        stopTimers() {
            for (const t of [this.hb, this.giveUp, this.hardStop]) {
                if (t) { clearInterval(t); clearTimeout(t); }
            }
            this.hb = this.giveUp = this.hardStop = null;
        },
    };
    if (typeof WebSocket === "undefined") {
        console.log("  (показ статуса «В сети» не поддерживается) — не страшно");
        return closer;
    }
    try {
        const gate = await api("/gateway/bot");
        if (!gate || !gate.url) return closer;

        const url = new URL(gate.url);
        url.searchParams.set("v", "10");
        url.searchParams.set("encoding", "json");

        const ws = new WebSocket(url.toString());
        closer.ws = ws;
        let seq = null;

        ws.addEventListener("error", () => {
            /* соединиться не вышло - смена продолжается без индикатора */
        });
        ws.addEventListener("close", () => closer.stopTimers());
        ws.addEventListener("message", (ev) => {
            try {
                const packet = JSON.parse(ev.data);
                if (packet.s) seq = packet.s;
                if (packet.op === 10) {
                    /* HELLO: пока соединение живо, раз в interval
                     * отправляем "сердцебиение" - иначе Discord
                     * посчитает бота уснувшим. */
                    const interval = (packet.d && packet.d.heartbeat_interval) || 30000;
                    closer.hb = setInterval(() => {
                        try {
                            ws.send(JSON.stringify({ op: 1, d: seq }));
                        } catch { /* уже закрыто - не страшно */ }
                    }, interval);
                    ws.send(JSON.stringify({
                        op: 2, /* IDENTIFY: входим и сразу показываемся "В сети" */
                        d: {
                            token: TOKEN,
                            intents: 0, /* события нам не нужны, только статус */
                            properties: { os: "linux", browser: "journal-bot", device: "journal-bot" },
                            presence: {
                                status: "online",
                                activities: [{ type: 3, name: "канал команд" }],
                                since: null,
                                afk: false,
                            },
                        },
                    }));
                }
                if (packet.op === 0 && packet.t === "READY") {
                    if (closer.giveUp) { clearTimeout(closer.giveUp); closer.giveUp = null; }
                    console.log("Статус: бот «В сети» на время смены.");
                }
            } catch { /* непонятный пакет - пропускаем */ }
        });

        /* Не подключилось за 8 секунд - сдаёмся без последствий. */
        closer.giveUp = setTimeout(() => {
            try { ws.close(); } catch { /* уже закрыто - не страшно */ }
        }, 8000);
        /* Страховка: при любых обстоятельствах не держим соединение
         * дольше 10 минут (смена и так короче). */
        closer.hardStop = setTimeout(() => {
            try { ws.close(); } catch { /* уже закрыто - не страшно */ }
        }, 10 * 60 * 1000);
    } catch (e) {
        console.log("  (показ статуса «В сети» не включился: " + e.message + ") — не страшно");
    }
    return closer;
}

/* Конец смены: аккуратно закрываем соединение, бот снова "не в сети". */
function closePresence(closer) {
    if (!closer) return;
    closer.stopTimers();
    if (closer.ws) {
        try {
            closer.ws.close(1000, "смена окончена");
        } catch { /* уже закрыто - не страшно */ }
    }
}

/* Имя автора команды: сначала ник на сервере, потом глобальное
 * имя, потом логин. Кешируется на время запуска. */
const nickCache = new Map();
async function authorName(message, guildId) {
    if (nickCache.has(message.author.id)) {
        return nickCache.get(message.author.id);
    }
    let name = message.author.global_name || message.author.username || "неизвестный";
    if (guildId) {
        try {
            const member = await api("/guilds/" + guildId + "/members/" + message.author.id);
            if (member && member.nick) name = member.nick;
        } catch {
            /* не критично: останется глобальное имя */
        }
    }
    nickCache.set(message.author.id, name);
    return name;
}

/* Все сообщения канала новее afterId, в хронологическом порядке.
 * Без afterId (первый запуск) - последние 100 сообщений канала. */
async function fetchNewMessages(afterId) {
    const all = [];
    let cursor = afterId || null;
    for (let round = 0; round < 20; round++) {
        const query = new URLSearchParams({ limit: "100" });
        if (cursor) query.set("after", cursor);
        const batch = await api("/channels/" + CHANNEL_ID + "/messages?" + query.toString());
        if (!Array.isArray(batch) || batch.length === 0) break;
        all.push(...batch);
        if (all.length >= MAX_MESSAGES_PER_SHIFT) break;
        if (batch.length < 100) break;
        cursor = batch[batch.length - 1].id; /* самая старая в партии */
    }
    return all.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
}

/* -------------------------- ядро смены ---------------------------- */

/* Состояние одного запуска: загруженные данные, их исходные копии
 * (для отката изменений этого же запуска) и счётчики. */
function createCtx() {
    const logsRaw = fs.readFileSync(LOGS_PATH, "utf8");
    const resRaw = fs.readFileSync(RESOURCES_PATH, "utf8");

    /* Постройки не критичны для журнала: не читаются (файла нет или
     * в нём сломан JSON) - команды построек честно откажутся, а
     * записи журнала и склад продолжат работать. */
    const bPath = buildingsPath();
    let buildings = null;
    let buildingsError = null;
    let bTail = false;
    if (fs.existsSync(bPath)) {
        try {
            const bRaw = fs.readFileSync(bPath, "utf8");
            buildings = JSON.parse(bRaw);
            bTail = bRaw.endsWith("\n");
        } catch (e) {
            buildingsError = e.message;
        }
    }

    return {
        logs: JSON.parse(logsRaw),
        resources: JSON.parse(resRaw),
        buildings,
        buildingsError,
        bPath,
        pristine: {
            logs: JSON.parse(logsRaw),
            resources: JSON.parse(resRaw),
            buildings: buildings === null ? null : structuredClone(buildings),
        },
        tails: {
            [LOGS_PATH]: logsRaw.endsWith("\n"),
            [RESOURCES_PATH]: resRaw.endsWith("\n"),
            [bPath]: bTail,
        },
        logsDirty: false,
        resDirty: false,
        buildingsDirty: false,
        /* Картинки, скачанные вложениями за эту смену: попадут
         * в тот же коммит, что и данные; !отмена внутри смены
         * их уберёт с диска */
        imageFiles: [],
        changes: [],
        counts: { added: 0, edited: 0, deleted: 0, resources: 0, buildings: 0, images: 0 },
        undoInShift: 0,
        pendingReverts: [],
        lastId: null,
    };
}

function saveLogs(ctx) {
    writeJson(LOGS_PATH, ctx.logs, ctx.tails[LOGS_PATH]);
    ctx.logsDirty = true;
}

function saveResources(ctx) {
    writeJson(RESOURCES_PATH, ctx.resources, ctx.tails[RESOURCES_PATH]);
    ctx.resDirty = true;
}

/* Черновики - всегда в конце списка: новая постройка встаёт перед
 * образцом, а не после него. Порядок остальных не меняется */
function draftsLast(list) {
    const drafts = [];
    const rest = [];
    for (const b of Array.isArray(list) ? list : []) {
        (b && b.status === "draft" ? drafts : rest).push(b);
    }
    return rest.concat(drafts);
}

function saveBuildings(ctx) {
    ctx.buildings.buildings = draftsLast(ctx.buildings.buildings);
    writeJson(ctx.bPath, ctx.buildings, ctx.tails[ctx.bPath]);
    ctx.buildingsDirty = true;
}

/* io - вся внешняя связь смены (Discord и итоговый git push),
 * подменяется заглушками в режиме --test:
 *   { botUserId, reply(content), react(id, emoji), authorName(msg), gitPush() }
 */
/* Ответы, которые не удалось отправить: если такие есть, в конце
 * запуска бот громко сообщает причину (и запуск в Actions
 * становится красным), а не молчит. */
let replyFailures = [];

async function safeReply(io, content) {
    try {
        await io.reply(content);
    } catch (e) {
        replyFailures.push(e.message);
        console.log("  (не удалось ответить в Discord: " + e.message + ")");
    }
}

async function safeReact(io, messageId, emoji) {
    try {
        await io.react(messageId, emoji);
    } catch {
        /* реакция - украшение, ошибку не поднимаем */
    }
}

/* Длинные ответы (список построек, перечисление имён) Discord не
 * принимает целиком - режем по строкам на куски до 1900 знаков. */
async function safeReplyChunked(io, content) {
    const text = String(content);
    if (text.length <= 1900) {
        await safeReply(io, text);
        return;
    }
    let rest = text;
    while (rest.length > 1900) {
        let cut = rest.lastIndexOf("\n", 1900);
        if (cut < 800) cut = 1900;
        await safeReply(io, rest.slice(0, cut));
        rest = rest.slice(cut).replace(/^\n+/, "");
    }
    if (rest) await safeReply(io, rest);
}

async function commandError(io, message, text) {
    await safeReact(io, message.id, "❌");
    await safeReplyChunked(io, text);
}

const HELP_TEXT = [
    "**Команды бота** (выполняются примерно раз в 15 минут; кнопка Run workflow на вкладке Actions — сразу):",
    "",
    "**Журнал разведки:**",
    "!журнал — сводка по регионам",
    "!записи 5 — последние записи (номер 1 — самая свежая)",
    "!запись [дата] Регион X/Y — пример: !запись Луга грёз 7/15",
    "с комментарием: !запись Луга грёз 7/15 | нашли руины",
    "!заметка [дата] текст — запись без региона",
    "!исправить 3 8/15 — поменять запись 3",
    "!удалить 3 — удалить запись 3",
    "",
    "**Склад:**",
    "!ресурсы — склад аванпоста",
    "!ресурсы материалы +500 — изменить (материалы / золото / заслуги; +, - или =)",
    "",
    "**Постройки — карточкой (одно сообщение = всё о постройке):**",
    "!шаблон — пустой образец карточки",
    "!карточка Конюшни — карточка постройки: скопируй, поправь и отправь обратно",
    "!постройка Название + строки — создать постройку (такой нет) или поменять (есть): изменится только написанное",
    "в карточке: общие строки (статус, описание, материалы, золото, заслуги, персонал, параметры, требует, требует параметры, договор, доп. условия, заметки),",
    "разделы: «эффекты: заголовок» (дальше колонки и строки через |), «открывает: тип | название | цена | заметки», «улучшение: Название» (и его строки),",
    "внутри блока улучшения свои «эффекты: заголовок» - таблица уровня; таблицы самой постройки пиши до блоков улучшений",
    "строка «удалить» внутри раздела убирает таблицу, элемент «Открывает» или улучшение",
    "картинки — вложением к сообщению: первая станет баннером, остальные уйдут в галерею",
    "!постройки — список построек и улучшений",
    "!статус Конюшни | построено — быстрый статус (построено / проект / черновик)",
    "!постройка удалить Конюшни",
    "!отмена — отменить последнее изменение бота",
    "",
    "**Картинки по отдельности:**",
    "!картинка Конюшни — баннер карточки (вложение = картинка)",
    "!картинка Конюшни справка Подпись — справочная картинка",
    "!картинка Конюшни галерея Название — добавить в галерею (можно несколько файлов сразу)",
    "!картинка Конюшни — без вложения покажет, какие картинки уже есть",
    "!картинка Конюшни убрать баннер / справка / галерея Название 3",
    "",
    "**Прежние команды тоже работают:**",
    "!постройка новая / изменить Название + поля с новых строк (перенос строки — Shift+Enter)",
    "!улучшение новая / изменить / удалить Название",
    "!эффекты добавить Название активные + строки таблицы; !эффекты удалить Название активные (Название - постройка или её улучшение)",
    "!открывает добавить Название + поля; !открывает удалить Название Элемент",
    "",
    "Ошибся в команде — просто удали своё сообщение, пока бот не отработал: удалённые команды не выполняются.",
].join("\n");

function journalStatusText(ctx) {
    const journal = defaultJournal(ctx);
    if (!journal) {
        return "В " + LOGS_PATH + " нет ни одного журнала — добавить записи не получится.";
    }
    const entries = journal.entries || [];
    const lines = ["**" + (journal.name || "Журнал") + "** — записей: " + entries.length, ""];

    const status = currentStatus(entries);
    if (status.length > 0) {
        lines.push("Текущий статус:");
        for (const [region, entry] of status.slice(0, 20)) {
            lines.push("• " + region + " — " +
                (entry.progress !== undefined ? entry.progress : (entry.text || "запись без прогресса")));
        }
        lines.push("");
    }

    lines.push("Последние записи (эти номера понимают !исправить и !удалить):");
    for (const line of lastEntriesLines(journal, 3)) {
        lines.push(line);
    }
    return lines.join("\n");
}

/* Главный цикл: сообщения по одному, в хронологическом порядке.
 * Отметка lastId двигается по каждому сообщению, даже не-команде. */
async function handleMessages(ctx, io, messages) {
    for (const m of messages) {
        ctx.lastId = m.id;
        if (!m.author || m.author.bot || m.webhook_id) continue;
        if (io.botUserId && m.author.id === io.botUserId) continue;

        const content = String(m.content || "").trim();
        if (!content.startsWith(PREFIX)) continue;

        try {
            await handleCommand(ctx, io, m, content.slice(PREFIX.length).trim());
        } catch (e) {
            await safeReact(io, m.id, "❌");
            await safeReply(io, "⚠️ Команда не удалась: " + e.message);
        }
    }
}

async function handleCommand(ctx, io, message, text) {
    const lines = String(text).split("\n").map((l) => l.replace(/\r/g, "").trim());
    const firstLine = lines[0] || "";
    const formLines = lines.slice(1);
    const hasForm = formLines.some((l) => l !== "");

    const name = (firstLine.split(/\s+/)[0] || "").toLowerCase();
    const rest = firstLine.slice(name.length).trim();

    /* Многострочные "формы" понимают !постройка/!улучшение (поля
     * построчно), !эффекты (строки таблицы) и !открывает (поля
     * элемента "Открывает"). У остальных команд перенос строки -
     * ошибка, и мы говорим об этом сразу. */
    const owner = ["постройка", "улучшение", "эффекты", "эффект", "открывает"].includes(name) ? name : null;
    const sub = owner ? (rest.split(/\s+/)[0] || "").toLowerCase() : "";
    const isFormCommand = !!owner &&
        ["новая", "новую", "новый", "добавить", "добавь",
            "изменить", "поменять", "обновить", "обнови", "поправить"].includes(sub);

    /* "!постройка Название" + строки - карточка постройки; подкоманды
     * (новая, изменить, удалить...) карточкой не считаются. Название,
     * которое начинается со слова подкоманды ("Новая застава"), всё
     * же считаем названием: раз постройка есть, её карточку должно
     * быть можно отправить обратно как есть */
    const wholeIsBuilding = name === "постройка" && !!rest && !!ctx.buildings &&
        Array.isArray(ctx.buildings.buildings) &&
        ctx.buildings.buildings.some((b) => normRu(b.name) === normRu(rest));
    const isCard = name === "постройка" && (wholeIsBuilding || !BUILDING_SUBCOMMANDS.includes(sub));

    if (hasForm && !isFormCommand && !isCard) {
        await commandError(io, message,
            "команда должна быть одной строкой, без переносов (поля и таблицы с новых строк понимают !постройка, !улучшение, !эффекты и !открывает)");
        return;
    }

    switch (name) {
        case "помощь":
        case "help":
        case "команды":
            await safeReact(io, message.id, "✅");
            await safeReplyChunked(io, HELP_TEXT);
            return;

        case "журнал":
        case "журналы":
            await safeReact(io, message.id, "✅");
            await safeReply(io, journalStatusText(ctx));
            return;

        case "записи":
            return listEntriesCommand(ctx, io, message, rest);

        case "запись":
            return addEntryCommand(ctx, io, message, rest);

        case "заметка":
            return addNoteCommand(ctx, io, message, rest);

        case "исправить":
            return editEntryCommand(ctx, io, message, rest);

        case "удалить":
            return deleteEntryCommand(ctx, io, message, rest);

        case "ресурсы":
            return resourcesCommand(ctx, io, message, rest);

        case "постройки":
            return buildingsListCommand(ctx, io, message);

        case "постройка":
        case "улучшение": {
            const subRest = rest.slice(sub.length).trim();
            if (!wholeIsBuilding && ["новая", "новую", "новый", "добавить", "добавь"].includes(sub)) {
                return name === "улучшение"
                    ? upgradeNewCommand(ctx, io, message, subRest, formLines)
                    : buildingNewCommand(ctx, io, message, subRest, formLines);
            }
            if (!wholeIsBuilding && ["изменить", "поменять", "обновить", "обнови", "поправить"].includes(sub)) {
                return targetEditCommand(ctx, io, message, subRest, formLines);
            }
            if (["удалить", "снести", "убрать", "убери"].includes(sub) && !wholeIsBuilding) {
                return targetDeleteCommand(ctx, io, message, subRest);
            }
            if (isCard) {
                return cardCommand(ctx, io, message, rest, formLines);
            }
            await commandError(io, message,
                "примеры: !улучшение новая Система укреплений (потом поля с новых строк), !улучшение изменить Шпиль, !улучшение удалить Шпиль. Постройка целиком - карточкой: !шаблон покажет образец");
            return;
        }

        case "шаблон":
        case "шаблоны":
            await safeReact(io, message.id, "✅");
            await safeReplyChunked(io, cardForShow(CARD_TEMPLATE));
            return;

        case "карточка":
        case "карточку":
            return cardShowCommand(ctx, io, message, rest);

        case "статус":
            return statusCommand(ctx, io, message, rest);

        case "эффекты":
        case "эффект":
            return effectsCommand(ctx, io, message, rest, formLines);

        case "картинка":
        case "картинки":
        case "фото":
            return imageCommand(ctx, io, message, rest);

        case "открывает":
            return unlocksCommand(ctx, io, message, rest, formLines);

        case "отмена":
            return undoCommand(ctx, io, message);

        default:
            await commandError(io, message,
                "не знаю команду «" + name + "». Напиши !помощь — покажу все команды.");
    }
}

async function listEntriesCommand(ctx, io, message, rest) {
    const journal = defaultJournal(ctx);
    if (!journal) {
        await commandError(io, message, "В " + LOGS_PATH + " нет ни одного журнала.");
        return;
    }
    let count = 5;
    if (rest) {
        if (!/^\d+$/.test(rest)) {
            await commandError(io, message, "не понял число «" + rest + "» — пример: !записи 5");
            return;
        }
        count = Math.min(20, Math.max(1, Number(rest)));
    }
    const entries = journal.entries || [];
    if (entries.length === 0) {
        await safeReact(io, message.id, "✅");
        await safeReply(io, "Журнал пуст.");
        return;
    }
    await safeReact(io, message.id, "✅");
    await safeReply(io, [
        "**" + (journal.name || "Журнал") + "** — последние записи (номер 1 — самая свежая):",
        ...lastEntriesLines(journal, count),
    ].join("\n"));
}

async function addEntryCommand(ctx, io, message, rest) {
    const payload = parsePayload(rest);
    if (payload.error) return commandError(io, message, payload.error);
    if (!payload.region) {
        return commandError(io, message, "укажи регион — пример: !запись Луга грёз 7/15");
    }
    if (!payload.progress && !payload.text) {
        return commandError(io, message,
            "укажи прогресс (7/15 или 100%) или текст после знака |");
    }
    const journal = defaultJournal(ctx);
    if (!journal) {
        return commandError(io, message, "В " + LOGS_PATH + " нет ни одного журнала.");
    }

    const known = regionKnown(ctx.logs, payload.region);
    const entry = {
        date: payload.date || todayISO(),
        author: await io.authorName(message),
        region: payload.region,
    };
    if (payload.progress) entry.progress = payload.progress;
    if (payload.text) entry.text = payload.text;

    journal.entries.splice(entryInsertIndex(journal.entries, entry.date), 0, entry);
    saveLogs(ctx);
    ctx.changes.push("запись: " + entryLine(entry));
    ctx.counts.added++;

    await safeReact(io, message.id, "✅");
    let reply = "Записал: " + entryLine(entry) +
        " (" + formatDateRu(entry.date) + ", " + entry.author + ")";
    if (!known) {
        reply += "\n⚠️ Регион «" + payload.region + "» встречается впервые — проверь написание.";
    }
    await safeReply(io, reply);
}

async function addNoteCommand(ctx, io, message, rest) {
    const payload = parseNotePayload(rest);
    if (payload.error) return commandError(io, message, payload.error);
    const journal = defaultJournal(ctx);
    if (!journal) {
        return commandError(io, message, "В " + LOGS_PATH + " нет ни одного журнала.");
    }

    const entry = {
        date: payload.date || todayISO(),
        author: await io.authorName(message),
        text: payload.text,
    };
    journal.entries.splice(entryInsertIndex(journal.entries, entry.date), 0, entry);
    saveLogs(ctx);
    ctx.changes.push("запись: " + entryLine(entry));
    ctx.counts.added++;

    await safeReact(io, message.id, "✅");
    await safeReply(io, "Записал заметку: " + entry.text +
        " (" + formatDateRu(entry.date) + ", " + entry.author + ")");
}

/* Номер записи: 1 - самая свежая (та же нумерация, что в !записи) */
function entryByNumber(journal, n) {
    const entries = journal.entries || [];
    if (!Number.isInteger(n) || n < 1 || n > entries.length) {
        return null;
    }
    return entries[entries.length - n];
}

async function editEntryCommand(ctx, io, message, rest) {
    const tokens = rest.split(/\s+/).filter(Boolean);
    const n = Number(tokens[0]);
    const journal = defaultJournal(ctx);
    if (!journal) {
        return commandError(io, message, "В " + LOGS_PATH + " нет ни одного журнала.");
    }
    const entry = entryByNumber(journal, n);
    if (!entry) {
        return commandError(io, message,
            "укажи номер записи из !записи — пример: !исправить 3 Рыжие Холмы 8/15");
    }

    const payload = parsePayload(tokens.slice(1).join(" "));
    if (payload.error) return commandError(io, message, payload.error);
    if (payload.date) {
        return commandError(io, message,
            "дату записи поправить нельзя — удали её (!удалить " + n + ") и добавь заново");
    }
    if (payload.region === undefined && payload.progress === undefined &&
        payload.text === undefined) {
        return commandError(io, message, "нечего исправлять — примеры есть в !помощь");
    }

    /* Известен ли новый регион - проверяем ДО изменения записи,
     * иначе запись найдёт саму себя */
    const knownRegion = payload.region === undefined || regionKnown(ctx.logs, payload.region);

    /* Подставляем только то, что указали; дата и автор не меняются */
    if (payload.region !== undefined) entry.region = payload.region;
    if (payload.progress !== undefined) entry.progress = payload.progress;
    if (payload.text !== undefined) entry.text = payload.text;

    if (!entry.region && !entry.text) {
        return commandError(io, message,
            "получится запись без региона и текста — так страница её не покажет");
    }

    let warning = "";
    if (!knownRegion) {
        warning = "\n⚠️ Регион «" + payload.region + "» встречается впервые — проверь написание.";
    }

    saveLogs(ctx);
    ctx.changes.push("правка записи №" + n);
    ctx.counts.edited++;

    await safeReact(io, message.id, "✅");
    await safeReply(io, "Поправил запись " + n + ": " + entryLine(entry) + warning);
}

async function deleteEntryCommand(ctx, io, message, rest) {
    const n = Number(rest.split(/\s+/)[0]);
    const journal = defaultJournal(ctx);
    if (!journal) {
        return commandError(io, message, "В " + LOGS_PATH + " нет ни одного журнала.");
    }
    const entry = entryByNumber(journal, n);
    if (!entry) {
        return commandError(io, message, "укажи номер записи из !записи — пример: !удалить 3");
    }

    const removed = journal.entries.splice(journal.entries.indexOf(entry), 1)[0];
    saveLogs(ctx);
    ctx.changes.push("удалена запись №" + n);
    ctx.counts.deleted++;

    await safeReact(io, message.id, "✅");
    await safeReply(io, "Удалил запись " + n + ": " + entryLine(removed));
}

async function resourcesCommand(ctx, io, message, rest) {
    const args = parseResourcesArgs(rest);
    if (args.error) return commandError(io, message, args.error);

    if (args.info) {
        const r = ctx.resources;
        await safeReact(io, message.id, "✅");
        await safeReply(io, [
            "Склад аванпоста:",
            "• материалы — " + r.materials,
            "• золото — " + r.gold,
            "• заслуги — " + r.merit,
            r.updated ? "Запасы на " + r.updated : null,
        ].filter(Boolean).join("\n"));
        return;
    }

    const current = Number(ctx.resources[args.field]);
    if (!Number.isFinite(current)) {
        return commandError(io, message,
            "в " + RESOURCES_PATH + " у поля " + args.field + " не число — нужен владелец репозитория");
    }
    const next = args.op === "+" ? current + args.value
        : args.op === "-" ? current - args.value
        : args.value;
    if (next < 0) {
        return commandError(io, message,
            "получается " + next + " — склад не бывает отрицательным");
    }

    ctx.resources[args.field] = next;
    ctx.resources.updated = todayDot();
    saveResources(ctx);
    ctx.changes.push(RESOURCE_LABELS[args.field] + ": " + current + " → " + next);
    ctx.counts.resources++;

    await safeReact(io, message.id, "✅");
    await safeReply(io, "Склад обновлён: " + RESOURCE_LABELS[args.field] + " = " + next +
        " (было " + current + ").");
}

/* ---------------- команды: эффекты (таблицы) ---------------------- */

/* Общая ошибка "имя не отделилось от хвоста команды": его пишем
 * одинаково для эффектов, картинок и "Открывает" */
async function splitTargetError(io, message, ctx, rest, split, whatNext) {
    if (split.ambiguous) {
        return commandError(io, message,
            "«" + rest + "» подходит сразу нескольким:\n" +
            split.ambiguous.map((s) => "• " + s).join("\n") + "\n— уточни название");
    }
    const whole = matchTarget(ctx, rest);
    if (whole && whole.target) {
        return commandError(io, message,
            "после названия «" + whole.target.name + "» " + whatNext);
    }
    return targetNotFound(io, message, ctx, rest, whole);
}

async function effectsCommand(ctx, io, message, rest, formLines) {
    const issue = buildingsIssue(ctx);
    if (issue) return commandError(io, message, issue);

    const sub = (rest.split(/\s+/)[0] || "").toLowerCase();
    const subRest = rest.slice(sub.length).trim();

    if (["добавить", "добавь", "новая", "новую", "новый", "изменить",
        "обновить", "поправить", "заменить"].includes(sub)) {
        return effectsAddCommand(ctx, io, message, subRest, formLines);
    }
    if (["удалить", "убрать", "убери", "снести"].includes(sub)) {
        return effectsDeleteCommand(ctx, io, message, subRest);
    }
    return effectsShowCommand(ctx, io, message, rest);
}

/* Хозяин таблиц эффектов: сама постройка или её улучшение - у
 * улучшения бывают свои таблицы. where - подпись хозяина для
 * ответов (имя постройки в кавычках-ёлочках или "улучшения X (у Y)"),
 * change - та же подпись для строки журнала изменений */
function effectsOwner(t) {
    if (t.kind === "upgrade") {
        return {
            obj: t.upgrade,
            where: "улучшения «" + t.name + "» (у «" + t.building.name + "»)",
            change: "улучшения «" + t.name + "» (у " + t.building.name + ")",
        };
    }
    return { obj: t.building, where: "«" + t.building.name + "»", change: "«" + t.building.name + "»" };
}

/* Показ таблиц эффектов в формате, который можно скопировать,
 * поправить и отправить обратно - бот поймёт свою же выдачу */
async function effectsShowCommand(ctx, io, message, rest) {
    if (!rest) {
        return commandError(io, message, "укажи постройку или улучшение — пример: !эффекты Конюшни");
    }
    const found = matchTarget(ctx, rest);
    if (!found || found.ambiguous) return targetNotFound(io, message, ctx, rest, found);
    const owner = effectsOwner(found.target);
    const b = owner.obj;
    const list = effectsListOf(b);

    const lines = ["Эффекты " + owner.where + " — " +
        (list.length ? list.length + " " + plural(list.length, "таблица", "таблицы", "таблиц") : "пока пусто") + "."];
    if (list.length === 0) {
        lines.push("Добавить: !эффекты добавить " + found.target.name + " активные (или пассивные), а дальше строки таблицы — пример в !помощь");
    } else {
        lines.push("");
        lines.push("Чтобы поправить — скопируй готовое ниже, исправь и отправь:");
        for (const table of list) {
            lines.push("");
            lines.push("!эффекты добавить " + found.target.name + " " + captionForCommand(table.caption));
            lines.push((table.columns || []).join(" | "));
            for (const row of table.rows || []) {
                lines.push(row.join(" | "));
            }
        }
        lines.push("");
        lines.push("Удалить таблицу: !эффекты удалить " + found.target.name + " " +
            list.map((tb) => captionShort(tb.caption || "эффекты")).join(" или "));
    }
    await safeReact(io, message.id, "✅");
    await safeReplyChunked(io, lines.join("\n"));
}

async function effectsAddCommand(ctx, io, message, rest, formLines) {
    const split = splitTargetTail(ctx, rest);
    if (!split.target) {
        return splitTargetError(io, message, ctx, rest, split,
            "укажи заголовок таблицы: активные, пассивные или своё название — пример: !эффекты добавить Конюшни активные");
    }
    const t = split.target;
    const caption = parseEffectsCaption(split.tail);
    if (!caption) {
        return commandError(io, message,
            "укажи заголовок таблицы: активные, пассивные или своё название — пример: !эффекты добавить " + t.name + " активные");
    }
    const table = parseEffectsTableLines(formLines);
    if (table.error) return commandError(io, message, table.error);

    const owner = effectsOwner(t);
    const b = owner.obj;
    const list = effectsListOf(b);
    const entry = { caption, columns: table.columns, rows: table.rows };
    const existing = list.findIndex((tb) => normRu(tb.caption || "") === normRu(caption));
    const replaced = existing >= 0;
    if (replaced) {
        list[existing] = entry;
    } else {
        list.push(entry);
    }
    b.effects = list;

    saveBuildings(ctx);
    ctx.counts.buildings++;
    ctx.changes.push("эффекты " + owner.change + ": таблица «" + caption + "»");

    await safeReact(io, message.id, "✅");
    await safeReply(io, (replaced ? "Обновил таблицу" : "Добавил таблицу") +
        " «" + caption + "» у " + owner.where + ": колонок — " + table.columns.length +
        ", строк — " + table.rows.length + ". Посмотреть как получилось: !эффекты " + t.name);
}

async function effectsDeleteCommand(ctx, io, message, rest) {
    const split = splitTargetTail(ctx, rest);
    if (!split.target) {
        return splitTargetError(io, message, ctx, rest, split,
            "укажи заголовок таблицы, которую убрать: активные, пассивные или своё название");
    }
    const t = split.target;
    const caption = parseEffectsCaption(split.tail);
    const owner = effectsOwner(t);
    const b = owner.obj;
    const list = effectsListOf(b);
    const existing = list.findIndex((tb) => normRu(tb.caption || "") === normRu(caption));
    if (existing < 0) {
        return commandError(io, message,
            "у " + owner.where + " нет таблицы «" + caption + "»" +
            (list.length ? ". Есть: " + list.map((tb) => "«" + (tb.caption || "эффекты") + "»").join(", ") : " вовсе") +
            ". Список: !эффекты " + t.name);
    }
    const stored = list[existing].caption || caption;
    list.splice(existing, 1);
    if (list.length === 0) {
        delete b.effects;
    } else {
        b.effects = list;
    }

    saveBuildings(ctx);
    ctx.counts.buildings++;
    ctx.changes.push("удалена таблица эффектов «" + stored + "» (у " + owner.change + ")");

    await safeReact(io, message.id, "✅");
    await safeReply(io, "Удалил таблицу «" + stored + "» у " + owner.where +
        (list.length ? " (осталось: " + list.length + ")" : "") + ". Вернуть можно: !отмена");
}

/* ---------------- команды: картинки ------------------------------- */

/* Ответы с подсказкой, как пользоваться командой картинок */
const IMAGE_HELP_LINES = [
    "Картинки приходят вложением к сообщению с командой (скрепка/плюс рядом с полем ввода):",
    "!картинка Конюшни — баннер карточки",
    "!картинка Конюшни справка Подпись — справочная картинка (листовка, свиток с услугами)",
    "!картинка Конюшни галерея Название — добавить в галерею (можно несколько файлов сразу)",
    "!картинка Конюшни убрать баннер / справка / галерея Название 3",
].join("\n");

async function imageCommand(ctx, io, message, rest) {
    const issue = buildingsIssue(ctx);
    if (issue) return commandError(io, message, issue);
    if (!rest) {
        return commandError(io, message, "укажи постройку.\n" + IMAGE_HELP_LINES);
    }

    const split = splitTargetTail(ctx, rest);
    if (!split.target) {
        return splitTargetError(io, message, ctx, rest, split,
            "дальше идёт подкоманда: баннер (или ничего), справка, галерея, убрать");
    }
    const t = split.target;
    if (t.kind === "upgrade") {
        return commandError(io, message, "у улучшений картинок не бывает — картинки живут у самой постройки");
    }
    const b = t.building;

    const tailTokens = split.tail.split(/\s+/).filter(Boolean);
    const sub = (tailTokens[0] || "").toLowerCase();
    const tailRest = split.tail.slice((tailTokens[0] || "").length).trim();
    const atts = Array.isArray(message.attachments)
        ? message.attachments.filter((a) => a && a.url)
        : [];

    if (sub === "" || sub === "баннер" || sub === "баннером") {
        if (atts.length === 0) return imageShowCommand(ctx, io, message, b);
        return imageSetBannerCommand(ctx, io, message, b, atts, sub !== "");
    }
    if (sub === "справка" || sub === "справку") {
        return imageSetReferenceCommand(ctx, io, message, b, atts, tailRest);
    }
    if (sub === "галерея" || sub === "галерею") {
        if (!tailRest) {
            return commandError(io, message,
                "укажи название галереи — пример: !картинка " + b.name + " галерея Инфузии");
        }
        return imageAddToGalleryCommand(ctx, io, message, b, tailRest, atts);
    }
    if (["убрать", "удалить", "снести", "убери"].includes(sub)) {
        return imageRemoveCommand(ctx, io, message, b, tailRest);
    }
    return commandError(io, message,
        "не понял «" + tailTokens[0] + "» после названия. Возможно: баннер, справка, галерея или убрать.\n" + IMAGE_HELP_LINES);
}

/* Три "кладилки" картинок: пишут скачанный файл и прописывают путь в
 * постройке. Общие для команды !картинка и карточки постройки -
 * правила одни и те же в обоих местах. */

/* Баннер. Возвращает { filePath, had } - был ли баннер раньше */
function storeBanner(ctx, b, img) {
    const filePath = bannerImagePath(b, img.ext);
    placeImageFile(ctx, filePath, img.buffer);
    const had = b.image !== undefined;
    b.image = filePath;
    b.imageAlt = b.name; /* подпись для программ чтения с экрана */
    return { filePath, had };
}

/* Справочная картинка (листовка, свиток с услугами); подпись
 * необязательна. Возвращает { filePath, had } */
function storeReference(ctx, b, img, caption) {
    const filePath = referenceImagePath(b, img.ext);
    placeImageFile(ctx, filePath, img.buffer);
    const had = b.referenceImage !== undefined;
    const ref = { src: filePath, alt: caption || b.name };
    if (caption) ref.caption = caption;
    b.referenceImage = ref;
    return { filePath, had };
}

/* Картинки в галерею (создаст галерею, если такой нет). Возвращает
 * { created, count, total } - создана ли галерея, сколько добавлено
 * и сколько в ней стало */
function storeGallery(ctx, b, title, images) {
    let galleries = Array.isArray(b.galleries) ? b.galleries : [];
    let gallery = galleries.find((x) => normRu(x.title || "") === normRu(title));
    const created = !gallery;
    if (created) {
        gallery = { title, images: [] };
        galleries.push(gallery);
    }
    const dir = galleryDir(b, gallery);
    for (const im of images) {
        const p = nextGalleryPath(dir, im.ext);
        placeImageFile(ctx, p, im.buffer);
        gallery.images.push({ src: p });
    }
    b.galleries = galleries;
    return { created, count: images.length, total: gallery.images.length };
}

/* Баннер: первое вложение сообщения */
async function imageSetBannerCommand(ctx, io, message, b, atts, hadWord) {
    let warning = "";
    if (atts.length > 1) {
        warning = "\n⚠️ Вложений несколько — взял первое, остальные проигнорировал.";
    }
    let img;
    try {
        img = await fetchImageAttachment(atts[0]);
    } catch (e) {
        return commandError(io, message, e.message);
    }
    const res = storeBanner(ctx, b, img);

    saveBuildings(ctx);
    ctx.changes.push("баннер «" + b.name + "»: " + res.filePath);

    await safeReact(io, message.id, "✅");
    await safeReply(io, (res.had ? "Заменил баннер" : "Поставил баннер") + " у «" + b.name + "» — " +
        res.filePath + ". Сайт обновится через 1–3 минуты." + warning);
}

/* Справочная картинка: подпись - необязательный текст после слова "справка" */
async function imageSetReferenceCommand(ctx, io, message, b, atts, caption) {
    if (atts.length === 0) {
        return commandError(io, message,
            "прикрепи к сообщению картинку — она станет справочной (листовка, свиток с услугами)");
    }
    let warning = "";
    if (atts.length > 1) {
        warning = "\n⚠️ Вложений несколько — взял первое, остальные проигнорировал.";
    }
    let img;
    try {
        img = await fetchImageAttachment(atts[0]);
    } catch (e) {
        return commandError(io, message, e.message);
    }
    const res = storeReference(ctx, b, img, caption);

    saveBuildings(ctx);
    ctx.changes.push("справочная картинка «" + b.name + "»: " + res.filePath);

    await safeReact(io, message.id, "✅");
    await safeReply(io, (res.had ? "Заменил справочную картинку" : "Добавил справочную картинку") +
        " у «" + b.name + "»" + (caption ? " (подпись: " + caption + ")" : "") +
        ". Сайт обновится через 1–3 минуты." + warning);
}

/* Галерея: все вложения сообщения (до 10) */
async function imageAddToGalleryCommand(ctx, io, message, b, title, atts) {
    if (atts.length === 0) {
        return commandError(io, message,
            "прикрепи к сообщению одну или несколько картинок — они попадут в галерею «" + title + "»");
    }
    if (atts.length > MAX_ATTACHMENTS_PER_MESSAGE) {
        return commandError(io, message,
            "вложений " + atts.length + " — беру не больше " + MAX_ATTACHMENTS_PER_MESSAGE + " за раз, пришли двумя сообщениями");
    }

    /* Сначала скачиваем всё: если хоть одна картинка не получится -
     * не поменяем ничего. Пути выдаём и записываем по одной штуке
     * за раз - иначе двум вложениям достанется один путь "01.png" */
    const images = [];
    for (const att of atts) {
        try {
            images.push(await fetchImageAttachment(att));
        } catch (e) {
            return commandError(io, message, e.message);
        }
    }
    const res = storeGallery(ctx, b, title, images);

    saveBuildings(ctx);
    ctx.changes.push("галерея «" + title + "» у «" + b.name + "»: +" + images.length);

    await safeReact(io, message.id, "✅");
    await safeReply(io, (res.created ? "Создал галерею" : "Добавил в галерею") +
        " «" + title + "» у «" + b.name + "»: +" + images.length + " " +
        plural(images.length, "картинка", "картинки", "картинок") +
        " (всего " + res.total + "). Сайт обновится через 1–3 минуты.");
}

/* Убрать картинку: ссылка из buildings.json. Сам файл остаётся
 * в репозитории - он ничего не ломает, а вдруг пригодится */
async function imageRemoveCommand(ctx, io, message, b, tail) {
    const tokens = tail.split(/\s+/).filter(Boolean);
    const what = (tokens[0] || "").toLowerCase();
    const rest = tail.slice((tokens[0] || "").length).trim();

    if (what === "баннер" || what === "баннером") {
        if (b.image === undefined) {
            return commandError(io, message, "у «" + b.name + "» и так нет баннера");
        }
        delete b.image;
        delete b.imageAlt;
        saveBuildings(ctx);
        ctx.counts.buildings++;
        ctx.changes.push("убран баннер у «" + b.name + "»");
        await safeReact(io, message.id, "✅");
        await safeReply(io, "Убрал баннер у «" + b.name + "» — карточка останется без картинки сверху (файл в репозитории не трогаю).");
        return;
    }
    if (what === "справка" || what === "справку") {
        if (b.referenceImage === undefined) {
            return commandError(io, message, "у «" + b.name + "» и так нет справочной картинки");
        }
        delete b.referenceImage;
        saveBuildings(ctx);
        ctx.counts.buildings++;
        ctx.changes.push("убрана справочная картинка у «" + b.name + "»");
        await safeReact(io, message.id, "✅");
        await safeReply(io, "Убрал справочную картинку у «" + b.name + "».");
        return;
    }
    if (what === "галерея" || what === "галерею") {
        const galleries = Array.isArray(b.galleries) ? b.galleries : [];
        if (galleries.length === 0) {
            return commandError(io, message, "у «" + b.name + "» нет ни одной галереи");
        }
        let title = rest;
        let num = null;
        const last = title.split(/\s+/).pop() || "";
        if (/^\d+$/.test(last)) {
            num = Number(last);
            title = title.slice(0, title.length - last.length).trim();
        } else if (normRu(last) === "все" || normRu(last) === "всё") {
            num = "all";
            title = title.slice(0, title.length - last.length).trim();
        }
        if (!title) {
            return commandError(io, message,
                "укажи название галереи — пример: !картинка " + b.name + " убрать галерея " +
                (galleries[0].title || "Галерея") + " 1");
        }
        const gallery = galleries.find((g) => normRu(g.title || "") === normRu(title));
        if (!gallery) {
            return commandError(io, message,
                "галереи «" + title + "» нет. Есть: " +
                galleries.map((g) => "«" + (g.title || "без названия") + "» (" + (g.images || []).length + ")").join(", "));
        }
        const images = gallery.images || [];
        if (num === null) {
            const list = images.map((im, i) => (i + 1) + ". " +
                (typeof im === "string" ? im : (im.src || "?"))).join("\n");
            return commandError(io, message,
                "укажи номер картинки (или «все» — удалить галерею целиком):\n" + list);
        }
        if (num === "all") {
            b.galleries = galleries.filter((g) => g !== gallery);
            if (b.galleries.length === 0) delete b.galleries;
            saveBuildings(ctx);
            ctx.counts.buildings++;
            ctx.changes.push("удалена галерея «" + title + "» (у " + b.name + ")");
            await safeReact(io, message.id, "✅");
            await safeReply(io, "Удалил галерею «" + title + "» целиком (" + images.length + " " +
                plural(images.length, "картинка", "картинки", "картинок") + "). Файлы в репозитории оставил.");
            return;
        }
        if (!Number.isInteger(num) || num < 1 || num > images.length) {
            return commandError(io, message,
                "в галерее «" + title + "» картинок: " + images.length + " — укажи номер от 1 до " + images.length);
        }
        const removed = images.splice(num - 1, 1)[0];
        if (images.length === 0) {
            b.galleries = galleries.filter((g) => g !== gallery);
            if (b.galleries.length === 0) delete b.galleries;
        }
        saveBuildings(ctx);
        ctx.counts.buildings++;
        ctx.changes.push("удалена картинка №" + num + " из галереи «" + title + "»");
        await safeReact(io, message.id, "✅");
        await safeReply(io, "Удалил картинку №" + num + " (" +
            (typeof removed === "string" ? removed : (removed.src || "?")) + ") из галереи «" + title + "».");
        return;
    }
    return commandError(io, message,
        "не понял «" + (tokens[0] || "") + "» — после «убрать» бывает: баннер, справка или галерея");
}

/* Показать, какие картинки уже есть у постройки */
async function imageShowCommand(ctx, io, message, b) {
    const lines = ["Картинки «" + b.name + "»:"];
    lines.push("• баннер: " + (b.image || "нет"));
    lines.push("• справка: " + (b.referenceImage ? b.referenceImage.src + (b.referenceImage.caption ? " («" + b.referenceImage.caption + "»)" : "") : "нет"));
    const galleries = Array.isArray(b.galleries) ? b.galleries : [];
    if (galleries.length === 0) {
        lines.push("• галереи: нет");
    } else {
        for (const g of galleries) {
            const images = (g.images || []);
            lines.push("• галерея «" + (g.title || "без названия") + "» (" + images.length + "):");
            images.forEach((im, i) => {
                lines.push("    " + (i + 1) + ". " + (typeof im === "string" ? im : (im.src || "?")));
            });
        }
    }
    lines.push("");
    lines.push("Поставить или заменить: прикрепи картинку и напиши !картинка " + b.name +
        " (баннер), !картинка " + b.name + " справка Подпись или !картинка " + b.name + " галерея Название.");
    await safeReact(io, message.id, "✅");
    await safeReplyChunked(io, lines.join("\n"));
}

/* ---------------- команды: "Открывает" ---------------------------- */

async function unlocksCommand(ctx, io, message, rest, formLines) {
    const issue = buildingsIssue(ctx);
    if (issue) return commandError(io, message, issue);

    const sub = (rest.split(/\s+/)[0] || "").toLowerCase();
    const subRest = rest.slice(sub.length).trim();

    if (["добавить", "добавь", "новая", "новое", "новый", "изменить", "обновить"].includes(sub)) {
        return unlocksAddCommand(ctx, io, message, subRest, formLines);
    }
    if (["удалить", "убрать", "убери", "снести"].includes(sub)) {
        return unlocksDeleteCommand(ctx, io, message, subRest);
    }
    return unlocksShowCommand(ctx, io, message, rest);
}

/* Элемент "Открывает" одной строкой для списка */
function unlockLine(u) {
    const bits = [u.label ? u.label + ": " + u.name : u.name];
    if (u.cost) {
        const cost = [];
        if (u.cost.materials !== undefined) cost.push("материалы " + u.cost.materials);
        if (u.cost.gold !== undefined) cost.push("золото " + u.cost.gold);
        if (u.cost.merit !== undefined) cost.push("заслуги " + u.cost.merit);
        if (cost.length) bits.push("(" + cost.join(", ") + ")");
    }
    return bits.join(" ");
}

async function unlocksShowCommand(ctx, io, message, rest) {
    if (!rest) {
        return commandError(io, message, "укажи постройку — пример: !открывает Госпиталь");
    }
    const found = matchTarget(ctx, rest);
    if (!found || found.ambiguous) return targetNotFound(io, message, ctx, rest, found);
    const t = found.target;
    if (t.kind === "upgrade") {
        return commandError(io, message,
            "«Открывает» живёт у самой постройки, не у улучшения (постройка «" + t.building.name + "»)");
    }
    const b = t.building;
    const unlocks = Array.isArray(b.unlocks) ? b.unlocks : [];
    const lines = ["«Открывает» у «" + b.name + "» — " +
        (unlocks.length ? unlocks.length : "пусто") + (unlocks.length ? ":" : ".")];
    unlocks.forEach((u, i) => {
        lines.push((i + 1) + ". " + unlockLine(u));
        for (const note of u.notes || []) {
            lines.push("    • " + note);
        }
    });
    if (unlocks.length > 0) {
        lines.push("");
        lines.push("Удалить: !открывает удалить " + b.name + " <название>");
    } else {
        lines.push("Добавить: !открывает добавить " + b.name + " и поля — пример в !помощь");
    }
    await safeReact(io, message.id, "✅");
    await safeReplyChunked(io, lines.join("\n"));
}

async function unlocksAddCommand(ctx, io, message, rest, formLines) {
    if (!rest) {
        return commandError(io, message, [
            "укажи постройку в строке команды, поля элемента — с новых строк:",
            "!открывает добавить Госпиталь",
            "тип: Вариант обучения",
            "название: Тренировка Первой Помощи",
            "заслуги: 5000",
            "заметки: Медицина +2; проверка с Преимуществом",
        ].join("\n"));
    }
    const found = matchTarget(ctx, rest);
    if (!found || found.ambiguous) return targetNotFound(io, message, ctx, rest, found);
    const t = found.target;
    if (t.kind === "upgrade") {
        return commandError(io, message,
            "«Открывает» живёт у самой постройки, не у улучшения (постройка «" + t.building.name + "»)");
    }
    const b = t.building;

    const form = parseFormLines(formLines, UNLOCK_FIELD_BY_ALIAS);
    if (form.error) return commandError(io, message, form.error);
    if (form.unknown.length) return unknownFieldsError(io, message, form.unknown);
    const fields = form.fields;
    for (const key of Object.keys(fields)) {
        if (!UNLOCK_ALLOWED_KEYS.includes(key)) {
            return commandError(io, message,
                "поле «" + key + "» для «Открывает» не имеет смысла — бывают: тип, название, материалы, золото, заслуги, заметки");
        }
    }

    const label = (fields["тип"] || "").trim();
    if (!label) {
        return commandError(io, message,
            "укажи тип строкой «тип: ...» — например: Вариант обучения, Зачарование, Решение, Снаряжение");
    }
    const name = (fields["название"] || "").trim();
    if (!name) {
        return commandError(io, message, "укажи название строкой «название: ...»");
    }

    const unlocks = Array.isArray(b.unlocks) ? b.unlocks : [];
    if (unlocks.some((u) => normRu(u.name) === normRu(name))) {
        return commandError(io, message,
            "«" + name + "» уже есть в «Открывает» у «" + b.name + "». Поменять нельзя — удали (!открывает удалить " +
            b.name + " " + name + ") и добавь заново");
    }

    const entry = { label, name };
    const cost = {};
    let hasCost = false;
    for (const pair of [["материалы", "materials"], ["золото", "gold"], ["заслуги", "merit"]]) {
        if (fields[pair[0]] === undefined) continue;
        const n = parseFormNumber(fields[pair[0]]);
        if (n === null) return commandError(io, message, numberErrorText(pair[0], fields[pair[0]]));
        if (n < 0) return commandError(io, message, pair[0] + ": отрицательное число нельзя");
        cost[pair[1]] = n;
        hasCost = true;
    }
    if (hasCost) entry.cost = cost;
    if (fields["заметки"] !== undefined && fields["заметки"] !== "") {
        entry.notes = splitList(fields["заметки"], ";");
    }

    unlocks.push(entry);
    b.unlocks = unlocks;

    saveBuildings(ctx);
    ctx.counts.buildings++;
    ctx.changes.push("«Открывает» у «" + b.name + "»: " + label + " — " + name);

    await safeReact(io, message.id, "✅");
    await safeReply(io, "Добавил в «Открывает» у «" + b.name + "»: " + unlockLine(entry) +
        ". Посмотреть всё: !открывает " + b.name);
}

async function unlocksDeleteCommand(ctx, io, message, rest) {
    const split = splitTargetTail(ctx, rest);
    if (!split.target) {
        return splitTargetError(io, message, ctx, rest, split,
            "дальше укажи название элемента, который убрать");
    }
    const t = split.target;
    if (t.kind === "upgrade") {
        return commandError(io, message,
            "«Открывает» живёт у самой постройки, не у улучшения (постройка «" + t.building.name + "»)");
    }
    const b = t.building;
    const unlocks = Array.isArray(b.unlocks) ? b.unlocks : [];
    const name = split.tail.trim();
    if (!name) {
        return commandError(io, message, "укажи название элемента — пример: !открывает удалить " + b.name + " Название");
    }
    const existing = unlocks.findIndex((u) => normRu(u.name) === normRu(name));
    if (existing < 0) {
        return commandError(io, message,
            "в «Открывает» у «" + b.name + "» нет «" + name + "»" +
            (unlocks.length ? ". Есть: " + unlocks.map((u) => u.name).join(", ") : "") +
            ". Список: !открывает " + b.name);
    }
    const removed = unlocks.splice(existing, 1)[0];
    if (unlocks.length === 0) {
        delete b.unlocks;
    } else {
        b.unlocks = unlocks;
    }

    saveBuildings(ctx);
    ctx.counts.buildings++;
    ctx.changes.push("удалено из «Открывает» (у " + b.name + "): " + removed.name);

    await safeReact(io, message.id, "✅");
    await safeReply(io, "Удалил из «Открывает» у «" + b.name + "»: " + removed.name + ". Вернуть можно: !отмена");
}

/* ---------------- команды: постройки и улучшения ------------------- */

async function buildingsListCommand(ctx, io, message) {
    const issue = buildingsIssue(ctx);
    if (issue) return commandError(io, message, issue);
    const list = ctx.buildings.buildings;
    if (list.length === 0) {
        await safeReact(io, message.id, "✅");
        await safeReply(io, "Построек в " + ctx.bPath + " пока нет.");
        return;
    }
    const lines = ["**Постройки поселения (" + list.length + "):**"];
    list.forEach((b, i) => {
        lines.push((i + 1) + ". " + b.name + " — " + (STATUS_RU[b.status] || b.status || "?"));
        for (const up of b.upgrades || []) {
            lines.push("    • " + up.name + " — " + (STATUS_RU[up.status] || up.status || "?"));
        }
    });
    if (list.some((b) => b.status === "draft")) {
        lines.push("(черновики на сайте не показываются)");
    }
    lines.push("");
    lines.push("Статус: !статус название | построено · изменение: !постройка изменить название");
    await safeReact(io, message.id, "✅");
    await safeReplyChunked(io, lines.join("\n"));
}

function badStatusText(word) {
    return "не понял статус «" + word + "» — напиши: построено, проект или черновик";
}

function badStatusError(io, message, word) {
    return commandError(io, message, badStatusText(word));
}

function unknownFieldsError(io, message, unknown, extra) {
    return commandError(io, message,
        "не понял " + (unknown.length === 1 ? "строку" : "строки") + ": " +
        unknown.map((s) => "«" + s + "»").join(", ") +
        ".\nПоля, которые я понимаю: " + FIELD_KEYS_RU +
        ".\nКаждое поле — с новой строки, например: статус: построено" +
        (extra ? "\n" + extra : ""));
}

async function targetNotFound(io, message, ctx, query, found) {
    if (found && found.ambiguous) {
        return commandError(io, message,
            "«" + query + "» подходит сразу нескольким:\n" +
            found.ambiguous.map((s) => "• " + s).join("\n") + "\n— уточни название");
    }
    const names = allTargets(ctx).map((t) => t.name).filter(Boolean);
    return commandError(io, message, "не нашёл «" + query + "»" +
        (names.length ? ". Есть: " + names.join(", ") : " — файл построек пуст"));
}

async function buildingNewCommand(ctx, io, message, rest, formLines) {
    const issue = buildingsIssue(ctx);
    if (issue) return commandError(io, message, issue);
    const form = parseFormLines(formLines);
    if (form.error) return commandError(io, message, form.error);
    if (form.unknown.length) return unknownFieldsError(io, message, form.unknown);

    const name = (form.fields["название"] !== undefined ? form.fields["название"] : rest).trim();
    if (!name) {
        return commandError(io, message, [
            "укажи название. Коротко, одной строкой:",
            "!постройка новая Кузница гномов",
            "",
            "или формой (каждое поле с новой строки, перенос — Shift+Enter):",
            "!постройка новая",
            "название: Кузница гномов",
            "статус: проект",
        ].join("\n"));
    }

    const list = ctx.buildings.buildings;
    if (list.some((b) => normRu(b.name) === normRu(name))) {
        return commandError(io, message,
            "постройка «" + name + "» уже есть. Поменять её: !постройка изменить " + name);
    }
    const slug = slugOf(name);
    if (!slug) {
        return commandError(io, message, "в названии нет ни букв, ни цифр — страница не сможет дать карточке адрес");
    }
    if (list.some((b) => slugOf(b.name) === slug)) {
        return commandError(io, message,
            "название «" + name + "» слишком похоже на уже существующее — страница не различит их адреса, придумай чуть другое");
    }

    let status = "project";
    if (form.fields["статус"] !== undefined) {
        status = parseStatusWord(form.fields["статус"]);
        if (!status) return badStatusError(io, message, form.fields["статус"]);
    }

    if (form.fields["картинка"] !== undefined && !checkImagePath(form.fields["картинка"])) {
        return commandError(io, message,
            "картинки «" + form.fields["картинка"] + "» нет в репозитории. Проверь путь (например: img/settlement/имя.jpg) или убери строку «картинка» — карточка будет без баннера");
    }

    const warnings = [];
    const extras = buildFormExtras(form.fields, list, warnings);
    if (extras.error) return commandError(io, message, extras.error);
    if (form.fields["замещает"] !== undefined) {
        return commandError(io, message,
            "поле «замещает» — только для улучшений (уровень пишет новый итог параметров вместо прироста)");
    }

    const b = { name, status };
    if (form.fields["картинка"] !== undefined) b.image = form.fields["картинка"];
    if (form.fields["описание"]) b.description = form.fields["описание"];
    Object.assign(b, extras.patch);
    b.upgrades = [];

    list.push(b);
    saveBuildings(ctx);
    ctx.counts.buildings++;
    ctx.changes.push("новая постройка: " + name);

    await safeReact(io, message.id, "✅");
    let reply = "Добавил постройку «" + name + "» — " + STATUS_RU[status] + ".";
    if (b.params) reply += " Параметры: " + paramsLine(b.params) + ".";
    if (warnings.length) reply += "\n⚠️ " + warnings.join("\n⚠️ ");
    await safeReplyChunked(io, reply);
}

async function upgradeNewCommand(ctx, io, message, rest, formLines) {
    const issue = buildingsIssue(ctx);
    if (issue) return commandError(io, message, issue);
    if (!rest) {
        return commandError(io, message, [
            "укажи постройку в строке команды, поля улучшения — с новых строк:",
            "!улучшение новая Система укреплений",
            "название: Каменная стена",
            "статус: проект",
            "материалы: 11000",
        ].join("\n"));
    }
    const parent = matchBuilding(ctx, rest);
    if (!parent || parent.ambiguous) {
        if (parent && parent.ambiguous) {
            return commandError(io, message,
                "«" + rest + "» подходит нескольким постройкам:\n" +
                parent.ambiguous.map((s) => "• " + s).join("\n") + "\n— уточни название");
        }
        return commandError(io, message, "не нашёл постройку «" + rest + "» — список: !постройки");
    }

    const form = parseFormLines(formLines);
    if (form.error) return commandError(io, message, form.error);
    if (form.unknown.length) return unknownFieldsError(io, message, form.unknown);
    if (form.fields["картинка"] !== undefined) {
        return commandError(io, message, "у улучшений картинки не бывает — убери строку «картинка»");
    }

    const name = (form.fields["название"] || "").trim();
    if (!name) {
        return commandError(io, message, "укажи название улучшения строкой «название: ...»");
    }

    let status = "project";
    if (form.fields["статус"] !== undefined) {
        status = parseStatusWord(form.fields["статус"]);
        if (!status) return badStatusError(io, message, form.fields["статус"]);
        if (status === "draft") {
            return commandError(io, message, "у улучшений черновиков не бывает — только построено или проект");
        }
    }
    if (status === "built" && parent.building.status !== "built") {
        return commandError(io, message,
            "улучшение не может быть построено раньше самой постройки «" + parent.building.name +
            "» — сначала: !статус " + parent.building.name + " | построено");
    }

    const ups = Array.isArray(parent.building.upgrades) ? parent.building.upgrades : (parent.building.upgrades = []);
    if (ups.some((u) => normRu(u.name) === normRu(name))) {
        return commandError(io, message,
            "у «" + parent.building.name + "» уже есть улучшение «" + name +
            "». Поменять: !улучшение изменить " + name);
    }

    const warnings = [];
    const extras = buildFormExtras(form.fields, ctx.buildings.buildings, warnings);
    if (extras.error) return commandError(io, message, extras.error);

    const up = { name, status };
    if (form.fields["замещает"] !== undefined) {
        const yes = parseYesNo(form.fields["замещает"]);
        if (yes === null) {
            return commandError(io, message,
                "не понял «" + form.fields["замещает"] + "» — напиши «замещает: да» или «замещает: нет»");
        }
        if (yes) up.paramsReplace = true;
    }
    Object.assign(up, extras.patch);
    ups.push(up);
    saveBuildings(ctx);
    ctx.counts.buildings++;
    ctx.changes.push("новое улучшение: " + name + " (у " + parent.building.name + ")");

    await safeReact(io, message.id, "✅");
    let reply = "Добавил улучшение «" + name + "» к «" + parent.building.name + "» — " + STATUS_RU[status] + ".";
    if (warnings.length) reply += "\n⚠️ " + warnings.join("\n⚠️ ");
    await safeReplyChunked(io, reply);
}

/* Применяет поля формы к постройке или улучшению по правилам правки:
 * меняется только то, что указано, слово "нет" убирает значение.
 * Общая для "!постройка изменить", "!улучшение изменить" и карточки
 * постройки. Работает на копии объекта: ошибка в любом поле - и
 * настоящий объект остаётся нетронутым. Возвращает { diffs, warnings }
 * (diffs - что поменялось, человеческими строками) либо { error }. */
function applyFieldsToTarget(ctx, target, fields) {
    const real = target.kind === "building" ? target.building : target.upgrade;
    const obj = structuredClone(real);
    const t = target.kind === "building"
        ? { kind: "building", name: target.name, building: obj }
        : { kind: "upgrade", name: target.name, building: target.building, upgrade: obj };

    const diffs = [];
    const warnings = [];

    if (fields["статус"] !== undefined) {
        const next = parseStatusWord(fields["статус"]);
        if (!next) return { error: badStatusText(fields["статус"]) };
        const problem = statusChangeProblem(t, next);
        if (problem) return { error: problem };
        if (obj.status !== next) {
            diffs.push("статус: " + (STATUS_RU[obj.status] || obj.status || "—") + " → " + STATUS_RU[next]);
        }
        obj.status = next;
    }

    if (fields["картинка"] !== undefined) {
        if (t.kind === "upgrade") {
            return { error: "у улучшений картинки не бывает — убери строку «картинка»" };
        }
        const v = fields["картинка"];
        if (["нет", "без", "нету", "-", "—"].includes(normRu(v))) {
            if (obj.image !== undefined) diffs.push("картинка: убрана");
            delete obj.image;
        } else {
            if (!checkImagePath(v)) {
                return { error:
                    "картинки «" + v + "» нет в репозитории — проверь путь (например: img/settlement/имя.jpg) или напиши «картинка: нет», чтобы убрать" };
            }
            if (obj.image !== v) diffs.push("картинка: " + (obj.image || "—") + " → " + v);
            obj.image = v;
        }
    }

    if (fields["описание"] !== undefined) {
        /* Разница только в переносах строк - не правка: карточку бот
         * печатает описанием в одну строку, и она должна уходить
         * обратно без изменений */
        if (oneLine(obj.description) !== oneLine(fields["описание"])) {
            diffs.push("описание обновлено");
            obj.description = fields["описание"];
        }
    }

    for (const pair of [["материалы", "materials"], ["золото", "gold"], ["заслуги", "merit"]]) {
        if (fields[pair[0]] === undefined) continue;
        const n = parseFormNumber(fields[pair[0]]);
        if (n === null) return { error: numberErrorText(pair[0], fields[pair[0]]) };
        if (n < 0) return { error: pair[0] + ": отрицательное число нельзя" };
        if (!obj.cost) obj.cost = {};
        const old = obj.cost[pair[1]];
        if (old !== n) diffs.push(pair[0] + ": " + (old === undefined ? "—" : old) + " → " + n);
        obj.cost[pair[1]] = n;
    }

    if (fields["персонал"] !== undefined) {
        const n = parseFormNumber(fields["персонал"]);
        if (n === null) return { error: numberErrorText("персонал", fields["персонал"]) };
        if (!obj.requirements) obj.requirements = {};
        const old = obj.requirements.staff;
        if (old !== n) diffs.push("персонал: " + (old === undefined ? "—" : old) + " → " + n);
        obj.requirements.staff = n;
    }

    if (fields["требует"] !== undefined) {
        const names = fields["требует"].split(",").map((s) => s.trim()).filter(Boolean);
        for (const other of names) {
            if (!ctx.buildings.buildings.some((x) => x !== t.building && normRu(x.name) === normRu(other))) {
                warnings.push("постройки «" + other + "» пока нет в файле — если появится позже, требование сойдётся");
            }
        }
        const old = (obj.requirements && Array.isArray(obj.requirements.buildings)) ? obj.requirements.buildings : [];
        if (old.length !== names.length || old.some((x, i) => x !== names[i])) {
            diffs.push("требует постройки: " + (names.length ? names.join(", ") : "нет"));
            if (!obj.requirements) obj.requirements = {};
            obj.requirements.buildings = names;
        }
    }

    if (fields["параметры"] !== undefined) {
        const parsed = parseParamsValue(fields["параметры"]);
        if (parsed.error) return { error: parsed.error };
        for (const p of parsed.params) paramWarning(p.name, warnings);
        const oldLine = paramsLine(obj.params);
        obj.params = parsed.params;
        if (oldLine !== paramsLine(obj.params)) {
            diffs.push("параметры: " + (oldLine || "—") + " → " + (paramsLine(obj.params) || "—"));
        }
    }

    if (fields["заметки"] !== undefined) {
        const notes = fields["заметки"] === "" ? [] : splitList(fields["заметки"], ";");
        const oldNotes = Array.isArray(obj.notes) ? obj.notes : [];
        const same = notes.length === 0
            ? obj.notes === undefined
            : (oldNotes.length === notes.length && oldNotes.every((x, i) => x === notes[i]));
        if (!same) {
            diffs.push("заметки обновлены");
            if (notes.length === 0) delete obj.notes;
            else obj.notes = notes;
        }
    }

    if (fields["требует параметры"] !== undefined) {
        if (isNoWord(fields["требует параметры"])) {
            if (obj.requirements && obj.requirements.params) {
                delete obj.requirements.params;
                if (Object.keys(obj.requirements).length === 0) delete obj.requirements;
                diffs.push("требования-параметры: убраны");
            }
        } else {
            const parsed = parseReqParamsValue(fields["требует параметры"]);
            if (parsed.error) return { error: parsed.error };
            for (const p of parsed.params) paramWarning(p.name, warnings);
            const old = (obj.requirements && Array.isArray(obj.requirements.params)) ? obj.requirements.params : [];
            const same = old.length === parsed.params.length &&
                old.every((p, i) => p && normRu(p.name) === normRu(parsed.params[i].name) && Number(p.min) === parsed.params[i].min);
            if (!same) {
                diffs.push("требования-параметры: " + parsed.params.map((p) => p.name + " " + p.min).join(", "));
                if (!obj.requirements) obj.requirements = {};
                obj.requirements.params = parsed.params;
            }
        }
    }

    if (fields["договор"] !== undefined) {
        if (isNoWord(fields["договор"])) {
            if (obj.requirements && obj.requirements.contracts) {
                delete obj.requirements.contracts;
                if (Object.keys(obj.requirements).length === 0) delete obj.requirements;
                diffs.push("договоры: убраны");
            }
        } else {
            const contracts = fields["договор"].split(",").map((s) => s.trim()).filter(Boolean);
            const old = (obj.requirements && Array.isArray(obj.requirements.contracts)) ? obj.requirements.contracts : null;
            if (!old || old.length !== contracts.length || old.some((x, i) => x !== contracts[i])) {
                diffs.push("договоры: " + contracts.join(", "));
                if (!obj.requirements) obj.requirements = {};
                obj.requirements.contracts = contracts;
            }
        }
    }

    if (fields["доп. условия"] !== undefined) {
        if (isNoWord(fields["доп. условия"])) {
            if (obj.requirements && obj.requirements.other) {
                delete obj.requirements.other;
                if (Object.keys(obj.requirements).length === 0) delete obj.requirements;
                diffs.push("доп. условия: убраны");
            }
        } else {
            const other = splitList(fields["доп. условия"], ";");
            const old = (obj.requirements && Array.isArray(obj.requirements.other)) ? obj.requirements.other : null;
            if (!old || old.length !== other.length || old.some((x, i) => x !== other[i])) {
                diffs.push("доп. условия обновлены");
                if (!obj.requirements) obj.requirements = {};
                obj.requirements.other = other;
            }
        }
    }

    if (fields["замещает"] !== undefined) {
        if (t.kind !== "upgrade") {
            return { error:
                "поле «замещает» — только для улучшений: уровень пишет новый итог параметров вместо прироста (пример: Второй уровень госпиталя — Здоровье +4 целиком)" };
        }
        const yes = parseYesNo(fields["замещает"]);
        if (yes === null) {
            return { error: "не понял «" + fields["замещает"] + "» — напиши «замещает: да» или «замещает: нет»" };
        }
        if (yes) {
            if (!obj.paramsReplace) diffs.push("замещает базу: да");
            obj.paramsReplace = true;
        } else if (obj.paramsReplace) {
            delete obj.paramsReplace;
            diffs.push("замещает базу: нет (складывается с базой)");
        }
    }

    /* Всё сошлось - переносим результат в настоящий объект */
    for (const key of Object.keys(real)) delete real[key];
    Object.assign(real, obj);
    return { diffs, warnings };
}

/* Как назвать цель правки в ответе: имя в кавычках-ёлочках для
 * постройки или "улучшение" с именем и хозяином */
function targetWhat(t) {
    return t.kind === "building"
        ? "«" + t.name + "»"
        : "улучшение «" + t.name + "» (у «" + ((t.building && t.building.name) || "?") + "»)";
}

async function targetEditCommand(ctx, io, message, rest, formLines) {
    const issue = buildingsIssue(ctx);
    if (issue) return commandError(io, message, issue);
    if (!rest) {
        return commandError(io, message, [
            "укажи название в строке команды, а поля — с новых строк:",
            "!постройка изменить Конюшни",
            "статус: построено",
            "материалы: 5000",
        ].join("\n"));
    }
    const form = parseFormLines(formLines);
    if (form.error) return commandError(io, message, form.error);
    const fields = form.fields;
    if (form.unknown.length) return unknownFieldsError(io, message, form.unknown);
    if (fields["название"] !== undefined) {
        return commandError(io, message,
            "переименовывать нельзя — сломаются ссылки на карточку и требования других построек. Можно удалить и завести заново");
    }
    if (Object.keys(fields).length === 0) {
        return commandError(io, message,
            "после команды перечисли, что менять — например:\nстатус: построено\nописание: Новый текст");
    }

    const found = matchTarget(ctx, rest);
    if (!found || found.ambiguous) return targetNotFound(io, message, ctx, rest, found);
    const t = found.target;
    const what = targetWhat(t);

    const result = applyFieldsToTarget(ctx, t, fields);
    if (result.error) return commandError(io, message, result.error);
    const diffs = result.diffs;
    const warnings = result.warnings;

    if (diffs.length === 0) {
        await safeReact(io, message.id, "✅");
        await safeReply(io, "У " + what + " и так всё именно так — ничего не поменял.");
        return;
    }

    saveBuildings(ctx);
    ctx.counts.buildings++;
    ctx.changes.push("правка " + (t.kind === "building" ? "постройки" : "улучшения") + ": " + t.name);

    await safeReact(io, message.id, "✅");
    let reply = "Обновил " + what + ": " + diffs.join("; ") + ".";
    if (warnings.length) reply += "\n⚠️ " + warnings.join("\n⚠️ ");
    await safeReplyChunked(io, reply);
}

async function targetDeleteCommand(ctx, io, message, rest) {
    const issue = buildingsIssue(ctx);
    if (issue) return commandError(io, message, issue);
    if (!rest) return commandError(io, message, "укажи название: !постройка удалить Конюшни");

    const found = matchTarget(ctx, rest);
    if (!found || found.ambiguous) return targetNotFound(io, message, ctx, rest, found);
    const t = found.target;

    if (t.kind === "building") {
        const list = ctx.buildings.buildings;
        list.splice(list.indexOf(t.building), 1);
        const ups = (t.building.upgrades || []).map((u) => u.name).filter(Boolean);
        saveBuildings(ctx);
        ctx.counts.buildings++;
        ctx.changes.push("удалена постройка: " + t.name);
        await safeReact(io, message.id, "✅");
        await safeReply(io, "Удалил постройку «" + t.name + "»" +
            (ups.length ? " (вместе с улучшениями: " + ups.join(", ") + ")" : "") +
            ". Вернуть можно: !отмена");
        return;
    }

    const ups = t.building.upgrades;
    ups.splice(ups.indexOf(t.upgrade), 1);
    saveBuildings(ctx);
    ctx.counts.buildings++;
    ctx.changes.push("удалено улучшение: " + t.name + " (у " + t.building.name + ")");
    await safeReact(io, message.id, "✅");
    await safeReply(io, "Удалил улучшение «" + t.name + "» у «" + t.building.name + "». Вернуть можно: !отмена");
}

async function statusCommand(ctx, io, message, rest) {
    const issue = buildingsIssue(ctx);
    if (issue) return commandError(io, message, issue);
    const parts = splitStatusArg(rest);
    if (parts.error) return commandError(io, message, parts.error);
    if (!parts.name) return commandError(io, message, "укажи название — пример: !статус Конюшни | построено");
    if (!parts.word) return commandError(io, message, "укажи статус — пример: !статус Конюшни | построено");
    const next = parseStatusWord(parts.word);
    if (!next) return badStatusError(io, message, parts.word);

    const found = matchTarget(ctx, parts.name);
    if (!found || found.ambiguous) return targetNotFound(io, message, ctx, parts.name, found);
    const t = found.target;
    const obj = t.kind === "building" ? t.building : t.upgrade;
    const what = t.kind === "building"
        ? "«" + t.name + "»"
        : "улучшение «" + t.name + "» (у «" + t.building.name + "»)";

    if (obj.status === next) {
        await safeReact(io, message.id, "✅");
        await safeReply(io, "У " + what + " и так статус " + STATUS_RU[next] + ".");
        return;
    }
    const problem = statusChangeProblem(t, next);
    if (problem) return commandError(io, message, problem);

    const old = obj.status;
    obj.status = next;
    saveBuildings(ctx);
    ctx.counts.buildings++;
    ctx.changes.push("статус: " + what + " — " + (STATUS_RU[old] || old) + " → " + STATUS_RU[next]);

    await safeReact(io, message.id, "✅");
    await safeReply(io, what + ": " + (STATUS_RU[old] || old) + " → " + STATUS_RU[next] + ".");
}

/* ------------------- карточка постройки --------------------------- */

/* Карточка - всё о постройке одним сообщением: !постройка Название и
 * дальше строки. Такой постройки нет - бот создаёт её, есть - меняет
 * только то, что написано. Строки до первого раздела - общие поля
 * ("поле: значение") и указания для картинок, дальше разделы, каждый
 * тянется до следующего раздела или конца сообщения:
 *   эффекты:   <заголовок>   таблица: колонки и строки через "|"
 *   открывает: <тип | название | цена | заметки>  элемент "Открывает"
 *   улучшение: <название>    уровень постройки со своими полями
 * Внутри раздела строка "удалить" убирает таблицу, элемент или
 * улучшение. Картинки приходят вложением к сообщению.
 *
 * Карточку печатает сам бот (!карточка Название) в том же формате,
 * поэтому её можно скопировать, поправить и отправить обратно.
 *
 * Порядок работы: parseCardLines (синтаксис) -> planCard (смысл на
 * копиях данных, ничего не меняет) -> applyCard (исполнение). Ошибка
 * на любом шаге - карточка отменяется целиком. */

const CARD_SECTION_RE = /^(эффекты|эффект|таблица|открывает|открыть|улучшение|улучшения|уровень)\s*:\s*(.*)$/i;

/* Слова подкоманд старых команд - чтобы отличить "!постройка новая X"
 * от карточки "!постройка X" */
const BUILDING_SUBCOMMANDS = [
    "новая", "новую", "новый", "добавить", "добавь",
    "изменить", "поменять", "обновить", "обнови", "поправить",
    "удалить", "снести", "убрать", "убери",
];

/* Строка "удалить" внутри раздела карточки */
function isRemoveLine(line) {
    return /^удалить\s*(?::\s*да)?$/.test(normRu(line));
}

function cardSectionKind(word) {
    const w = normRu(word);
    if (w === "открывает" || w === "открыть") return "unlocks";
    if (w === "улучшение" || w === "улучшения" || w === "уровень") return "upgrades";
    return "effects";
}

/* Значение в одну строку (описание в данных бывает многострочным) */
function oneLine(value) {
    return String(value === undefined || value === null ? "" : value).replace(/\s*\r?\n\s*/g, " ").trim();
}

/* Строка "ключ: значение" (ключ без "|" и двоеточий) - либо null */
function splitFieldLine(line) {
    const m = String(line).match(/^([^:|]{1,40}?)\s*:\s*(.*)$/);
    return m ? { key: m[1].trim(), value: m[2].trim() } : null;
}

/* Показанную карточку присылают обратно как есть, с жирными
 * подписями (cardForShow): "**статус:**" читается как "статус:",
 * заголовок раздела "**эффекты: активные**" - как "эффекты: активные".
 * Строки таблиц не трогает: у них звёздочки не при двоеточии и не
 * вокруг всей строки */
function stripCardMarks(line) {
    return line.replace(/^\*\*([^*]{1,40}:)\*\*/, "$1")
        .replace(/^\*\*([^*]{1,60})\*\*$/, "$1");
}

/* Разбор строк карточки (всё после строки команды): общие поля,
 * указания для картинок и разделы. Здесь проверяется только
 * синтаксис; смысл (есть ли такая постройка, таблица, улучшение)
 * проверяет planCard - ему нужны данные. Возвращает { fields,
 * unknown, pictures, sections } либо { error }.
 *
 * Разделы идут до конца сообщения или до следующего раздела. Внутри
 * блока "улучшение: Название" свои таблицы эффектов: строка
 * "эффекты: ..." после неё относится к улучшению (и до следующего
 * "улучшение:", "открывает:" или конца карточки). Таблицы самой
 * постройки пишут до блоков улучшений - так их раскладывает и
 * карточка, которую печатает бот */
function parseCardLines(lines) {
    const top = [];
    const sections = [];
    let current = null;   // текущий раздел верхнего уровня
    let nested = null;    // текущая таблица эффектов внутри блока улучшения
    lines.forEach((raw, idx) => {
        const line = stripCardMarks(String(raw).replace(/\r/g, "").trim());
        if (!line) return;
        const m = line.match(CARD_SECTION_RE);
        if (m) {
            const kind = cardSectionKind(m[1]);
            if (kind === "effects" && current && current.kind === "upgrades") {
                /* start - поправка для нумерации строк таблицы в подсказках
                 * об ошибках (строки сообщения считаются с единицы) */
                nested = { head: m[2].trim(), lines: [], start: idx + 2 };
                current.tables.push(nested);
                return;
            }
            current = { kind, head: m[2].trim(), lines: [], tables: [], start: idx + 2 };
            sections.push(current);
            nested = null;
            return;
        }
        if (nested) nested.lines.push(line);
        else if (current) current.lines.push(line);
        else top.push(line);
    });

    /* Картинки: "баннер", "справка: Подпись" и "галерея: Название"
     * говорят, куда положить вложения; "нет" убирает баннер или
     * справку. Остальные строки - обычные поля формы */
    const pictures = { banner: null, reference: null, gallery: null };
    const rest = [];
    for (const line of top) {
        const f = splitFieldLine(line);
        const key = f ? normRu(f.key) : normRu(line);
        if (key === "баннер") {
            pictures.banner = f && isNoWord(f.value) ? "remove" : "file";
        } else if (key === "справка" || key === "справку") {
            pictures.reference = f && isNoWord(f.value) ? "remove" : { caption: f ? f.value : "" };
        } else if (key === "галерея" || key === "галерею") {
            if (!f) {
                return { error: "после «галерея» напиши название через двоеточие - пример: галерея: Инфузии" };
            }
            pictures.gallery = f.value || "Галерея";
        } else {
            rest.push(line);
        }
    }

    const form = parseFormLines(rest);
    if (form.error) return { error: form.error };

    const parsed = [];
    for (const sec of sections) {
        const remove = sec.lines.some(isRemoveLine);
        const body = sec.lines.filter((l) => !isRemoveLine(l));

        if (sec.kind === "effects") {
            const table = parseEffectTableSection(sec, "");
            if (table.error) return { error: table.error };
            parsed.push({ kind: "effects", caption: table.caption, remove: table.remove, table: table.table });
            continue;
        }

        if (sec.kind === "unlocks") {
            const cells = sec.head ? sec.head.split("|").map((c) => c.trim()) : [];
            if (sec.head && cells.length < 2) {
                return { error: "в строке «открывает: " + sec.head + "» должно быть минимум «тип | название» - пример: открывает: Вариант обучения | Тренировка Первой Помощи | заслуги 5000" };
            }
            if (remove && (cells.length > 2 || body.length)) {
                return { error: "в разделе «открывает: " + sec.head + "» оставь только «тип | название» и строку «удалить»" };
            }
            const f = parseFormLines(body, UNLOCK_FIELD_BY_ALIAS);
            if (f.error) return { error: f.error };
            if (f.unknown.length) {
                return { error: "в разделе «открывает» не понял " + (f.unknown.length === 1 ? "строку" : "строки") + ": " +
                    f.unknown.map((s) => "«" + s + "»").join(", ") + ". Здесь бывают: тип, название, материалы, золото, заслуги, заметки" };
            }
            for (const key of Object.keys(f.fields)) {
                if (!UNLOCK_ALLOWED_KEYS.includes(key)) {
                    return { error: "поле «" + key + "» для «Открывает» не имеет смысла - бывают: тип, название, материалы, золото, заслуги, заметки" };
                }
            }
            const item = { kind: "unlocks", remove, label: "", name: "", price: "", notes: [], extra: {} };
            if (cells.length) {
                item.label = cells[0];
                item.name = cells[1];
                item.price = cells[2] || "";
                item.notes = cells[3] ? splitList(cells[3], ";") : [];
                /* Три клетки, и в третьей нет цены ("тип | название |
                 * заметка") - значит, клетку цены пропустили */
                if (cells.length === 3 && item.price && parseUnlockPrice(item.price).error) {
                    item.notes = splitList(item.price, ";");
                    item.price = "";
                }
            }
            for (const key of Object.keys(f.fields)) {
                const value = f.fields[key];
                if (key === "тип") item.label = value;
                else if (key === "название") item.name = value;
                else if (key === "заметки") item.notes = item.notes.concat(splitList(value, ";"));
                else item.extra[key] = value;
            }
            if (!item.name) {
                return { error: "укажи название элемента «Открывает» - пример: открывает: Вариант обучения | Тренировка Первой Помощи | заслуги 5000" };
            }
            parsed.push(item);
            continue;
        }

        /* улучшение */
        const f = parseFormLines(body);
        if (f.error) return { error: f.error };
        if (f.unknown.length) {
            return { error: "в разделе «улучшение» не понял " + (f.unknown.length === 1 ? "строку" : "строки") + ": " +
                f.unknown.map((s) => "«" + s + "»").join(", ") + ". Поля, которые я понимаю: " + FIELD_KEYS_RU };
        }
        let name = sec.head;
        if (f.fields["название"] !== undefined) {
            if (name && normRu(name) !== normRu(f.fields["название"])) {
                return { error: "два разных названия улучшения - «" + name + "» в строке «улучшение:» и «" +
                    f.fields["название"] + "» в поле «название». Оставь одно" };
            }
            name = f.fields["название"].trim();
        }
        if (!name) {
            return { error: "укажи название улучшения - в строке «улучшение: Название» или полем «название: ...»" };
        }
        const fields = Object.assign({}, f.fields);
        delete fields["название"];
        if (remove && (Object.keys(fields).length || body.length > 1 || sec.tables.length)) {
            return { error: "в разделе «улучшение: " + name + "» оставь только строку «удалить»" };
        }
        /* Таблицы эффектов улучшения - те же правила, что у постройки;
         * подсказки об ошибках подписываем именем улучшения */
        const tables = [];
        for (const raw of sec.tables) {
            const table = parseEffectTableSection(raw, "улучшение «" + name + "»: ");
            if (table.error) return { error: table.error };
            tables.push({ caption: table.caption, remove: table.remove, table: table.table });
        }
        parsed.push({ kind: "upgrades", name, remove, fields, tables });
    }

    return { fields: form.fields, unknown: form.unknown, pictures, sections: parsed };
}

/* Один раздел "эффекты: <заголовок>" карточки: заголовок, строка
 * "удалить" или колонки и строки через "|". where - подпись хозяина
 * для подсказок об ошибках (пусто у самой постройки, "улучшение X: "
 * у таблицы улучшения). Возвращает { caption, remove, table }
 * либо { error } */
function parseEffectTableSection(sec, where) {
    const remove = sec.lines.some(isRemoveLine);
    const body = sec.lines.filter((l) => !isRemoveLine(l));
    const caption = parseEffectsCaption(sec.head);
    if (!caption) {
        return { error: where + "после «эффекты:» напиши заголовок таблицы: активные, пассивные или своё название - пример: эффекты: активные" };
    }
    if (remove && body.length) {
        return { error: where + "в разделе «эффекты: " + caption + "» оставь только строку «удалить» - таблицу нельзя и удалить, и задать сразу" };
    }
    if (remove) return { caption, remove: true };
    if (body.length === 0) {
        return { error: where + "в разделе «эффекты: " + caption + "» нет таблицы - после заголовка нужны колонки и строки через | (пример: !шаблон). Убрать таблицу целиком - строка «удалить»" };
    }
    /* Строка "поле: значение" среди строк таблицы - это поле
     * постройки или улучшения, которое записали после раздела */
    const stray = body.slice(1).find((l) => {
        const f = splitFieldLine(l);
        return !!f && !!FIELD_BY_ALIAS[normRu(f.key)];
    });
    if (stray) {
        return { error: where + "строка «" + stray + "» выглядит как поле постройки, а стоит внутри таблицы эффектов. Общие строки пиши до разделов (эффекты, открывает, улучшение)" };
    }
    const table = parseEffectsTableLines(body, sec.start);
    if (table.error) return { error: where + "таблица «" + caption + "»: " + table.error };
    return { caption, remove: false, table };
}

/* Цена в строке "открывает: тип | название | цена": одна или несколько
 * частей через запятую - "заслуги 5000", "материалы 1000, золото 500" */
function parseUnlockPrice(text) {
    const cost = {};
    for (const part of String(text).split(",")) {
        const p = part.trim();
        if (!p) continue;
        const m = p.match(/^(.+?)\s+(\d[\d\s]*)$/);
        const field = m ? RESOURCE_ALIASES[normRu(m[1])] : null;
        const n = m ? parseFormNumber(m[2]) : null;
        if (!field || n === null) {
            return { error: "не понял цену «" + p + "» - примеры: заслуги 5000 или материалы 1000, золото 500" };
        }
        cost[field] = n;
    }
    return { cost };
}

/* Расстояние Левенштейна: сколько букв нужно поменять, чтобы из
 * одного слова получилось другое */
function levenshtein(a, b) {
    const row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        let prev = row[0];
        row[0] = i;
        for (let j = 1; j <= b.length; j++) {
            const cur = row[j];
            row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
            prev = cur;
        }
    }
    return row[b.length];
}

/* Похожи ли названия - чтобы предупредить, когда новую постройку
 * заводят с опечаткой в имени вместо правки существующей */
function namesLookSimilar(a, b) {
    const x = normRu(a);
    const y = normRu(b);
    if (!x || !y) return false;
    if (x.includes(y) || y.includes(x)) return true;
    const fx = x.split(" ")[0];
    const fy = y.split(" ")[0];
    return fx === fy || levenshtein(fx, fy) <= 2;
}

function sameTable(a, b) {
    return JSON.stringify(a.columns || []) === JSON.stringify(b.columns) &&
        JSON.stringify(a.rows || []) === JSON.stringify(b.rows);
}

function sameCost(a, b) {
    const x = a || {};
    const y = b || {};
    return ["materials", "gold", "merit"].every((k) => (x[k] === undefined ? null : x[k]) === (y[k] === undefined ? null : y[k]));
}

/* Одинаков ли элемент "Открывает" (ключи в JSON могут идти в разном
 * порядке, поэтому сравниваем по полям) */
function sameUnlock(u, entry) {
    if (normRu(u.label || "") !== normRu(entry.label) || normRu(u.name || "") !== normRu(entry.name)) return false;
    if (!sameCost(u.cost, entry.cost)) return false;
    const un = Array.isArray(u.notes) ? u.notes : [];
    const en = entry.notes || [];
    return un.length === en.length && un.every((x, i) => x === en[i]);
}

/* Постройка с точно таким названием (регистр и "ё" не важны) */
function exactBuilding(ctx, name) {
    const q = normRu(name);
    const list = ctx.buildings.buildings.filter((b) => normRu(b.name) === q);
    if (list.length > 1) return { ambiguous: list.map((b) => b.name) };
    return list.length === 1 ? { building: list[0] } : null;
}

/* Смысловая проверка карточки на данных: находит постройку, решает,
 * создавать её или менять, проверяет каждое поле, раздел и картинки.
 * Ничего не меняет: ошибка где-то - бот откажет целиком, и данные
 * останутся прежними. Возвращает { plan } либо { error }. */
function planCard(ctx, cardName, card, attachments) {
    const list = ctx.buildings.buildings;
    const fields = Object.assign({}, card.fields);
    let name = String(cardName || "").trim();

    if (fields["название"] !== undefined) {
        const own = fields["название"].trim();
        if (name && normRu(name) !== normRu(own)) {
            return { error: "два разных названия - «" + name + "» в строке команды и «" + own +
                "» в поле «название». Оставь одно" };
        }
        delete fields["название"];
        if (!name) name = own;
    }
    if (!name) {
        return { error: "укажи название постройки - в строке команды или полем «название: ...». Пустой образец карточки: !шаблон" };
    }

    /* Карточка меняет постройку только с точно таким названием:
     * начало названия не считаем - иначе "Кузница гномов" молча
     * поправило бы "Кузницу" вместо того, чтобы завестись новой */
    const exact = exactBuilding(ctx, name);
    if (exact && exact.ambiguous) {
        return { error: "«" + name + "» подходит сразу нескольким постройкам:\n" +
            exact.ambiguous.map((s) => "• " + s).join("\n") + "\n— уточни название" };
    }
    const found = exact ? exact.building : null;
    if (found) name = found.name;
    if (!found) {
        const near = list.filter((b) => normRu(b.name).startsWith(normRu(name)));
        if (near.length) {
            return { error: "постройки «" + name + "» нет" +
                (near.length === 1
                    ? ", но есть «" + near[0].name + "». Если хотел поменять её - отправь карточку с полным названием: !постройка " + near[0].name
                    : ", но есть похожие: " + near.map((b) => "«" + b.name + "»").join(", ") + ". Уточни название") };
        }
        const up = allTargets(ctx).find((t) => t.kind === "upgrade" && normRu(t.name) === normRu(name));
        if (up) {
            return { error: "«" + name + "» - это улучшение постройки «" + up.building.name +
                "», отдельной карточки у него нет. Карточка постройки: !карточка " + up.building.name };
        }
    }

    const pic = card.pictures;
    const wantsBanner = pic.banner === "file";
    const wantsRef = !!(pic.reference && pic.reference.caption !== undefined);
    const wantsGallery = !!pic.gallery;
    const explicit = wantsBanner || wantsRef || wantsGallery;

    const plan = {
        name,
        create: !found,
        fields,
        sections: card.sections,
        roles: [],
        galleryTitle: null,
        removeBanner: false,
        removeReference: false,
        diffs: [],
        warnings: [],
        similar: [],
        changed: false,
    };

    if (!found) {
        const slug = slugOf(name);
        if (!slug) {
            return { error: "в названии нет ни букв, ни цифр - страница не сможет дать карточке адрес" };
        }
        const clash = list.find((b) => slugOf(b.name) === slug);
        if (clash) {
            return { error: "название «" + name + "» слишком похоже на уже существующее «" + clash.name +
                "» - страница не различит их адреса, придумай чуть другое" };
        }
        plan.similar = list.filter((b) => namesLookSimilar(b.name, name)).map((b) => b.name);
    }

    /* Поля постройки проверяем на копии: настоящую постройку трогаем,
     * только когда сошлась вся карточка. Копия нужна и дальше - в ней
     * уже учтён статус из этой карточки (улучшение нельзя построить
     * раньше постройки, даже если их строят одним сообщением) */
    const draft = found ? structuredClone(found) : { name, status: "project", upgrades: [] };
    const applied = applyFieldsToTarget(ctx, { kind: "building", name: draft.name, building: draft }, fields);
    if (applied.error) return { error: applied.error };
    plan.diffs = applied.diffs;
    plan.warnings.push(...applied.warnings);
    plan.removeBanner = pic.banner === "remove" && draft.image !== undefined;
    plan.removeReference = pic.reference === "remove" && draft.referenceImage !== undefined;

    /* Кто из вложений кем становится: без указаний первая картинка -
     * баннер, остальные - галерея с названием "Галерея"; с указаниями
     * строки "баннер" и "справка" берут по одной картинке по порядку,
     * всё остальное уходит в галерею */
    const need = (wantsBanner ? 1 : 0) + (wantsRef ? 1 : 0) + (wantsGallery ? 1 : 0);
    if (attachments.length < need) {
        const wanted = [wantsBanner && "баннер", wantsRef && "справка", wantsGallery && "галерея"]
            .filter(Boolean).join(", ");
        return { error: "к строкам про картинки (" + wanted + ") нужно вложений: " + need +
            ", а к сообщению прикреплено: " + attachments.length +
            ". Прикрепи картинки к сообщению с командой" };
    }
    if (!explicit && attachments.length >= 1) {
        plan.roles.push({ role: "banner", attachment: attachments[0] });
        plan.galleryTitle = "Галерея";
    } else {
        if (wantsBanner) plan.roles.push({ role: "banner", attachment: attachments[0] });
        if (wantsRef) plan.roles.push({ role: "reference", attachment: attachments[wantsBanner ? 1 : 0], caption: pic.reference.caption });
        plan.galleryTitle = pic.gallery || "Галерея";
    }
    const firstLeftover = plan.roles.length;
    for (let i = firstLeftover; i < attachments.length; i++) {
        plan.roles.push({ role: "gallery", attachment: attachments[i] });
    }
    if (plan.roles.length - firstLeftover > MAX_ATTACHMENTS_PER_MESSAGE) {
        return { error: "вложений " + attachments.length + " - беру не больше " + MAX_ATTACHMENTS_PER_MESSAGE +
            " картинок в галерею за раз, пришли двумя сообщениями" };
    }

    const seen = { effects: new Set(), unlocks: new Set(), upgrades: new Set() };
    for (const sec of card.sections) {
        const label = sec.kind === "effects" ? "таблица «" + sec.caption + "»"
            : sec.kind === "unlocks" ? "элемент «Открывает» «" + sec.name + "»"
                : "улучшение «" + sec.name + "»";
        const key = normRu(sec.kind === "effects" ? sec.caption : sec.name);
        if (seen[sec.kind].has(key)) {
            return { error: label + " встречается в карточке дважды - оставь один блок" };
        }
        seen[sec.kind].add(key);

        if (sec.kind === "effects") {
            const tables = effectsListOf(draft);
            const existing = tables.findIndex((tb) => normRu(tb.caption || "") === normRu(sec.caption));
            /* "добыча" и "Добыча" - одна таблица: берём написание
             * заголовка из файла, чтобы замена не меняла регистр */
            if (existing >= 0) sec.caption = tables[existing].caption || sec.caption;
            if (sec.remove) {
                if (existing < 0) {
                    return { error: "у «" + draft.name + "» нет таблицы «" + sec.caption + "»" +
                        (tables.length ? ". Есть: " + tables.map((tb) => "«" + (tb.caption || "эффекты") + "»").join(", ") : "") };
                }
                sec.action = "remove";
            } else {
                sec.action = existing >= 0 && sameTable(tables[existing], sec.table)
                    ? "same"
                    : (existing >= 0 ? "replace" : "add");
            }
            continue;
        }

        if (sec.kind === "unlocks") {
            const unlocks = Array.isArray(draft.unlocks) ? draft.unlocks : [];
            const existing = unlocks.findIndex((u) => normRu(u.name) === normRu(sec.name));
            if (sec.remove) {
                if (existing < 0) {
                    return { error: "в «Открывает» у «" + draft.name + "» нет «" + sec.name + "»" +
                        (unlocks.length ? ". Есть: " + unlocks.map((u) => u.name).join(", ") : "") };
                }
                sec.action = "remove";
                continue;
            }
            if (!sec.label) {
                return { error: "в «Открывает» укажи тип - например: Вариант обучения, Зачарование, Решение, Снаряжение. Пример: открывает: Вариант обучения | " + sec.name };
            }
            /* Правим существующий элемент: чего в карточке нет
             * (цена, заметки, чужие поля) - остаётся как было */
            const entry = existing >= 0 ? structuredClone(unlocks[existing]) : {};
            entry.label = sec.label;
            entry.name = sec.name;
            const priceGiven = !!sec.price ||
                ["материалы", "золото", "заслуги"].some((k) => sec.extra[k] !== undefined);
            if (priceGiven) {
                const price = sec.price ? parseUnlockPrice(sec.price) : { cost: {} };
                if (price.error) {
                    return { error: "в строке «открывает: " + sec.label + " | " + sec.name + " | ...» " + price.error };
                }
                for (const pair of [["материалы", "materials"], ["золото", "gold"], ["заслуги", "merit"]]) {
                    if (sec.extra[pair[0]] === undefined) continue;
                    const n = parseFormNumber(sec.extra[pair[0]]);
                    if (n === null) return { error: "в «Открывает» («" + sec.name + "») " + numberErrorText(pair[0], sec.extra[pair[0]]) };
                    if (n < 0) return { error: "в «Открывает» («" + sec.name + "») " + pair[0] + ": отрицательное число нельзя" };
                    price.cost[pair[1]] = n;
                }
                if (Object.keys(price.cost).length) entry.cost = price.cost;
                else delete entry.cost;
            }
            if (sec.notes.length) entry.notes = sec.notes;
            sec.entry = entry;
            sec.action = existing >= 0 && sameUnlock(unlocks[existing], entry)
                ? "same"
                : (existing >= 0 ? "replace" : "add");
            continue;
        }

        /* улучшение */
        const ups = Array.isArray(draft.upgrades) ? draft.upgrades : (draft.upgrades = []);
        const existing = ups.find((u) => normRu(u.name) === normRu(sec.name));
        if (sec.remove) {
            if (!existing) {
                return { error: "у «" + draft.name + "» нет улучшения «" + sec.name + "»" +
                    (ups.length ? ". Есть: " + ups.map((u) => u.name).join(", ") : "") };
            }
            sec.action = "remove";
            continue;
        }
        if (sec.fields["картинка"] !== undefined) {
            return { error: "улучшение «" + sec.name + "»: у улучшений картинки не бывает - убери строку «картинка»" };
        }
        const target = existing
            ? { kind: "upgrade", name: sec.name, building: draft, upgrade: existing }
            : { kind: "upgrade", name: sec.name, building: draft, upgrade: { name: sec.name, status: "project" } };
        const result = applyFieldsToTarget(ctx, target, sec.fields);
        if (result.error) return { error: "улучшение «" + sec.name + "»: " + result.error };
        plan.warnings.push(...result.warnings);

        /* Таблицы эффектов улучшения: те же действия, что у таблиц
         * постройки (добавить / заменить / та же / удалить), только
         * хозяин - улучшение. Дубль заголовка внутри одного блока -
         * ошибка, как и дубль раздела */
        const tables = effectsListOf(existing || {});
        const captions = new Set();
        for (const tb of sec.tables) {
            if (captions.has(normRu(tb.caption))) {
                return { error: "улучшение «" + sec.name + "»: таблица «" + tb.caption + "» встречается в блоке дважды - оставь одну" };
            }
            captions.add(normRu(tb.caption));
            const i = tables.findIndex((x) => normRu(x.caption || "") === normRu(tb.caption));
            if (i >= 0) tb.caption = tables[i].caption || tb.caption;
            if (tb.remove) {
                if (i < 0) {
                    return { error: "у улучшения «" + sec.name + "» нет таблицы «" + tb.caption + "»" +
                        (tables.length ? ". Есть: " + tables.map((x) => "«" + (x.caption || "эффекты") + "»").join(", ") : "") };
                }
                tb.action = "remove";
            } else {
                tb.action = i >= 0 && sameTable(tables[i], tb.table)
                    ? "same"
                    : (i >= 0 ? "replace" : "add");
            }
        }

        if (existing) {
            const tablesChanged = sec.tables.some((tb) => tb.action !== "same");
            sec.action = result.diffs.length || tablesChanged ? "edit" : "same";
        } else {
            sec.action = "create";
        }
    }

    plan.changed = plan.create || plan.diffs.length > 0 || plan.roles.length > 0 ||
        plan.removeBanner || plan.removeReference ||
        card.sections.some((sec) => sec.action !== "same");
    return { plan };
}

/* Записывает в хозяина (постройка или улучшение) таблицы эффектов
 * из проверенного плана: add, replace, remove; same пропускается.
 * Чужие поля старой таблицы (если будут) не трогаем. label -
 * подпись хозяина для ответа ("улучшение X: " у таблиц улучшения,
 * пусто у самой постройки) */
function applyEffectTables(owner, planned, done, label) {
    if (!planned || planned.length === 0) return;
    const tables = effectsListOf(owner);
    for (const sec of planned) {
        if (sec.action === "same") continue;
        const i = tables.findIndex((tb) => normRu(tb.caption || "") === normRu(sec.caption));
        if (sec.action === "remove") {
            tables.splice(i, 1);
            done.push(label + "таблица «" + sec.caption + "»: удалена");
        } else {
            const entry = sec.action === "replace" ? Object.assign({}, tables[i]) : {};
            entry.caption = sec.caption;
            entry.columns = sec.table.columns;
            entry.rows = sec.table.rows;
            if (sec.action === "replace") tables[i] = entry;
            else tables.push(entry);
            done.push(label + "таблица «" + sec.caption + "»: " +
                (sec.action === "replace" ? "обновлена" : "добавлена") +
                " (" + sec.table.rows.length + " " +
                plural(sec.table.rows.length, "строка", "строки", "строк") + ")");
        }
    }
    if (tables.length === 0) delete owner.effects;
    else owner.effects = tables;
}

/* Исполняет проверенный план: сначала скачивает картинки (не
 * скачалась хоть одна - карточка отменяется целиком, данные прежние),
 * потом применяет поля, разделы и картинки, сохраняет и отвечает. */
async function applyCard(ctx, io, message, plan) {
    const images = [];
    for (const role of plan.roles) {
        try {
            images.push(await fetchImageAttachment(role.attachment));
        } catch (e) {
            return commandError(io, message, e.message);
        }
    }

    const done = [];
    let b;
    if (plan.create) {
        b = { name: plan.name, status: "project", upgrades: [] };
        applyFieldsToTarget(ctx, { kind: "building", name: plan.name, building: b }, plan.fields);
        ctx.buildings.buildings.push(b);
    } else {
        b = exactBuilding(ctx, plan.name).building;
        applyFieldsToTarget(ctx, { kind: "building", name: b.name, building: b }, plan.fields);
        done.push(...plan.diffs);
    }

    /* Картинки */
    const galleryImages = [];
    plan.roles.forEach((role, i) => {
        if (role.role === "banner") {
            const res = storeBanner(ctx, b, images[i]);
            done.push((res.had ? "баннер заменён: " : "баннер: ") + res.filePath);
        } else if (role.role === "reference") {
            const res = storeReference(ctx, b, images[i], role.caption);
            done.push("справочная картинка" + (role.caption ? " («" + role.caption + "»)" : "") + ": " + res.filePath);
        } else {
            galleryImages.push(images[i]);
        }
    });
    if (galleryImages.length) {
        const res = storeGallery(ctx, b, plan.galleryTitle, galleryImages);
        done.push("галерея «" + plan.galleryTitle + "»: +" + res.count + " " +
            plural(res.count, "картинка", "картинки", "картинок") + " (всего " + res.total + ")");
    }
    if (plan.removeBanner) {
        delete b.image;
        delete b.imageAlt;
        done.push("баннер: убран");
    }
    if (plan.removeReference) {
        delete b.referenceImage;
        done.push("справочная картинка: убрана");
    }

    /* Разделы - в том порядке, как они в карточке */
    for (const sec of plan.sections) {
        if (sec.action === "same") continue;

        if (sec.kind === "effects") {
            applyEffectTables(b, [sec], done, "");
            continue;
        }

        if (sec.kind === "unlocks") {
            const unlocks = Array.isArray(b.unlocks) ? b.unlocks : [];
            const i = unlocks.findIndex((u) => normRu(u.name) === normRu(sec.name));
            if (sec.action === "remove") {
                unlocks.splice(i, 1);
                done.push("«Открывает»: «" + sec.name + "» удалён");
            } else {
                if (sec.action === "replace") unlocks[i] = sec.entry;
                else unlocks.push(sec.entry);
                done.push("«Открывает»: " + unlockLine(sec.entry) + (sec.action === "replace" ? " - обновлено" : " - добавлено"));
            }
            if (unlocks.length === 0) delete b.unlocks;
            else b.unlocks = unlocks;
            continue;
        }

        /* улучшение */
        const ups = Array.isArray(b.upgrades) ? b.upgrades : (b.upgrades = []);
        const i = ups.findIndex((u) => normRu(u.name) === normRu(sec.name));
        const tablesLabel = "улучшение «" + sec.name + "»: ";
        if (sec.action === "remove") {
            ups.splice(i, 1);
            done.push("улучшение «" + sec.name + "»: удалено");
        } else if (sec.action === "create") {
            const up = { name: sec.name, status: "project" };
            applyFieldsToTarget(ctx, { kind: "upgrade", name: sec.name, building: b, upgrade: up }, sec.fields);
            applyEffectTables(up, sec.tables, done, tablesLabel);
            orderKeys(up, UPGRADE_KEY_ORDER);
            ups.push(up);
            done.push("улучшение «" + sec.name + "»: добавлено — " + (STATUS_RU[up.status] || up.status));
        } else {
            const res = applyFieldsToTarget(ctx, { kind: "upgrade", name: sec.name, building: b, upgrade: ups[i] }, sec.fields);
            if (res.diffs.length) done.push("улучшение «" + sec.name + "»: " + res.diffs.join(", "));
            applyEffectTables(ups[i], sec.tables, done, tablesLabel);
        }
    }

    if (!plan.changed) {
        await safeReact(io, message.id, "✅");
        await safeReply(io, "У «" + b.name + "» и так всё именно так — ничего не поменял." +
            (plan.warnings.length ? "\n⚠️ " + plan.warnings.join("\n⚠️ ") : ""));
        return;
    }

    if (plan.create) orderKeys(b, BUILDING_KEY_ORDER);
    saveBuildings(ctx);
    ctx.counts.buildings++;
    ctx.changes.push("карточка «" + b.name + "»: " + (plan.create ? "создана" : "правка (" + done.length + ")"));

    if (plan.similar.length) {
        plan.warnings.push("название похоже на " + plan.similar.map((s) => "«" + s + "»").join(", ") +
            " - если хотел поменять её, а не завести новую, скажи: !постройка удалить " + b.name);
    }
    let reply;
    if (plan.create) {
        reply = "Создал постройку «" + b.name + "» — " + (STATUS_RU[b.status] || b.status) + ".";
        if (b.params && b.params.length) reply += " Параметры: " + paramsLine(b.params) + ".";
        if (done.length) reply += " " + done.join("; ") + ".";
    } else {
        reply = "Обновил «" + b.name + "»: " + done.join("; ") + ".";
    }
    if (plan.warnings.length) reply += "\n⚠️ " + plan.warnings.join("\n⚠️ ");
    reply += "\nПосмотреть карточку: !карточка " + b.name;

    await safeReact(io, message.id, "✅");
    await safeReplyChunked(io, reply);
}

/* Порядок полей в новой записи - как у построек, созданных прежними
 * командами: файл читается привычно */
const BUILDING_KEY_ORDER = [
    "name", "status", "image", "imageAlt", "description", "cost",
    "requirements", "params", "notes", "effects", "unlocks", "upgrades",
    "galleries", "referenceImage",
];
const UPGRADE_KEY_ORDER = [
    "name", "status", "description", "cost", "requirements", "paramsReplace",
    "params", "notes", "effects",
];

function orderKeys(obj, order) {
    const sorted = {};
    for (const key of order) {
        if (Object.prototype.hasOwnProperty.call(obj, key)) sorted[key] = obj[key];
    }
    for (const key of Object.keys(obj)) {
        if (!order.includes(key)) sorted[key] = obj[key];
    }
    for (const key of Object.keys(obj)) delete obj[key];
    Object.assign(obj, sorted);
}

/* Строки карточки с полями постройки или улучшения - только то,
 * что в них есть: карточка выходит короткой, а при обратной отправке
 * пустые строки и не нужны */
function cardFieldLines(obj) {
    const lines = [];
    const status = STATUS_RU[obj.status] || obj.status;
    if (status) lines.push("статус: " + status);
    if (obj.description) lines.push("описание: " + oneLine(obj.description));
    const cost = obj.cost || {};
    if (cost.materials !== undefined) lines.push("материалы: " + cost.materials);
    if (cost.gold !== undefined) lines.push("золото: " + cost.gold);
    if (cost.merit !== undefined) lines.push("заслуги: " + cost.merit);
    const req = obj.requirements || {};
    if (req.staff !== undefined) lines.push("персонал: " + req.staff);
    if (Array.isArray(req.params) && req.params.length) {
        lines.push("требует параметры: " + req.params.map((p) => p.name + " " + p.min).join(", "));
    }
    if (Array.isArray(req.buildings) && req.buildings.length) lines.push("требует: " + req.buildings.join(", "));
    if (Array.isArray(req.contracts) && req.contracts.length) lines.push("договор: " + req.contracts.join(", "));
    if (Array.isArray(req.other) && req.other.length) lines.push("доп. условия: " + req.other.map(escapeListValue).join("; "));
    if (Array.isArray(obj.params) && obj.params.length) lines.push("параметры: " + paramsLine(obj.params));
    if (Array.isArray(obj.notes) && obj.notes.length) lines.push("заметки: " + obj.notes.map(escapeListValue).join("; "));
    if (obj.paramsReplace) lines.push("замещает: да");
    return lines;
}

/* Элемент "Открывает" одной строкой карточки */
function unlockCardText(u) {
    const bits = [u.label || "", u.name || ""];
    const cost = [];
    for (const pair of [["материалы", "materials"], ["золото", "gold"], ["заслуги", "merit"]]) {
        if (u.cost && u.cost[pair[1]] !== undefined) cost.push(pair[0] + " " + u.cost[pair[1]]);
    }
    /* Клетка цены всегда на месте, даже пустая: иначе заметка встала бы
     * на место цены, и бот сам не понял бы свою же карточку */
    bits.push(cost.join(", "));
    if (Array.isArray(u.notes) && u.notes.length) {
        bits.push(u.notes.map(escapeListValue).join("; "));
    } else if (!cost.length) {
        bits.pop(); /* ни цены, ни заметок - пустые клетки не нужны */
    }
    return bits.join(" | ");
}

/* Карточка постройки - в том же формате, который бот принимает:
 * скопируй, поправь и отправь обратно. Это чистый текст (точно такой
 * же собирает страница "Мастерская"); для показа в Discord подписи
 * в нём делает жирными cardForShow */
function buildingCardText(b) {
    const lines = ["!постройка " + b.name, ...cardFieldLines(b), ...effectsCardLines(b)];
    for (const u of b.unlocks || []) {
        lines.push("");
        lines.push("открывает: " + unlockCardText(u));
    }
    for (const up of b.upgrades || []) {
        lines.push("");
        lines.push("улучшение: " + up.name, ...cardFieldLines(up), ...effectsCardLines(up));
    }
    return lines.join("\n");
}

/* Таблицы эффектов хозяина (постройки или улучшения) строками
 * карточки: перед каждой - пустая строка и заголовок "эффекты: ..." */
function effectsCardLines(owner) {
    const lines = [];
    for (const table of effectsListOf(owner)) {
        lines.push("");
        lines.push("эффекты: " + captionForCommand(table.caption));
        lines.push((table.columns || []).join(" | "));
        for (const row of table.rows || []) lines.push(Array.isArray(row) ? row.join(" | ") : String(row));
    }
    return lines;
}

/* Карточка для показа в Discord: подписи полей и заголовки разделов
 * жирным - карточку читают глазами, подпись должна отделяться от
 * значения. Показанную карточку можно присылать обратно как есть:
 * при разборе звёздочки снимаются (stripCardMarks). Жирным становятся
 * только известные поля и разделы, строки таблиц и "удалить" - как
 * были */
function cardForShow(text) {
    return String(text).split("\n").map((line) => {
        const m = line.match(/^([^:|]{1,40}?)\s*:(.*)$/);
        if (!m) return line;
        const section = CARD_SECTION_RE.test(line);
        if (!section && !FIELD_BY_ALIAS[normRu(m[1])]) return line;
        /* "открывает" - строка таблицы: жирным только само слово, а
         * заголовок "эффекты"/"улучшение" - целиком */
        if (section && cardSectionKind(m[1]) !== "unlocks") return "**" + line + "**";
        return "**" + m[1] + ":**" + m[2];
    }).join("\n");
}

/* Показать карточку постройки. Улучшения отдельной карточки не
 * имеют - показываем карточку его постройки */
async function cardShowCommand(ctx, io, message, rest) {
    const issue = buildingsIssue(ctx);
    if (issue) return commandError(io, message, issue);
    if (!rest) {
        return commandError(io, message,
            "укажи постройку — пример: !карточка Конюшни. Пустой образец для новой: !шаблон");
    }
    const found = matchTarget(ctx, rest);
    if (!found || found.ambiguous) return targetNotFound(io, message, ctx, rest, found);
    const t = found.target;
    const intro = t.kind === "upgrade"
        ? "«" + t.name + "» — это улучшение постройки «" + t.building.name + "», оно живёт в её карточке (блок «улучшение»). Поправь блок и отправь карточку обратно."
        : "Карточка «" + t.building.name + "» — поправь что нужно и отправь обратно. Лишние строки можно удалить: поменяется только то, что написано.";
    await safeReact(io, message.id, "✅");
    await safeReplyChunked(io, intro + "\n\n" + cardForShow(buildingCardText(t.building)));
}

/* !постройка Название + строки: создать постройку или поменять её */
async function cardCommand(ctx, io, message, rest, formLines) {
    const issue = buildingsIssue(ctx);
    if (issue) return commandError(io, message, issue);

    const hasLines = formLines.some((l) => l !== "");
    const attachments = Array.isArray(message.attachments)
        ? message.attachments.filter((a) => a && a.url)
        : [];

    if (!rest && !hasLines) {
        await safeReact(io, message.id, "✅");
        await safeReplyChunked(io, cardForShow(CARD_TEMPLATE));
        return;
    }
    /* Только название (без строк и картинок) - показываем карточку:
     * её копируют, правят и присылают обратно */
    if (!hasLines && attachments.length === 0) {
        return cardShowCommand(ctx, io, message, rest);
    }

    const card = parseCardLines(formLines);
    if (card.error) return commandError(io, message, card.error);
    if (card.unknown.length) {
        return unknownFieldsError(io, message, card.unknown,
            "Общие строки пиши до разделов (эффекты, открывает, улучшение)");
    }

    const res = planCard(ctx, rest, card, attachments);
    if (res.error) return commandError(io, message, res.error);
    return applyCard(ctx, io, message, res.plan);
}

/* Пустой образец карточки: !шаблон и !постройка без ничего */
const CARD_TEMPLATE = [
    "Карточка постройки — всё о ней одним сообщением. Скопируй образец, впиши своё, лишнее удали и отправь:",
    "",
    "!постройка Название постройки",
    "статус: проект",
    "описание: Что это и как выглядит",
    "материалы: 2000",
    "золото: 1000",
    "персонал: 25",
    "требует: Название другой постройки",
    "требует параметры: Достаток 3",
    "договор: Договор с «Аванпост Север»",
    "доп. условия: нет дефицита в поселении",
    "параметры: Производство +1",
    "заметки: первая заметка; вторая заметка",
    "",
    "эффекты: активные",
    "Эффект | Базовый | Улучшенный | Условие",
    "Пример эффекта | 5 | 7 | условие",
    "",
    "открывает: Вариант обучения | Название | заслуги 5000 | заметка одна; заметка два",
    "",
    "улучшение: Второй уровень",
    "статус: проект",
    "материалы: 4000",
    "параметры: Здоровье +4",
    "замещает: да",
    "",
    "эффекты: активные",
    "Эффект | Описание",
    "Что даёт этот уровень | пример строки",
    "",
    "Как это работает:",
    "• такой постройки нет — создам её; есть — поменяю только то, что написано;",
    "• статус: проект, построено или черновик;",
    "• общие строки пиши до разделов (эффекты, открывает, улучшение);",
    "• таблицы эффектов улучшения пиши внутри его блока — после строки «улучшение: Название»; таблицы самой постройки — до блоков улучшений;",
    "• строка «удалить» внутри раздела убирает таблицу, элемент «Открывает» или улучшение;",
    "• картинки — вложением к этому же сообщению: первая станет баннером, остальные уйдут в галерею «Галерея». Уточнить можно строками «баннер», «справка: Подпись», «галерея: Название»;",
    "• готовую карточку существующей постройки покажет !карточка Название.",
].join("\n");
async function undoCommand(ctx, io, message) {
    /* Сначала откатываем то, что сделано в ЭТОМ же запуске: файлы
     * просто возвращаются к исходному виду, коммитить нечего. */
    if (ctx.logsDirty || ctx.resDirty || ctx.buildingsDirty || ctx.imageFiles.length > 0) {
        const rolled = ctx.changes.length;
        ctx.logs = structuredClone(ctx.pristine.logs);
        ctx.resources = structuredClone(ctx.pristine.resources);
        writeJson(LOGS_PATH, ctx.logs, ctx.tails[LOGS_PATH]);
        writeJson(RESOURCES_PATH, ctx.resources, ctx.tails[RESOURCES_PATH]);
        if (ctx.buildingsDirty && ctx.buildings !== null) {
            ctx.buildings = structuredClone(ctx.pristine.buildings);
            writeJson(ctx.bPath, ctx.buildings, ctx.tails[ctx.bPath]);
        }
        discardImageFiles(ctx);
        ctx.logsDirty = false;
        ctx.resDirty = false;
        ctx.buildingsDirty = false;
        ctx.changes = [];
        ctx.counts = { added: 0, edited: 0, deleted: 0, resources: 0, buildings: 0, images: 0 };
        ctx.undoInShift++;

        await safeReact(io, message.id, "✅");
        await safeReply(io, "Откатил изменения этого захода" +
            (rolled > 0 ? " (" + rolled + " " + plural(rolled, "штука", "штуки", "штук") + ")" : "") +
            " — файлы вернулись к прежнему виду.");
        return;
    }

    /* Отправлять было нечего - отменяем последний коммит бота.
     * Найдём его сейчас и откатим в конце смены (finishShift). */
    const sha = lastBotDataCommit(ctx.pendingReverts);
    if (!sha) {
        await safeReact(io, message.id, "❌");
        await safeReply(io, "Нечего отменять: бот ещё ничего не менял.");
        return;
    }
    ctx.pendingReverts.push(sha);
    ctx.undoInShift++;
    await safeReact(io, message.id, "✅");
    await safeReply(io, "Понял: отменю последнее отправленное изменение (в конце этого захода).");
}

/* Заголовок коммита с данными */
function shiftSubject(ctx) {
    const c = ctx.counts;
    const bits = [];
    if (c.added) {
        bits.push("+" + c.added + " " + plural(c.added, "запись", "записи", "записей"));
    }
    if (c.edited || c.deleted) {
        bits.push("правки (" + (c.edited + c.deleted) + ")");
    }
    if (c.resources) {
        bits.push("склад");
    }
    if (c.buildings) {
        bits.push("постройки (" + c.buildings + ")");
    }
    if (c.images) {
        bits.push("картинки (" + c.images + ")");
    }
    if (!bits.length) bits.push("обновление данных");
    return bits.join(", ");
}

/* Финал смены: коммит данных, отмена накопленных !отмена, коммит
 * отметки, общий push. Возвращает { text, ok } для итогового
 * сообщения в канал. */
function finishShift(ctx, io) {
    const lines = [];
    let ok = true;

    /* Картинки едут в одном коммите с данными: отмена (!отмена через
     * git revert) тогда уберёт и файлы, и ссылки на них вместе.
     * Бывает, что изменения смены сошлись в ноль (добавили запись -
     * тут же удалили): тогда коммитить нечего, и это не ошибка. */
    let committed = false;
    const anyWork = ctx.logsDirty || ctx.resDirty || ctx.buildingsDirty || ctx.imageFiles.length > 0;
    if (anyWork) {
        git(["add", LOGS_PATH, RESOURCES_PATH, ctx.bPath]);
        for (const p of ctx.imageFiles) {
            git(["add", p]);
        }
        if (!gitOk(["diff", "--cached", "--quiet"])) {
            git(["commit", "-m", BOT_COMMIT_TAG + shiftSubject(ctx)]);
            console.log("Коммит с данными: " + shiftSubject(ctx));
            committed = true;
        } else {
            console.log("Изменения сошлись в ноль - коммитить нечего");
        }
    }

    const failedReverts = [];
    for (const sha of ctx.pendingReverts) {
        try {
            git(["revert", "--no-edit", sha]);
            console.log("Отменён коммит " + sha.slice(0, 7));
        } catch (e) {
            gitOk(["revert", "--abort"]);
            failedReverts.push(sha.slice(0, 7));
            console.error("Не удалось отменить " + sha.slice(0, 7) + ": " +
                String(e.stderr || e.message).trim());
        }
    }

    if (ctx.lastId) {
        fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
        fs.writeFileSync(STATE_PATH, JSON.stringify({
            lastMessageId: ctx.lastId,
            channelId: String(CHANNEL_ID),
        }, null, 4) + "\n");
        git(["add", STATE_PATH]);
        git(["commit", "-m", STATE_COMMIT_TAG]);
    }

    const somethingNew = ctx.logsDirty || ctx.resDirty || ctx.buildingsDirty ||
        ctx.imageFiles.length > 0 || ctx.pendingReverts.length > 0 || ctx.lastId;
    if (somethingNew) {
        if (!io.gitPush()) {
            ok = false;
            lines.push("⚠️ Не смог отправить изменения в репозиторий — посмотри вкладку Actions и позови владельца.");
        } else if (committed) {
            lines.push("Изменения внесены и отправлены — сайт обновится через 1–3 минуты.");
        }
    }

    if (ctx.pendingReverts.length > failedReverts.length) {
        lines.push("Отменено изменений: " + (ctx.pendingReverts.length - failedReverts.length) + ".");
    }
    if (failedReverts.length) {
        ok = false;
        lines.push("⚠️ Не получилось отменить коммит" +
            (failedReverts.length > 1 ? "ы" : "") + " " + failedReverts.join(", ") +
            " — вероятно, файлы после бота правили руками. Нужна помощь владельца репозитория.");
    }

    return { text: lines.join("\n"), ok };
}

/* ------------------------ настоящий запуск ------------------------ */

async function main() {
    TOKEN = process.env.DISCORD_BOT_TOKEN || "";
    if (!TOKEN) fail("нет секрета DISCORD_BOT_TOKEN");
    if (!CHANNEL_ID) fail("нет переменной BOT_CHANNEL_ID");
    if (!fs.existsSync(LOGS_PATH)) fail("не найден " + LOGS_PATH + " — запускай из корня репозитория");
    if (!fs.existsSync(RESOURCES_PATH)) fail("не найден " + RESOURCES_PATH);

    console.log("Часовой пояс: " + TZ);

    git(["config", "user.name", "Журнальный бот"]);
    git(["config", "user.email", "journal-bot@users.noreply.github.com"]);

    const botUser = await api("/users/@me");
    console.log("Бот: " + botUser.username);

    const channel = await api("/channels/" + CHANNEL_ID);
    const guildId = channel.guild_id || null;
    console.log("Канал: #" + (channel.name || CHANNEL_ID));

    /* Право писать проверяем ДО чтения сообщений: если бот писать не
     * может, лучше остановиться сразу - команды останутся в канале
     * непрочитанными и выполнятся после починки, а не "сгорят" без
     * ответа. */
    const speech = await checkCanSpeak();
    if (!speech.ok) {
        console.error("");
        console.error("ОШИБКА: бот не имеет права писать в канал #" +
            (channel.name || CHANNEL_ID) + " — ответить на команды он не сможет.");
        if (speech.why) {
            console.error("(что сказал Discord: " + speech.why + ")");
        }
        console.error("");
        console.error("КАК ПОЧИНИТЬ (займёт примерно минуту):");
        console.error("  1. В Discord наведи мышь на канал и нажми шестерёнку (Изменить канал).");
        console.error("  2. Слева выбери раздел «Права доступа» (Permissions).");
        console.error("  3. Нажми «+» рядом со списком «Роли/Участники» и добавь бота.");
        console.error("  4. В списке прав найди «Отправка сообщений» (Send Messages)");
        console.error("     и включи «Разрешить» (галочка). Сохрани.");
        console.error("  5. В репозитории на вкладке Actions нажми Run workflow.");
        console.error("");
        console.error("Ничего не потерялось: команды остались в канале и выполнятся после починки.");
        process.exit(1);
    }

    /* На время смены бот показывается "В сети" - косметика, см.
     * комментарий у openPresence. */
    const presence = await openPresence();

    const state = fs.existsSync(STATE_PATH) ? loadJson(STATE_PATH) : null;
    const firstRun = !(
        state &&
        state.lastMessageId &&
        String(state.channelId || "") === String(CHANNEL_ID)
    );

    const messages = await fetchNewMessages(firstRun ? null : state.lastMessageId);
    console.log((firstRun ? "Первый запуск. " : "") + "Новых сообщений: " + messages.length);

    const io = {
        botUserId: botUser.id,
        reply: postMessage,
        react: addReaction,
        authorName: (m) => authorName(m, guildId),
        gitPush: pushWithRetry,
    };

    const ctx = createCtx();
    await handleMessages(ctx, io, messages);
    const result = finishShift(ctx, io);

    if (result.text) {
        await safeReply(io, result.text);
    }
    if (firstRun && messages.length > 0) {
        await safeReply(io, "🤖 Журнальный бот на связи! Теперь я читаю этот канал и обновляю сайт. Напиши !помощь — покажу команды.");
    } else if (process.env.GITHUB_EVENT_NAME === "workflow_dispatch" && messages.length === 0) {
        await safeReply(io, "🤖 Проверил канал — новых команд нет.");
    }

    if (replyFailures.length > 0) {
        const saved = ctx.logsDirty || ctx.resDirty || ctx.buildingsDirty || ctx.pendingReverts.length > 0;
        console.error("");
        console.error("ОШИБКА: бот не смог отправить в Discord " +
            replyFailures.length + " " +
            plural(replyFailures.length, "ответ", "ответа", "ответов") + ".");
        console.error(saved
            ? "Команды при этом выполнены и сохранены — не дошло только текстовое подтверждение."
            : "Сами данные при этом не менялись — не дошло только текстовое подтверждение.");
        for (const reason of [...new Set(replyFailures)]) {
            console.error("  Причина: " + reason);
        }
        /* Подсказка зависит от причины: 403 - нет права писать,
         * 50109 - старая версия бота с уже исправленной ошибкой. */
        const joined = replyFailures.join(" ");
        if (/403/.test(joined)) {
            console.error("Это значит, что у бота нет права «Отправка сообщений» (Send Messages)");
            console.error("в этом канале. Как выдать: настройки канала (шестерёнка) →");
            console.error("«Права доступа» → добавить бота → «Отправка сообщений» = Разрешить.");
        } else if (/50109|invalid JSON/.test(joined)) {
            console.error("Так Discord отвечал на пустой запрос — это ошибка в самой ранней");
            console.error("версии бота (текст сообщения не отправлялся). Она исправлена:");
            console.error("обнови bot/update.js по памятке КАК_ОБНОВИТЬ_БОТА.txt и запусти снова.");
        } else {
            console.error("Пришли мне эти строки с причиной — скажу, что делать.");
        }
        process.exitCode = 1;
    }
    if (!result.ok) {
        process.exitCode = 1;
    }

    closePresence(presence);
}

/* -------------------------- самопроверка -------------------------- */

/* Проверяет разбор команд и всю механику смены на настоящем
 * git-репозитории во временной папке. Discord и сеть не нужны. */
async function selfTest() {
    let passed = 0;
    const failures = [];
    const check = (name, cond) => {
        if (cond) {
            passed++;
            console.log("  ok " + name);
        } else {
            failures.push(name);
            console.log("  FAIL " + name);
        }
    };

    /* --- разбор дат --- */
    check("дата 15.01.2027", parseDate("15.01.2027") === "2027-01-15");
    check("дата 5.1", parseDate("5.1") === todayISO().slice(0, 4) + "-01-05");
    check("дата 2027-01-15", parseDate("2027-01-15") === "2027-01-15");
    check("дата 30.02 отвергнута", parseDate("30.02.2027") === null);
    check("не-дата отвергнута", parseDate("Луга") === null);

    /* --- разбор прогресса --- */
    check("прогресс 7/15", parseProgress("7/15") === "7/15");
    check("прогресс 7 / 15", parseProgress("7 / 15") === "7/15");
    check("прогресс 100%", parseProgress("100%") === "100%");
    check("прогресс 50 %", parseProgress("50 %") === "50%");
    check("прогресс 5/0 отвергнут", parseProgress("5/0") === null);
    check("прогресс мусор отвергнут", parseProgress("примерно") === null);

    /* --- разбор хвоста команд --- */
    let p = parsePayload("Луга грёз 7/15");
    check("payload: регион+прогресс", p.region === "Луга грёз" && p.progress === "7/15" && !p.date && !p.text);
    p = parsePayload("15.01.2027 Рыжие Холмы 8/15 | нашли руины");
    check("payload: дата+регион+прогресс+текст",
        p.date === "2027-01-15" && p.region === "Рыжие Холмы" && p.progress === "8/15" && p.text === "нашли руины");
    p = parsePayload("15.01.2027");
    check("payload: только дата — ошибка даты?", p.error !== undefined || p.region === undefined);
    p = parsePayload("Регион 30.02.2027");
    check("payload: кривая дата — понятная ошибка", p.error !== undefined && p.error.includes("дату"));
    p = parsePayload("Регион семь/пятнадцать");
    check("payload: регион с текстом вместо цифр", p.region === "Регион семь/пятнадцать");
    p = parseNotePayload("15.01 Нашли заброшенную дорогу");
    check("заметка: дата+текст", p.date === todayISO().slice(0, 4) + "-01-15" && p.text === "Нашли заброшенную дорогу");
    p = parseNotePayload("");
    check("заметка: пусто — ошибка", p.error !== undefined);

    /* --- склонение и вставка --- */
    check("склонение 1/2/5", plural(1, "запись", "записи", "записей") === "запись" &&
        plural(2, "запись", "записи", "записей") === "записи" &&
        plural(5, "запись", "записи", "записей") === "записей" &&
        plural(11, "запись", "записи", "записей") === "записей" &&
        plural(21, "запись", "записи", "записей") === "запись");
    const dates = [{ date: "2026-08-09" }, { date: "2026-09-10" }, { date: "2026-10-06" }];
    check("вставка задним числом", entryInsertIndex(dates, "2026-09-20") === 2);
    check("вставка свежей", entryInsertIndex(dates, "2026-12-26") === 3);

    /* --- разбор ресурсов --- */
    let r = parseResourcesArgs("");
    check("ресурсы: пусто = показать", r.info === true);
    r = parseResourcesArgs("материалы +500");
    check("ресурсы: материалы +500", r.field === "materials" && r.op === "+" && r.value === 500);
    r = parseResourcesArgs("ЗОЛОТО =10");
    check("ресурсы: регистр не важен", r.field === "gold" && r.value === 10);
    r = parseResourcesArgs("заслуги −5");
    check("ресурсы: типографский минус", r.op === "-" && r.value === 5);
    r = parseResourcesArgs("мана +5");
    check("ресурсы: неизвестный ресурс", r.error !== undefined);
    r = parseResourcesArgs("материалы плюс500");
    check("ресурсы: кривое число", r.error !== undefined);

    /* --- разбор статусов и форм построек --- */
    check("статус: построено", parseStatusWord("построено") === "built");
    check("статус: Готово", parseStatusWord("Готово") === "built");
    check("статус: ПРОЕКТ", parseStatusWord("ПРОЕКТ") === "project");
    check("статус: черновик", parseStatusWord("черновик") === "draft");
    check("статус: built по-английски", parseStatusWord("built") === "built");
    check("статус: мусор отвергнут", parseStatusWord("мусор") === null);
    check("нормализация: ё, регистр, пробелы", normRu("  ЁлКА   лес ") === "елка лес");
    check("слаг как у страницы", slugOf("Бар «Тёплого ветра»!") === "бар-тёплого-ветра");

    let f = parseFormLines(["название: Баня", "статус: построено", "", "материалы: 3 000"]);
    check("форма: поля",
        f.fields["название"] === "Баня" && f.fields["статус"] === "построено" &&
        f.fields["материалы"] === "3 000" && f.unknown.length === 0);
    f = parseFormLines(["статус: проект", "состояние: построено"]);
    check("форма: дубль поля — ошибка", f.error !== undefined);
    f = parseFormLines(["статус: проект", "военная хрень"]);
    check("форма: мусорная строка", f.unknown.length === 1);
    check("число: 3 000 = 3000", parseFormNumber("3 000") === 3000);
    check("число: 500", parseFormNumber("500") === 500);
    check("число: мусор", parseFormNumber("много") === null);

    let pv = parseParamsValue("Военное дело +1, Торговля 2");
    check("параметры: разбор",
        pv.params.length === 2 && pv.params[0].name === "Военное дело" &&
        pv.params[0].bonus === 1 && pv.params[1].name === "Торговля" && pv.params[1].bonus === 2);
    check("параметры: без числа — ошибка", parseParamsValue("Военное дело").error !== undefined);

    let s = splitStatusArg("Конюшни | построено");
    check("статус-команда: разделитель |", s.name === "Конюшни" && s.word === "построено");
    s = splitStatusArg("Госпиталь: проект");
    check("статус-команда: разделитель :", s.name === "Госпиталь" && s.word === "проект");
    check("статус-команда: без разделителя — ошибка", splitStatusArg("Конюшни построено").error !== undefined);

    /* --- разбор эффектов и новых полей --- */
    check("заголовок эффектов: активные", parseEffectsCaption("активные") === "Активные эффекты");
    check("заголовок эффектов: Пассивные", parseEffectsCaption("Пассивные") === "Пассивные эффекты");
    check("заголовок эффектов: свой", parseEffectsCaption("Добыча") === "Добыча");
    check("заголовок эффектов: свой в кавычках", parseEffectsCaption("«Особые услуги»") === "Особые услуги");
    check("заголовок эффектов: обратно в слово", captionShort("Активные эффекты") === "активные" &&
        captionShort("Добыча") === "Добыча");

    let et = parseEffectsTableLines(["Эффект | Базовый", "Отдых | 5", "", "Сон | 7"]);
    check("таблица эффектов: разбор",
        et.columns && et.columns.length === 2 && et.rows.length === 2 && et.rows[1][0] === "Сон");
    et = parseEffectsTableLines(["Эффект", "Тихие ночи"]);
    check("таблица эффектов: одна колонка без |", et.columns.length === 1 && et.rows[0][0] === "Тихие ночи");
    check("таблица эффектов: строка не той длины — ошибка",
        parseEffectsTableLines(["Эффект | Базовый", "Отдых"]).error !== undefined);
    check("таблица эффектов: пусто — ошибка", parseEffectsTableLines([]).error !== undefined);
    check("таблица эффектов: только шапка — ошибка", parseEffectsTableLines(["Эффект | База"]).error !== undefined);

    let rp = parseReqParamsValue("Достаток 3, Военное дело 2");
    check("требования-параметры: разбор",
        rp.params.length === 2 && rp.params[0].name === "Достаток" && rp.params[0].min === 3 &&
        rp.params[1].name === "Военное дело" && rp.params[1].min === 2);
    check("требования-параметры: без числа — ошибка", parseReqParamsValue("Достаток").error !== undefined);
    check("да/нет: да", parseYesNo("да") === true && parseYesNo("Нет") === false && parseYesNo("наверное") === null);

    check("картинки: тип png", imageExt({ filename: "shot.png", content_type: "image/png" }) === ".png");
    check("картинки: тип jpeg", imageExt({ filename: "shot.jpg", content_type: "image/jpeg" }) === ".jpg");
    check("картинки: по имени файла", imageExt({ filename: "shot.webp" }) === ".webp");
    check("картинки: не картинка", imageExt({ filename: "doc.pdf", content_type: "application/pdf" }) === null);

    /* --- сценарий на настоящем git-репозитории --- */
    console.log("  сценарий на git-репозитории:");
    const FIXTURE_LOGS = {
        _comment: "(тестовый образец структуры data/logs.json)",
        logs: [{
            name: "Изучение карты региона",
            image: "img/map-region.jpg",
            imageAlt: "Карта региона",
            intro: "Тестовый журнал.",
            entries: [
                { date: "2026-08-09", author: "Rubinox", region: "Луга грёз", progress: "4/15" },
                { date: "2026-09-10", author: "Rubinox", region: "Лысые холмы", progress: "11/20" },
                { date: "2026-10-06", author: "Корюшка | Тензор", region: "Луга грёз", progress: "5/15" },
            ],
        }],
    };
    const FIXTURE_RESOURCES = {
        _comment: "(тестовый образец структуры data/resources.json)",
        materials: 4500,
        gold: 2000,
        merit: 0,
        updated: "25.12.2026",
    };
    const FIXTURE_BUILDINGS = {
        _comment: "(тестовый образец структуры data/buildings.json)",
        buildings: [
            {
                name: "Бар Тёплого ветра",
                status: "built",
                params: [{ name: "Отдых", bonus: 2 }],
                effects: {
                    caption: "Активные эффекты",
                    columns: ["Эффект", "Базовый"],
                    rows: [["Временные ПЗ после отдыха", "5"]],
                },
                upgrades: [{ name: "Элитный алкоголь", status: "built" }],
            },
            {
                name: "Конюшни",
                status: "project",
                cost: { materials: 8000, gold: 8000 },
                params: [{ name: "Военное дело", bonus: 1 }],
                upgrades: [],
            },
            {
                name: "Проектная башня",
                status: "project",
                upgrades: [{ name: "Шпиль", status: "project" }],
            },
        ],
    };

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "journal-bot-test-"));
    process.chdir(dir);
    git(["init", "-q", "-b", "main"]);
    /* Как на GitHub (Linux): git не меняет переводы строк при checkout.
     * Иначе на Windows с core.autocrlf=true проверка формата файла
     * падала бы после !отмена (revert заново раскладывает файл). */
    git(["config", "core.autocrlf", "false"]);
    git(["config", "user.email", "test@test"]);
    git(["config", "user.name", "Тест"]);
    fs.mkdirSync("data", { recursive: true });
    fs.writeFileSync(LOGS_PATH, JSON.stringify(FIXTURE_LOGS, null, 4));
    fs.writeFileSync(RESOURCES_PATH, JSON.stringify(FIXTURE_RESOURCES, null, 4));
    fs.writeFileSync("data/buildings.json", JSON.stringify(FIXTURE_BUILDINGS, null, 4) + "\n");
    fs.writeFileSync("settlement.html",
        "<ul class=\"bonuses-list--camp\">\n" +
        "  <li data-param=\"Отдых\">Отдых</li>\n" +
        "  <li data-param=\"Военное дело\">Военное дело</li>\n" +
        "</ul>\n");
    fs.mkdirSync("img/settlement", { recursive: true });
    fs.writeFileSync("img/settlement/forge.jpg", "(тестовая картинка)");
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "начальное состояние (не бот)"]);

    let idSeq = 1000;
    const fake = (content, who, attachments) => ({
        id: String(idSeq++),
        content,
        attachments: attachments || [],
        author: { id: "u" + idSeq, username: who || "Тестер", global_name: who || "Тестер" },
    });

    /* Тестовая "картинка" как вложение: data:-адрес работает и в
     * Node, и скачивается тем же fetch, что и настоящие вложения */
    const PNG_1PX = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const att = (name, type, url, size) => ({
        id: String(idSeq++),
        filename: name,
        content_type: type,
        size: size || 90,
        url: url || PNG_1PX,
    });

    const makeIo = () => {
        const io = {
            botUserId: "bot-1",
            replies: [],
            reactions: [],
            reply: async (content) => { io.replies.push(content); },
            react: async (id, emoji) => { io.reactions.push([id, emoji]); },
            authorName: async (m) => m.author.global_name || m.author.username,
            gitPush: () => true,
        };
        return io;
    };

    /* Заход 1: обычные команды */
    const io1 = makeIo();
    const ctx1 = createCtx();
    const batch1 = [
        fake("!помощь"),
        fake("!запись Луга грёз 7/15"),
        fake("!запись 15.11.2026 Луга грёз 6/15"),
        fake("!ресурсы материалы +500"),
        fake("просто разговор, не команда"),
        fake("!запись Опечатка 3/3"),
        fake("!нераспознанная"),
    ];
    await handleMessages(ctx1, io1, batch1);
    const res1 = finishShift(ctx1, io1);

    let logs = loadJson(LOGS_PATH);
    let entries = logs.logs[0].entries;
    check("заход 1: записей стало 6", entries.length === 6);
    check("заход 1: свежая запись в конце",
        entries[5].region === "Опечатка" && entries[5].progress === "3/3");
    check("заход 1: запись с датой встала на место",
        entries[3].progress === "6/15" && entries[3].date === "2026-11-15" &&
        entries[4].progress === "7/15");
    check("заход 1: автор из Discord", entries[4].author === "Тестер");
    check("заход 1: сегодня подставлено", entries[5].date === todayISO());
    check("заход 1: _comment сохранён", typeof logs._comment === "string");
    check("заход 1: сводка берёт последнюю запись",
        currentStatus(entries).some(([region, e]) => region === "Луга грёз" && e.progress === "7/15"));
    let res = loadJson(RESOURCES_PATH);
    check("заход 1: материалы 5000", res.materials === 5000);
    check("заход 1: дата склада обновлена", res.updated === todayDot());
    check("заход 1: реакции V x5, X x1",
        io1.reactions.filter(([, e]) => e === "✅").length === 5 &&
        io1.reactions.filter(([, e]) => e === "❌").length === 1);
    check("заход 1: предупреждение о новом регионе",
        io1.replies.some((t) => t.includes("Опечатка") && t.includes("встречается впервые")));
    check("заход 1: сообщение об ошибке понятное",
        io1.replies.some((t) => t.includes("не знаю команду")));
    check("заход 1: коммит данных с префиксом бота",
        lastBotDataCommit() !== null);
    check("заход 1: отметка сохранена",
        loadJson(STATE_PATH).lastMessageId === batch1[batch1.length - 1].id);
    check("заход 1: итоговое сообщение есть", res1.text.includes("сайт обновится"));

    /* Заход 2: отмена последнего коммита бота */
    const io2 = makeIo();
    const ctx2 = createCtx();
    await handleMessages(ctx2, io2, [fake("!отмена", "Мастер")]);
    const res2 = finishShift(ctx2, io2);

    logs = loadJson(LOGS_PATH);
    check("заход 2: записи вернулись (3)", logs.logs[0].entries.length === 3);
    check("заход 2: склад вернулся (4500)", loadJson(RESOURCES_PATH).materials === 4500);
    check("заход 2: revert-коммит создан",
        git(["log", "--format=%s"]).split("\n").some((s) => s.startsWith("Revert \"🤖 Бот")));
    check("заход 2: больше коммитов бота с данными нет", lastBotDataCommit() === null);

    /* Заход 3: отменивать нечего */
    const io3 = makeIo();
    const ctx3 = createCtx();
    await handleMessages(ctx3, io3, [fake("!отмена", "Мастер")]);
    finishShift(ctx3, io3);
    check("заход 3: честно говорит, что нечего отменять",
        io3.replies.some((t) => t.includes("Нечего отменять")));

    /* Заход 4: откат внутри одного запуска */
    const io4 = makeIo();
    const ctx4 = createCtx();
    await handleMessages(ctx4, io4, [
        fake("!запись Холмы Три Брата 11/20"),
        fake("!ресурсы золото +1"),
        fake("!отмена"),
        fake("!заметка Нашли заброшенную дорогу"),
    ]);
    finishShift(ctx4, io4);
    logs = loadJson(LOGS_PATH);
    check("заход 4: запись до отмены не сохранилась",
        !logs.logs[0].entries.some((e) => e.region === "Холмы Три Брата"));
    check("заход 4: заметка после отмены сохранилась",
        logs.logs[0].entries.some((e) => e.text === "Нашли заброшенную дорогу"));
    check("заход 4: золото не тронуто", loadJson(RESOURCES_PATH).gold === 2000);

    /* Заход 5: исправить и удалить по номеру */
    const io5 = makeIo();
    const ctx5 = createCtx();
    await handleMessages(ctx5, io5, [
        fake("!исправить 2 12/20"),
        fake("!удалить 1"),
    ]);
    finishShift(ctx5, io5);
    logs = loadJson(LOGS_PATH);
    entries = logs.logs[0].entries;
    check("заход 5: прогресс исправлен",
        entries.some((e) => e.region === "Луга грёз" && e.progress === "12/20"));
    check("заход 5: свежая запись удалена",
        !entries.some((e) => e.text === "Нашли заброшенную дорогу"));

    /* Заход 6: постройки - список, создание, статусы, улучшения */
    const io6 = makeIo();
    const ctx6 = createCtx();
    const batch6 = [
        fake("!постройки"),
        fake("!постройка новая Кузница гномов"),
        fake("!постройка новая\nназвание: Баня у реки\nстатус: построено\nкартинка: img/settlement/forge.jpg\nописание: Место отдыха.\nматериалы: 3 000\nзолото: 500\nперсонал: 5\nпараметры: Отдых +1, Туризм +2\nзаметки: Парная по четвергам; Банщик — Грим"),
        fake("!постройка новая Кузница гномов"),
        fake("!постройка новая\nназвание: Ловушка\nхрень: 1"),
        fake("!постройка новая\nназвание: Без картинки\nкартинка: img/нету.jpg"),
        fake("!статус Конюшни | построено"),
        fake("!статус Шпиль | построено"),
        fake("!статус Баня у реки | построено"),
        fake("!улучшение новая Конюшни\nназвание: Крыша\nстатус: построено\nматериалы: 1000"),
        fake("!улучшение новая Проектная башня\nназвание: Флюгер\nстатус: построено"),
        fake("!запись Регион 5/15\nвторая строка"),
        fake("!статус Конюшни построено"),
        fake("!постройка"),
    ];
    await handleMessages(ctx6, io6, batch6);
    const res6 = finishShift(ctx6, io6);

    let bld = loadJson("data/buildings.json");
    const kuz = bld.buildings.find((b) => b.name === "Кузница гномов");
    check("заход 6: карточка одной строкой — проект",
        !!kuz && kuz.status === "project" && Array.isArray(kuz.upgrades) && kuz.upgrades.length === 0);
    const banya = bld.buildings.find((b) => b.name === "Баня у реки");
    check("заход 6: форма создана целиком",
        !!banya && banya.status === "built" && banya.image === "img/settlement/forge.jpg" &&
        banya.description === "Место отдыха." && banya.cost.materials === 3000 &&
        banya.cost.gold === 500 && banya.requirements.staff === 5);
    check("заход 6: параметры и заметки",
        banya.params.length === 2 && banya.params[1].name === "Туризм" &&
        banya.params[1].bonus === 2 && banya.notes.length === 2);
    const konyushni6 = bld.buildings.find((b) => b.name === "Конюшни");
    check("заход 6: конюшни построены",
        konyushni6.status === "built" &&
        konyushni6.upgrades.some((u) => u.name === "Крыша" && u.status === "built" && u.cost.materials === 1000));
    check("заход 6: шпилю не дали построиться раньше башни",
        bld.buildings.find((b) => b.name === "Проектная башня").upgrades.length === 1);
    check("заход 6: _comment цел", typeof bld._comment === "string");
    check("заход 6: список показал постройки и улучшения",
        io6.replies.some((t) => t.includes("Конюшни") && t.includes("Элитный алкоголь")));
    check("заход 6: дубль имени не прошёл", io6.replies.some((t) => t.includes("уже есть")));
    check("заход 6: неизвестное поле названо", io6.replies.some((t) => t.includes("хрень")));
    check("заход 6: несуществующая картинка поймана", io6.replies.some((t) => t.includes("img/нету.jpg")));
    check("заход 6: предупреждение о неизвестном параметре", io6.replies.some((t) => t.includes("Туризм")));
    check("заход 6: улучшение раньше постройки — отказ",
        io6.replies.some((t) => t.includes("раньше самой постройки")));
    check("заход 6: статус без изменений — вежливо",
        io6.replies.some((t) => t.includes("и так статус")));
    check("заход 6: перенос в обычной команде — отказ",
        io6.replies.some((t) => t.includes("одной строкой")));
    check("заход 6: статус без разделителя — подсказка",
        io6.replies.some((t) => t.includes("нужен разделитель")));
    check("заход 6: реакции V x7, X x7",
        io6.reactions.filter(([, e]) => e === "✅").length === 7 &&
        io6.reactions.filter(([, e]) => e === "❌").length === 7);
    check("заход 6: коммит с постройками в заголовке",
        git(["log", "--format=%s"]).split("\n").some((t) => t.startsWith("🤖 Бот: ") && t.includes("постройки")));
    check("заход 6: файл построек в коммите",
        git(["show", "--name-only", "--format=", lastBotDataCommit()])
            .split("\n").includes("data/buildings.json"));
    check("заход 6: итоговое сообщение есть", res6.text.includes("сайт обновится"));

    /* Заход 7: изменить и удалить */
    const io7 = makeIo();
    const ctx7 = createCtx();
    await handleMessages(ctx7, io7, [
        fake("!постройка изменить Кузница\nматериалы: 5000\nпараметры: Военное дело +2"),
        fake("!постройка изменить Баня у реки\nназвание: Банька"),
        fake("!улучшение изменить Крыша\nстатус: проект"),
        fake("!постройка удалить Б"),
        fake("!постройка удалить Проектная башня"),
        fake("!постройка удалить Коню"),
        fake("!постройка удалить Призрачная"),
    ]);
    finishShift(ctx7, io7);

    bld = loadJson("data/buildings.json");
    const kuz7 = bld.buildings.find((b) => b.name === "Кузница гномов");
    check("заход 7: стоимость обновлена", kuz7.cost.materials === 5000);
    check("заход 7: параметры заменены",
        kuz7.params.length === 1 && kuz7.params[0].name === "Военное дело" && kuz7.params[0].bonus === 2);
    check("заход 7: ответ со старым и новым значением",
        io7.replies.some((t) => t.includes("материалы: — → 5000")));
    check("заход 7: переименование запрещено",
        io7.replies.some((t) => t.includes("переименовывать нельзя")));
    check("заход 7: правка улучшения прошла",
        io7.replies.some((t) => t.includes("Крыша") && t.includes("Проект")));
    check("заход 7: неоднозначное удаление отклонено",
        io7.replies.some((t) => t.includes("подходит сразу нескольким")));
    check("заход 7: башня удалена", !bld.buildings.some((b) => b.name === "Проектная башня"));
    check("заход 7: конюшни удалены по началу имени",
        !bld.buildings.some((b) => b.name === "Конюшни"));
    check("заход 7: несуществующее — вежливо",
        io7.replies.some((t) => t.includes("не нашёл")));

    /* Заход 8: отмена внутри захода (постройки) */
    const io8 = makeIo();
    const ctx8 = createCtx();
    await handleMessages(ctx8, io8, [
        fake("!постройка новая Временная"),
        fake("!отмена"),
    ]);
    finishShift(ctx8, io8);
    bld = loadJson("data/buildings.json");
    check("заход 8: временная постройка не сохранилась",
        !bld.buildings.some((b) => b.name === "Временная"));

    /* Заход 9: отмена коммита захода 7 - всё вернётся */
    const io9 = makeIo();
    const ctx9 = createCtx();
    await handleMessages(ctx9, io9, [fake("!отмена", "Мастер")]);
    finishShift(ctx9, io9);
    bld = loadJson("data/buildings.json");
    const konyushni9 = bld.buildings.find((b) => b.name === "Конюшни");
    check("заход 9: конюшни вернулись",
        !!konyushni9 && konyushni9.status === "built" &&
        konyushni9.upgrades.some((u) => u.name === "Крыша" && u.status === "built"));
    check("заход 9: башня вернулась", bld.buildings.some((b) => b.name === "Проектная башня"));
    check("заход 9: правки кузницы откатились",
        !bld.buildings.find((b) => b.name === "Кузница гномов").cost);

    /* Заход 10: эффекты - показать, добавить, заменить, удалить */
    const io10 = makeIo();
    const ctx10 = createCtx();
    await handleMessages(ctx10, io10, [
        fake("!эффекты Бар Тёплого ветра"),
        fake("!эффекты добавить Конюшни активные\nЭффект | Базовый | Улучшенный\nОтдых конюхов | 5 | 7"),
        fake("!эффекты добавить Конюшни активные\nЭффект | Базовый | Улучшенный\nОтдых конюхов | 6 | 8"),
        fake("!эффекты добавить Конюшни пассивные\nЭффект\nТихие ночи в стойлах"),
        fake("!эффекты добавить Конюшни активные\nЭффект | Базовый\nОтдых конюхов"),
        fake("!эффекты добавить Крыша активные\nЭффект\nДержит дождь"),
        fake("!эффекты добавить Призрачная активные\nЭффект\nБукашки"),
        fake("!эффекты удалить Конюшни пассивные"),
        fake("!эффекты удалить Конюшни добыча"),
    ]);
    finishShift(ctx10, io10);

    bld = loadJson("data/buildings.json");
    const kon10 = bld.buildings.find((b) => b.name === "Конюшни");
    check("заход 10: таблица добавлена и заменена",
        Array.isArray(kon10.effects) && kon10.effects.length === 1 &&
        kon10.effects[0].caption === "Активные эффекты" &&
        kon10.effects[0].rows[0][1] === "6" && kon10.effects[0].columns.length === 3);
    check("заход 10: однострочная таблица добавлена и удалена",
        !kon10.effects.some((t) => (t.caption || "").includes("Пассивные")));
    check("заход 10: показ возвращает копируемый вид",
        io10.replies.some((t) => t.includes("!эффекты добавить") && t.includes("Эффект |")));
    const krysha10 = kon10.upgrades.find((u) => u.name === "Крыша");
    check("заход 10: эффекты улучшению добавлены командой !эффекты",
        !!krysha10 && Array.isArray(krysha10.effects) && krysha10.effects.length === 1 &&
        krysha10.effects[0].caption === "Активные эффекты" && krysha10.effects[0].rows[0][0] === "Держит дождь" &&
        io10.replies.some((t) => t.includes("Добавил таблицу «Активные эффекты» у улучшения «Крыша»")));
    check("заход 10: кривая строка поймана",
        io10.replies.some((t) => t.includes("ячейк") && t.includes("вместо")));
    check("заход 10: несуществующая постройка",
        io10.replies.some((t) => t.includes("не нашёл")));
    check("заход 10: удаление несуществующей таблицы",
        io10.replies.some((t) => t.includes("нет таблицы")));

    /* Заход 11: картинки - баннер, справка, галерея, показать, убрать */
    const io11 = makeIo();
    const ctx11 = createCtx();
    await handleMessages(ctx11, io11, [
        fake("!картинка Конюшни", "Мастер", [att("stables.png", "image/png")]),
        fake("!картинка Баня у реки справка Листовка с услугами", "Мастер", [att("listovka.jpg", "image/jpeg")]),
        fake("!картинка Баня у реки галерея Инфузии", "Мастер", [
            att("shot1.png", "image/png"), att("shot2.png", "image/png"),
        ]),
        fake("!картинка Баня у реки галерея Инфузии", "Мастер", [att("shot3.png", "image/png")]),
        fake("!картинка Конюшни", "Мастер"),
        fake("!картинка Конюшни", "Мастер", [att("archive.zip", "application/zip")]),
        fake("!картинка Конюшни", "Мастер", [att("huge.png", "image/png", PNG_1PX, 9 * 1024 * 1024)]),
        fake("!картинка Баня у реки убрать галерея Инфузии 2", "Мастер"),
        fake("!картинка Конюшни убрать баннер", "Мастер"),
    ]);
    const res11 = finishShift(ctx11, io11);

    bld = loadJson("data/buildings.json");
    const kon11 = bld.buildings.find((b) => b.name === "Конюшни");
    const banya11 = bld.buildings.find((b) => b.name === "Баня у реки");
    check("заход 11: баннер поставлен (файл на диске) и убран из JSON",
        fs.existsSync("img/settlement/конюшни.png") && kon11.image === undefined && kon11.imageAlt === undefined &&
        io11.replies.some((t) => t.includes("Поставил баннер")) &&
        io11.replies.some((t) => t.includes("Убрал баннер")));
    check("заход 11: справка с подписью",
        banya11.referenceImage.src === "img/settlement/баня-у-реки-справка.jpg" &&
        banya11.referenceImage.caption === "Листовка с услугами" &&
        fs.existsSync(banya11.referenceImage.src));
    check("заход 11: галерея создана и дополнена",
        banya11.galleries[0].title === "Инфузии" && banya11.galleries[0].images.length === 2 &&
        banya11.galleries[0].images[1].src === "img/settlement/баня-у-реки/03.png");
    check("заход 11: файлы галереи на диске",
        fs.existsSync("img/settlement/баня-у-реки/01.png") &&
        fs.existsSync("img/settlement/баня-у-реки/02.png") &&
        fs.existsSync("img/settlement/баня-у-реки/03.png"));
    check("заход 11: показать без вложения",
        io11.replies.some((t) => t.includes("Картинки «Конюшни»") && t.includes("баннер")));
    check("заход 11: не-картинка отвергнута",
        io11.replies.some((t) => t.includes("не картинка")));
    check("заход 11: большой размер отвергнут",
        io11.replies.some((t) => t.includes("много для репозитория")));
    check("заход 11: коммит с картинками в заголовке",
        git(["log", "--format=%s"]).split("\n").some((t) => t.startsWith("🤖 Бот: ") && t.includes("картинки")));
    check("заход 11: файл картинки в коммите",
        git(["show", "--name-only", "--format=", lastBotDataCommit()])
            .split("\n").some((p) => p.replace(/^"|"$/g, "").startsWith("img/settlement/")));
    check("заход 11: итоговое сообщение есть", res11.text.includes("сайт обновится"));

    /* Заход 12: отмена коммита с картинками - git revert убирает и файлы */
    const io12 = makeIo();
    const ctx12 = createCtx();
    await handleMessages(ctx12, io12, [fake("!отмена", "Мастер")]);
    finishShift(ctx12, io12);
    bld = loadJson("data/buildings.json");
    const banya12 = bld.buildings.find((b) => b.name === "Баня у реки");
    check("заход 12: файлы картинок убраны вместе с коммитом",
        !fs.existsSync("img/settlement/баня-у-реки/01.png") &&
        !fs.existsSync("img/settlement/баня-у-реки/03.png") &&
        !fs.existsSync("img/settlement/конюшни.png"));
    check("заход 12: ссылки из JSON убраны",
        banya12.referenceImage === undefined && banya12.galleries === undefined);

    /* Заход 13: отмена внутри захода убирает и файл тоже */
    const io13 = makeIo();
    const ctx13 = createCtx();
    await handleMessages(ctx13, io13, [
        fake("!картинка Кузница гномов", "Мастер", [att("forge-new.png", "image/png")]),
        fake("!отмена", "Мастер"),
    ]);
    finishShift(ctx13, io13);
    bld = loadJson("data/buildings.json");
    check("заход 13: картинка-файл убрана с диска",
        !fs.existsSync("img/settlement/кузница-гномов.png"));
    check("заход 13: баннер не прописан",
        bld.buildings.find((b) => b.name === "Кузница гномов").image === undefined);

    /* Заход 14: "Открывает" - добавить, показать, дубль, лишнее поле, удалить.
     * Добавили и удалили одно и то же - изменения сойдутся в ноль,
     * коммита не будет (и это не ошибка) */
    const io14 = makeIo();
    const ctx14 = createCtx();
    await handleMessages(ctx14, io14, [
        fake("!открывает добавить Бар Тёплого ветра\nтип: Вариант обучения\nназвание: Тренировка Первой Помощи\nзаслуги: 5000\nзаметки: Медицина +2; проверка с Преимуществом"),
        fake("!открывает Бар"),
        fake("!открывает добавить Бар Тёплого ветра\nтип: Снаряжение\nназвание: Тренировка Первой Помощи"),
        fake("!открывает добавить Бар Тёплого ветра\nтип: Снаряжение\nназвание: Набор путника\nстатус: построено"),
        fake("!открывает удалить Бар Тёплого ветра Тренировка Первой Помощи"),
        fake("!открывает удалить Бар Тёплого ветра Призрачный элемент"),
    ]);
    const res14 = finishShift(ctx14, io14);

    bld = loadJson("data/buildings.json");
    const bar14 = bld.buildings.find((b) => b.name === "Бар Тёплого ветра");
    check("заход 14: элемент добавлен и удалён",
        (bar14.unlocks === undefined || bar14.unlocks.length === 0));
    check("заход 14: дубль не прошёл",
        io14.replies.some((t) => t.includes("уже есть")));
    check("заход 14: лишнее поле поймано",
        io14.replies.some((t) => t.includes("не имеет смысла")));
    check("заход 14: показ со стоимостью",
        io14.replies.some((t) => t.includes("Вариант обучения") && t.includes("заслуги 5000")));
    check("заход 14: удаление несуществующего",
        io14.replies.some((t) => t.includes("нет «Призрачный элемент»")));
    check("заход 14: нулевые изменения - без коммита, без крика",
        !res14.text.includes("сайт обновится") && res14.ok);

    /* Заход 15: новые поля форм - требования, договоры, замещает */
    const io15 = makeIo();
    const ctx15 = createCtx();
    await handleMessages(ctx15, io15, [
        fake("!постройка новая ЦПНПК\nперсонал: 100\nдоговор: Договор о сотрудничестве с «Аванпост Север»\nдоп-условия: нет дефицита; минимум 1000 персонала\nтребует: Гильдия Магов\nтребует параметры: Достаток 3, Военное дело 2"),
        fake("!улучшение новая Бар Тёплого ветра\nназвание: Второй уровень\nпараметры: Отдых +4\nзамещает: да"),
        fake("!постройка новая Плохая\nзамещает: да"),
        fake("!улучшение изменить Второй уровень\nзамещает: наверное"),
    ]);
    finishShift(ctx15, io15);

    bld = loadJson("data/buildings.json");
    const cpnpk15 = bld.buildings.find((b) => b.name === "ЦПНПК");
    check("заход 15: договор и доп-условия записаны",
        cpnpk15.requirements.contracts.length === 1 &&
        cpnpk15.requirements.other.length === 2 &&
        cpnpk15.requirements.staff === 100);
    check("заход 15: требования-параметры записаны",
        cpnpk15.requirements.params.length === 2 && cpnpk15.requirements.params[0].min === 3);
    check("заход 15: требует постройки записано",
        cpnpk15.requirements.buildings.length === 1 && cpnpk15.requirements.buildings[0] === "Гильдия Магов");
    const bar15 = bld.buildings.find((b) => b.name === "Бар Тёплого ветра");
    check("заход 15: замещает записано у уровня",
        bar15.upgrades.some((u) => u.name === "Второй уровень" && u.paramsReplace === true));
    check("заход 15: замещает запрещено у постройки",
        io15.replies.some((t) => t.includes("только для улучшений")));
    check("заход 15: замещает не понял - подсказка",
        io15.replies.some((t) => t.includes("замещает: да") || t.includes("«замещает»")));

    /* Заход 16: убрать договор словом "нет" */
    const io16 = makeIo();
    const ctx16 = createCtx();
    await handleMessages(ctx16, io16, [
        fake("!постройка изменить ЦПНПК\nдоговор: нет"),
    ]);
    finishShift(ctx16, io16);
    bld = loadJson("data/buildings.json");
    check("заход 16: договор убран словом «нет»",
        bld.buildings.find((b) => b.name === "ЦПНПК").requirements.contracts === undefined);

    /* Заход 17: отмена возвращает договор */
    const io17 = makeIo();
    const ctx17 = createCtx();
    await handleMessages(ctx17, io17, [fake("!отмена", "Мастер")]);
    finishShift(ctx17, io17);
    bld = loadJson("data/buildings.json");
    const cpnpk17 = bld.buildings.find((b) => b.name === "ЦПНПК");
    check("заход 17: договор вернулся после отмены",
        cpnpk17.requirements.contracts.length === 1 &&
        cpnpk17.requirements.other.length === 2 &&
        bld.buildings.find((b) => b.name === "Бар Тёплого ветра").upgrades.some((u) => u.name === "Второй уровень"));



    const rawBuildings = () => fs.readFileSync("data/buildings.json", "utf8");

    /* Заход 18: карточка постройки - создать одним сообщением со всем */
    const io18 = makeIo();
    const ctx18 = createCtx();
    const kuznyaCard = [
        "!постройка Кузня на холме",
        "статус: проект",
        "описание: Маленькая кузница со старым горном.",
        "материалы: 1200",
        "золото: 300",
        "персонал: 4",
        "требует: Конюшни",
        "требует параметры: Достаток 2",
        "договор: Договор с гильдией",
        "доп-условия: нет дефицита; шаман жив",
        "параметры: Производство +1, Военное дело +1",
        "заметки: первая; вторая с \\; внутри",
        "",
        "эффекты: активные",
        "Эффект | Базовый | Улучшенный",
        "Подковы | 5 | 7",
        "",
        "эффекты: Добыча",
        "Руда | Штук в день",
        "Железо | 3",
        "",
        "открывает: Зачарование | Оружейная сталь | материалы 1000, золото 500 | редкая; по заказу",
        "",
        "улучшение: Механический горн",
        "статус: проект",
        "материалы: 4000",
        "параметры: Производство +2",
        "замещает: да",
    ].join("\n");
    await handleMessages(ctx18, io18, [
        fake("!шаблон"),
        fake(kuznyaCard, "Мастер", [att("kuznya.png", "image/png")]),
    ]);
    const res18 = finishShift(ctx18, io18);

    bld = loadJson("data/buildings.json");
    const kuznya = bld.buildings.find((b) => b.name === "Кузня на холме");
    check("заход 18: шаблон показан",
        io18.replies.some((t) => t.includes("!постройка Название постройки") && t.includes("эффекты: активные")));
    check("заход 18: создана проектом с баннером",
        !!kuznya && kuznya.status === "project" && kuznya.image === "img/settlement/кузня-на-холме.png" &&
        kuznya.imageAlt === "Кузня на холме" && fs.existsSync(kuznya.image));
    check("заход 18: общие поля записаны",
        kuznya.description === "Маленькая кузница со старым горном." &&
        kuznya.cost.materials === 1200 && kuznya.cost.gold === 300 &&
        kuznya.requirements.staff === 4 && kuznya.requirements.buildings[0] === "Конюшни" &&
        kuznya.requirements.params[0].min === 2 && kuznya.requirements.contracts.length === 1 &&
        kuznya.requirements.other.length === 2 && kuznya.params.length === 2);
    check("заход 18: заметки с экранированной точкой с запятой",
        kuznya.notes.length === 2 && kuznya.notes[1] === "вторая с ; внутри");
    check("заход 18: две таблицы эффектов",
        kuznya.effects.length === 2 && kuznya.effects[0].caption === "Активные эффекты" &&
        kuznya.effects[1].caption === "Добыча" && kuznya.effects[1].rows[0][0] === "Железо");
    check("заход 18: «Открывает» одной строкой",
        kuznya.unlocks.length === 1 && kuznya.unlocks[0].label === "Зачарование" &&
        kuznya.unlocks[0].name === "Оружейная сталь" && kuznya.unlocks[0].cost.materials === 1000 &&
        kuznya.unlocks[0].cost.gold === 500 && kuznya.unlocks[0].notes.length === 2);
    check("заход 18: улучшение со своими полями",
        kuznya.upgrades.length === 1 && kuznya.upgrades[0].name === "Механический горн" &&
        kuznya.upgrades[0].status === "project" && kuznya.upgrades[0].paramsReplace === true &&
        kuznya.upgrades[0].cost.materials === 4000 && kuznya.upgrades[0].params[0].bonus === 2);
    check("заход 18: порядок полей как у построек в файле",
        Object.keys(kuznya).join(",") === "name,status,image,imageAlt,description,cost,requirements,params,notes,effects,unlocks,upgrades" &&
        Object.keys(kuznya.upgrades[0]).join(",") === "name,status,cost,paramsReplace,params");
    const reply18 = io18.replies.find((t) => t.includes("Создал постройку"));
    check("заход 18: ответ перечисляет сделанное",
        !!reply18 && reply18.includes("Создал постройку «Кузня на холме» — Проект.") &&
        reply18.includes("баннер: img/settlement/кузня-на-холме.png") &&
        reply18.includes("таблица «Добыча»: добавлена (1 строка)") &&
        reply18.includes("улучшение «Механический горн»: добавлено — Проект") &&
        reply18.includes("Посмотреть карточку: !карточка Кузня на холме"));
    check("заход 18: предупреждение о неизвестном параметре",
        !!reply18 && reply18.includes("⚠️") && reply18.includes("параметра «Производство» нет"));
    check("заход 18: коммит и итоговое сообщение", res18.text.includes("сайт обновится"));

    /* Заход 19: карточка туда и обратно - что бот печатает, то и принимает */
    const io19 = makeIo();
    const ctx19 = createCtx();
    const cards = bld.buildings.map((b) => buildingCardText(b));
    const before19 = rawBuildings();
    await handleMessages(ctx19, io19, [
        ...cards.map((text) => fake(text)),
        fake("!карточка Бар Тёплого ветра"),
        fake("!карточка Второй уровень"),
        fake("!карточка"),
        fake("!карточка Призрачная"),
        fake("!постройка Кузня на холме"),
    ]);
    const res19 = finishShift(ctx19, io19);
    check("заход 19: каждая карточка вернулась без изменений",
        cards.length === 7 &&
        io19.replies.filter((t) => t.includes("и так всё именно так")).length === cards.length &&
        rawBuildings() === before19);
    const barCard = io19.replies.find((t) => t.startsWith("Карточка «Бар Тёплого ветра»"));
    check("заход 19: карточка напечатана в формате команды, подписи жирные",
        !!barCard && barCard.includes("!постройка Бар Тёплого ветра\n**статус:** Построено\n**параметры:** Отдых +2") &&
        barCard.includes("**эффекты: активные**\nЭффект | Базовый\nВременные ПЗ после отдыха | 5") &&
        barCard.includes("**улучшение: Элитный алкоголь**\n**статус:** Построено") &&
        barCard.includes("**улучшение: Второй уровень**\n**статус:** Проект\n**параметры:** Отдых +4\n**замещает:** да"));
    check("заход 19: улучшение показывает карточку своей постройки",
        io19.replies.some((t) => t.includes("это улучшение постройки «Бар Тёплого ветра»") &&
            t.includes("!постройка Бар Тёплого ветра")));
    check("заход 19: карточка без названия и несуществующая — подсказки",
        io19.replies.some((t) => t.includes("укажи постройку")) &&
        io19.replies.some((t) => t.includes("не нашёл «Призрачная»")));
    const kuznyaShown = io19.replies.find((t) => t.startsWith("Карточка «Кузня на холме»"));
    check("заход 19: !постройка с одним названием показывает карточку",
        !!kuznyaShown && kuznyaShown.includes("!постройка Кузня на холме\n**статус:** Проект") &&
        kuznyaShown.includes("**заметки:** первая; вторая с \\; внутри") &&
        kuznyaShown.includes("**открывает:** Зачарование | Оружейная сталь | материалы 1000, золото 500 | редкая; по заказу"));
    check("заход 19: без изменений нет ни коммита, ни крика",
        !res19.text.includes("сайт обновится") && res19.ok);

    /* Заход 20: карточка правит существующую постройку */
    const io20 = makeIo();
    const ctx20 = createCtx();
    await handleMessages(ctx20, io20, [
        fake("!постройка Кузня на холме\nстатус: построено"),
        fake("!постройка Кузня на холме\nэффекты: добыча\nРуда | Штук в день\nЖелезо | 4"),
        fake("!постройка Кузня на холме\nоткрывает: Зачарование | Оружейная сталь\nудалить"),
        fake("!постройка Кузня на холме\nоткрывает:\nтип: Вариант обучения\nназвание: Кузнечное дело\nзаслуги: 500"),
        fake("!постройка Кузня на холме\nоткрывает: Снаряжение | Аптечка | только по записи; для своих"),
        fake("!постройка Кузня на холме\nулучшение: Механический горн\nстатус: построено"),
        fake("!постройка Баня у реки\nназвание: Банька"),
        fake("!постройка Коню\nстатус: проект"),
        fake("!постройка К\nстатус: проект"),
        fake("!постройка\nназвание: Новая лавка\nстатус: проект"),
        fake("!постройка Кузня на холме\nстатус: проект\nописание: Не должно записаться"),
        fake("!постройка Проектная башня\nстатус: построено\n\nулучшение: Шпиль\nстатус: построено"),
        fake("!постройка Проектная башня\nстатус: проект"),
        fake("!постройка Призрачная"),
    ]);
    const res20 = finishShift(ctx20, io20);

    bld = loadJson("data/buildings.json");
    const kuznya20 = bld.buildings.find((b) => b.name === "Кузня на холме");
    check("заход 20: статус и таблица обновлены, регистр заголовка не тронут",
        kuznya20.status === "built" && kuznya20.effects.length === 2 &&
        kuznya20.effects[1].caption === "Добыча" && kuznya20.effects[1].rows.length === 1 &&
        kuznya20.effects[1].rows[0][1] === "4" && kuznya20.effects[0].rows[0][2] === "7");
    check("заход 20: «Открывает» удалён и добавлен блоком",
        kuznya20.unlocks.length === 2 && kuznya20.unlocks[0].label === "Вариант обучения" &&
        kuznya20.unlocks[0].name === "Кузнечное дело" && kuznya20.unlocks[0].cost.merit === 500 &&
        kuznya20.unlocks[0].notes === undefined);
    check("заход 20: третья клетка без цены - это заметка",
        kuznya20.unlocks[1].name === "Аптечка" && kuznya20.unlocks[1].cost === undefined &&
        kuznya20.unlocks[1].notes.length === 2);
    check("заход 20: улучшение построено после постройки",
        kuznya20.upgrades[0].status === "built");
    check("заход 20: ответы о правках",
        io20.replies.some((t) => t.includes("Обновил «Кузня на холме»: статус: Проект → Построено.")) &&
        io20.replies.some((t) => t.includes("таблица «Добыча»: обновлена (1 строка)")) &&
        io20.replies.some((t) => t.includes("«Открывает»: «Оружейная сталь» удалён")) &&
        io20.replies.some((t) => t.includes("- добавлено")) &&
        io20.replies.some((t) => t.includes("улучшение «Механический горн»: статус: Проект → Построено")));
    check("заход 20: переименовать карточкой нельзя",
        io20.replies.some((t) => t.includes("два разных названия")) &&
        bld.buildings.some((b) => b.name === "Баня у реки"));
    check("заход 20: начало названия не считается названием постройки",
        io20.replies.some((t) => t.includes("постройки «Коню» нет") && t.includes("!постройка Конюшни")) &&
        io20.replies.some((t) => t.includes("похожие: «Конюшни», «Кузница гномов», «Кузня на холме»")) &&
        bld.buildings.find((b) => b.name === "Конюшни").status === "built");
    check("заход 20: создание с названием строкой",
        bld.buildings.some((b) => b.name === "Новая лавка" && b.status === "project"));
    check("заход 20: карточка целиком отклонена, если что-то нельзя",
        io20.replies.some((t) => t.includes("есть построенные улучшения (Механический горн)")) &&
        kuznya20.status === "built" && kuznya20.description === "Маленькая кузница со старым горном.");
    const bashnya20 = bld.buildings.find((b) => b.name === "Проектная башня");
    check("заход 20: постройка и улучшение строятся одной карточкой",
        bashnya20.status === "built" && bashnya20.upgrades[0].status === "built" &&
        io20.replies.some((t) => t.includes("статус: Проект → Построено; улучшение «Шпиль»: статус: Проект → Построено")));
    check("заход 20: обратно в проект — отказ",
        io20.replies.some((t) => t.includes("есть построенные улучшения (Шпиль)")));
    check("заход 20: несуществующая без строк — не нашёл",
        io20.replies.some((t) => t.includes("не нашёл «Призрачная»")));
    check("заход 20: коммит и итоговое сообщение", res20.text.includes("сайт обновится"));

    /* Заход 21: ошибки в карточке не трогают данные (карточка отклоняется целиком) */
    const io21 = makeIo();
    const ctx21 = createCtx();
    const before21 = rawBuildings();
    await handleMessages(ctx21, io21, [
        fake("!постройка Конюшни\nэффекты: активные\nЭффект | Базовый | Улучшенный\nОтдых | 5 | 6\nматериалы: 1"),
        fake("!постройка Конюшни\nэффекты: активные\nЭффект | Базовый | Улучшенный\nОтдых | 5"),
        fake("!постройка Конюшни\nоткрывает: Тренировка"),
        fake("!постройка Конюшни\nоткрывает: Вариант обучения | Тренировка | пятьсот | заметка"),
        fake("!постройка Конюшни\nоткрывает:\nтип: Вариант обучения\nназвание: Тренировка\nстатус: построено"),
        fake("!постройка Конюшни\nоткрывает:\nназвание: Тренировка"),
        fake("!постройка Конюшни\nбаннер"),
        fake("!постройка Конюшни\nгалерея", "Мастер", [att("g.png", "image/png")]),
        fake("!постройка Конюшни\nулучшение: Нет такого\nудалить"),
        fake("!постройка Конюшни\nулучшение:\nстатус: построено"),
        fake("!постройка ЦПНПК\nулучшение: Новый цех\nстатус: построено"),
        fake("!постройка Конюшни\nулучшение: Крыша\nкартинка: img/settlement/forge.jpg"),
        fake("!постройка Конюшни\nэффекты: активные\nЭффект | База\nудалить"),
        fake("!постройка Конюшни\nэффекты: добыча\nЭффект\nА\n\nэффекты: Добыча\nЭффект\nБ"),
        fake("!постройка Конюшни\nхрень: 1"),
        fake("!постройка\nстатус: проект"),
        fake("!постройка Конюшни\nназвание: Иное"),
        fake("!постройка Конюшни\nэффекты: добыча\nудалить"),
        fake("!постройка Конюшни\nоткрывает: Тип | Б\nудалить"),
        fake("!постройка Конюшни\nэффекты:\nЭффект\nА"),
        fake("!постройка Конюшни\nэффекты: активные"),
        fake("!постройка Конюшни\nстатус: откуда"),
        fake("!постройка ЦПНПК\nстатус: построено\nматериалы: много"),
        fake("!постройка Конюшни\nбаннер: да"),
    ]);
    const res21 = finishShift(ctx21, io21);
    const bad21 = (text) => io21.replies.some((t) => t.includes(text));
    check("заход 21: данные не тронуты", rawBuildings() === before21);
    check("заход 21: все 24 карточки отклонены",
        io21.reactions.filter(([, e]) => e === "❌").length === 24 &&
        io21.reactions.filter(([, e]) => e === "✅").length === 0);
    check("заход 21: подсказки по каждой ошибке",
        bad21("строка «материалы: 1» выглядит как поле постройки") &&
        bad21("таблица «Активные эффекты»: строка 4 сообщения: 2 ячейки вместо 3") &&
        bad21("должно быть минимум «тип | название»") &&
        bad21("не понял цену «пятьсот»") &&
        bad21("поле «статус» для «Открывает» не имеет смысла") &&
        bad21("укажи тип") &&
        bad21("к строкам про картинки (баннер) нужно вложений: 1, а к сообщению прикреплено: 0") &&
        bad21("напиши название через двоеточие") &&
        bad21("нет улучшения «Нет такого»") &&
        bad21("укажи название улучшения") &&
        bad21("улучшение «Новый цех»: улучшение не может быть построено раньше самой постройки «ЦПНПК»") &&
        bad21("улучшение «Крыша»: у улучшений картинки не бывает") &&
        bad21("оставь только строку «удалить»") &&
        bad21("таблица «Добыча» встречается в карточке дважды") &&
        bad21("не понял строку: «хрень: 1»") &&
        bad21("Общие строки пиши до разделов") &&
        bad21("укажи название постройки") &&
        bad21("два разных названия") &&
        bad21("нет таблицы «добыча»") &&
        bad21("нет «Б»") &&
        bad21("напиши заголовок таблицы") &&
        bad21("нет таблицы - после заголовка") &&
        bad21("не понял статус «откуда»") &&
        bad21("материалы: не понял число"));
    check("заход 21: без изменений нет ни коммита, ни крика",
        !res21.text.includes("сайт обновится") && res21.ok);

    /* Заход 22: картинки карточкой - справка, галерея, баннер по умолчанию, убрать */
    const io22 = makeIo();
    const ctx22 = createCtx();
    await handleMessages(ctx22, io22, [
        fake("!постройка ЦПНПК\nсправка: Прайс-лист\nгалерея: Цеха", "Мастер", [
            att("price.jpg", "image/jpeg"), att("a.png", "image/png"), att("b.png", "image/png"),
        ]),
        fake("!постройка Баня у реки", "Мастер", [att("ban.png", "image/png"), att("banya2.png", "image/png")]),
        fake("!постройка Новая лавка\nбаннер: нет"),
        fake("!постройка Баня у реки\nбаннер: нет"),
    ]);
    const res22 = finishShift(ctx22, io22);
    bld = loadJson("data/buildings.json");
    const cpnpk22 = bld.buildings.find((b) => b.name === "ЦПНПК");
    const banya22 = bld.buildings.find((b) => b.name === "Баня у реки");
    check("заход 22: справка с подписью и галерея с названием",
        cpnpk22.referenceImage.src === "img/settlement/цпнпк-справка.jpg" &&
        cpnpk22.referenceImage.caption === "Прайс-лист" &&
        cpnpk22.galleries[0].title === "Цеха" && cpnpk22.galleries[0].images.length === 2 &&
        fs.existsSync("img/settlement/цпнпк/01.png") && fs.existsSync("img/settlement/цпнпк/02.png"));
    check("заход 22: без указаний - баннер и остаток в галерею «Галерея»",
        fs.existsSync("img/settlement/баня-у-реки.png") && banya22.galleries[0].title === "Галерея" &&
        banya22.galleries[0].images.length === 1 && banya22.description === "Место отдыха." &&
        io22.replies.some((t) => t.includes("баннер заменён: img/settlement/баня-у-реки.png")) &&
        io22.replies.some((t) => t.includes("галерея «Галерея»: +1 картинка (всего 1)")));
    check("заход 22: убрать баннер словом «нет»",
        banya22.image === undefined && banya22.imageAlt === undefined &&
        io22.replies.some((t) => t.includes("баннер: убран")));
    check("заход 22: нечего убирать - ничего не поменял",
        io22.replies.some((t) => t.includes("У «Новая лавка» и так всё именно так")));
    check("заход 22: коммит и итоговое сообщение", res22.text.includes("сайт обновится"));

    /* Заход 23: отмена внутри захода убирает картинку, добавленную карточкой */
    const io23 = makeIo();
    const ctx23 = createCtx();
    await handleMessages(ctx23, io23, [
        fake("!постройка Кузница гномов\nсправка", "Мастер", [att("kuz.png", "image/png")]),
        fake("!отмена", "Мастер"),
    ]);
    const res23 = finishShift(ctx23, io23);
    bld = loadJson("data/buildings.json");
    check("заход 23: справка не сохранилась ни в файле, ни на диске",
        bld.buildings.find((b) => b.name === "Кузница гномов").referenceImage === undefined &&
        !fs.existsSync("img/settlement/кузница-гномов-справка.png") &&
        !res23.text.includes("сайт обновится"));

    /* Заход 24: шаблон, помощь и старые команды живы рядом с карточкой */
    const io24 = makeIo();
    const ctx24 = createCtx();
    await handleMessages(ctx24, io24, [
        fake("!шаблоны"),
        fake("!постройка"),
        fake("!помощь"),
        fake("!карточка К"),
        fake("!постройка удалить Новая лавка"),
        fake("!постройка изменить Кузня на холме\nописание: Старой командой"),
        fake("!постройка новая Старая команда"),
        fake("!улучшение новая Кузница гномов\nназвание: Старое улучшение"),
        fake("!эффекты добавить Кузница гномов активные\nЭффект\nСтарая таблица"),
        fake("!улучшение Крыша\nстатус: проект"),
        fake("!постройка Конюшни\nэффекты: активные\nЭффект | Базовый | Улучшенный\nОтдых конюхов | 6 | 8"),
        fake("!постройка Кузня на холме\nоткрывает: Снаряжение | Аптечка |  | только по записи; для своих"),
    ]);
    const res24 = finishShift(ctx24, io24);
    bld = loadJson("data/buildings.json");
    check("заход 24: шаблон по !шаблоны и по пустой !постройка",
        io24.replies.filter((t) => t.includes("Карточка постройки — всё о ней одним сообщением")).length === 2);
    const help24 = io24.replies.find((t) => t.includes("**Команды бота**"));
    check("заход 24: помощь рассказывает про карточку",
        !!help24 && help24.includes("!шаблон") && help24.includes("!карточка Конюшни"));
    check("заход 24: неоднозначная карточка — список",
        io24.replies.some((t) => t.includes("подходит сразу нескольким")));
    check("заход 24: старые команды работают",
        !bld.buildings.some((b) => b.name === "Новая лавка") &&
        bld.buildings.find((b) => b.name === "Кузня на холме").description === "Старой командой" &&
        bld.buildings.some((b) => b.name === "Старая команда" && b.status === "project") &&
        bld.buildings.find((b) => b.name === "Кузница гномов").upgrades[0].name === "Старое улучшение" &&
        bld.buildings.find((b) => b.name === "Кузница гномов").effects[0].caption === "Активные эффекты");
    check("заход 24: !улучшение с переносом — по-прежнему отказ",
        io24.replies.some((t) => t.includes("одной строкой")));
    check("заход 24: та же таблица в карточке — ничего не поменял",
        io24.replies.some((t) => t.includes("У «Конюшни» и так всё именно так")) &&
        res24.text.includes("сайт обновится"));
    check("заход 24: напечатанный «Открывает» без цены принимается обратно",
        !io24.replies.some((t) => t.includes("Аптечка")) &&
        bld.buildings.find((b) => b.name === "Кузня на холме").unlocks[1].notes.length === 2);

    /* Заход 25: показанная карточка - с жирными подписями - уходит
     * обратно как есть; показанный образец из !шаблон разбирается */
    const io25 = makeIo();
    const ctx25 = createCtx();
    const shownCards = bld.buildings.map((b) => cardForShow(buildingCardText(b)));
    const before25 = rawBuildings();
    await handleMessages(ctx25, io25, shownCards.map((text) => fake(text)));
    finishShift(ctx25, io25);
    check("заход 25: карточка с жирными подписями принята обратно без изменений",
        shownCards.every((t) => t.includes("\n**статус:**")) &&
        io25.replies.filter((t) => t.includes("и так всё именно так")).length === shownCards.length &&
        rawBuildings() === before25);
    const templateShown = cardForShow(CARD_TEMPLATE);
    const templateCard = templateShown.slice(templateShown.indexOf("!постройка"), templateShown.indexOf("\n\nКак это работает:"));
    const templateParsed = parseCardLines(templateCard.split("\n").slice(1));
    check("заход 25: показанный образец - с жирными подписями и разбирается без замечаний",
        templateCard.includes("**доп. условия:** нет дефицита в поселении") &&
        templateCard.includes("**эффекты: активные**") && templateCard.includes("**открывает:** Вариант обучения") &&
        templateCard.includes("**улучшение: Второй уровень**") &&
        !templateParsed.error && templateParsed.unknown.length === 0 && templateParsed.sections.length === 3);
    const showSample = [
        "!постройка X",
        "статус: Проект",
        "описание: Текст: с двоеточием",
        "",
        "эффекты: активные",
        "Эффект | Базовый",
        "**Важно** | 5 | 7",
        "удалить",
        "открывает: Тип | Название |  | заметка",
        "улучшение: Крыша",
        "статус: проект",
    ].join("\n");
    const showExpected = [
        "!постройка X",
        "**статус:** Проект",
        "**описание:** Текст: с двоеточием",
        "",
        "**эффекты: активные**",
        "Эффект | Базовый",
        "**Важно** | 5 | 7",
        "удалить",
        "**открывает:** Тип | Название |  | заметка",
        "**улучшение: Крыша**",
        "**статус:** проект",
    ].join("\n");
    check("cardForShow: жирным - подписи полей и заголовки, таблица и «удалить» как были",
        cardForShow(showSample) === showExpected);
    check("stripCardMarks: показанная карточка читается как чистая",
        showExpected.split("\n").map(stripCardMarks).join("\n") === showSample);

    /* Заход 26: поле "доп. условия" - новое написание и все его варианты */
    const io26 = makeIo();
    const ctx26 = createCtx();
    await handleMessages(ctx26, io26, [
        fake("!постройка Кузня на холме\nдоп условия: вариант один", "Мастер"),
        fake("!постройка Кузня на холме\nдоп.условия: вариант два"),
        fake("!постройка Кузня на холме\n**доп. условия:** вариант три"),
        fake("!постройка Кузня на холме\nдоп-условия: вариант четыре"),
        fake("!постройка Кузня на холме\nдоп. условия: нет"),
    ]);
    finishShift(ctx26, io26);
    bld = loadJson("data/buildings.json");
    check("заход 26: «доп. условия» читается во всех написаниях, ответ - в новом",
        io26.replies.filter((t) => t.includes("доп. условия обновлены")).length === 4 &&
        io26.replies.some((t) => t.includes("доп. условия: убраны")) &&
        !io26.replies.some((t) => t.includes("доп-условия")) &&
        bld.buildings.find((b) => b.name === "Кузня на холме").requirements.other === undefined);

    /* Заход 27: черновики всегда в конце списка построек */
    const step27 = async (content) => {
        const io = makeIo();
        const ctx = createCtx();
        await handleMessages(ctx, io, [fake(content, "Мастер")]);
        finishShift(ctx, io);
        return io;
    };
    await step27("!постройка Образец для проверки\nстатус: черновик");
    /* название не должно начинаться со слова старой команды ("новая"),
     * иначе бот прочтёт сообщение как "!постройка новая ..." */
    await step27("!постройка Точка перед образцом\nописание: Обычная постройка.");
    bld = loadJson("data/buildings.json");
    const names27 = bld.buildings.map((b) => b.name);
    check("заход 27: новая постройка встаёт перед черновиком",
        names27[names27.length - 1] === "Образец для проверки" &&
        names27[names27.length - 2] === "Точка перед образцом");
    const io27a = await step27("!постройка Старая команда\nстатус: черновик");
    bld = loadJson("data/buildings.json");
    const names27a = bld.buildings.map((b) => b.name);
    /* оба черновика - в конце, в том порядке, в каком шли в списке */
    const expect27a = names27.filter((n) => n !== "Старая команда" && n !== "Образец для проверки")
        .concat(["Старая команда", "Образец для проверки"]);
    check("заход 27: постройка стала черновиком - уехала в конец, остальные по местам",
        io27a.replies.some((t) => t.includes("Обновил «Старая команда»")) &&
        JSON.stringify(names27a) === JSON.stringify(expect27a));
    const io27b = await step27("!постройка Старая команда\nстатус: проект");
    bld = loadJson("data/buildings.json");
    const names27b = bld.buildings.map((b) => b.name);
    const expect27b = expect27a.slice(0, -2).concat(["Старая команда", "Образец для проверки"]);
    check("заход 27: вышла из черновиков - вернулась перед образцом, черновик снова последний",
        io27b.replies.some((t) => t.includes("Обновил «Старая команда»")) &&
        JSON.stringify(names27b) === JSON.stringify(expect27b));
    check("заход 27: чистый текст карточки пишется без «доп-условия»",
        !bld.buildings.some((b) => buildingCardText(b).includes("доп-условия")));

    /* Заход 28: таблицы эффектов внутри блока улучшения */
    const io28 = makeIo();
    const ctx28 = createCtx();
    const gorn = "улучшение: Механический горн";
    await handleMessages(ctx28, io28, [
        fake("!постройка Кузня на холме\n" + gorn + "\n\nэффекты: Добыча\nРуда | Штук в день\nЖелезо | 9\n\nэффекты: активные\nЭффект\nЖарче горн"),
        fake("!постройка Кузня на холме\n" + gorn + "\n\nэффекты: Добыча\nРуда | Штук в день\nЖелезо | 9\n\nэффекты: активные\nЭффект\nЖарче горн"),
        fake("!постройка Кузня на холме\n" + gorn + "\n\nэффекты: добыча\nРуда | Штук в день\nЖелезо | 10"),
        fake("!постройка Кузня на холме\nулучшение: Механическая молот\n\nэффекты: пассивные\nЭффект\nБьёт сам"),
        fake("!постройка Кузня на холме\n" + gorn + "\nэффекты: активные\nудалить"),
        fake("!постройка Кузня на холме\n" + gorn + "\nэффекты: активные\nудалить"),
        fake("!постройка Кузня на холме\n" + gorn + "\nэффекты: активные\nЭффект | База\nТолько одна"),
        fake("!постройка Кузня на холме\n" + gorn + "\nэффекты: активные\nЭффект\nЖарче\nстатус: проект"),
        fake("!постройка Кузня на холме\n" + gorn + "\nэффекты: добыча\nЭффект\nА\nэффекты: Добыча\nЭффект\nБ"),
        fake("!постройка Кузня на холме\n" + gorn + "\nэффекты: добыча\nРуда | Штук в день\nЖелезо | 11\nудалить"),
        fake("!эффекты Механический горн"),
        fake("!эффекты удалить Механический горн добыча"),
        fake("!эффекты добавить Механическая молот активные\nЭффект\nМолот сам"),
        fake("!постройка Кузня на холме\n" + gorn + "\n\nэффекты: Добыча\nРуда | Штук в день\nЖелезо | 12"),
    ]);
    finishShift(ctx28, io28);
    bld = loadJson("data/buildings.json");
    const kuznya28 = bld.buildings.find((b) => b.name === "Кузня на холме");
    const gorn28 = kuznya28.upgrades.find((u) => u.name === "Механический горн");
    const molot28 = kuznya28.upgrades.find((u) => u.name === "Механическая молот");
    check("заход 28: две таблицы добавлены в улучшение, заменены и одна удалена",
        gorn28.effects.length === 1 && gorn28.effects[0].caption === "Добыча" &&
        gorn28.effects[0].rows[0][1] === "12" &&
        io28.replies.some((t) => t.includes("улучшение «Механический горн»: таблица «Добыча»: добавлена (1 строка)")) &&
        io28.replies.some((t) => t.includes("улучшение «Механический горн»: таблица «Активные эффекты»: удалена")));
    check("заход 28: та же карточка - ничего не поменял; регистр заголовка не тронут",
        io28.replies.some((t) => t.includes("У «Кузня на холме» и так всё именно так")) &&
        io28.replies.some((t) => t.includes("таблица «Добыча»: обновлена (1 строка)")));
    check("заход 28: новое улучшение только с таблицей",
        !!molot28 && molot28.status === "project" && molot28.effects.length === 2 &&
        molot28.effects[0].caption === "Пассивные эффекты" && molot28.effects[1].caption === "Активные эффекты" &&
        Object.keys(molot28).join(",") === "name,status,effects");
    check("заход 28: таблица самой постройки не тронута",
        kuznya28.effects.length === 2 && kuznya28.effects[1].rows[0][1] === "4");
    check("заход 28: подсказки об ошибках подписаны улучшением",
        io28.replies.some((t) => t.includes("у улучшения «Механический горн» нет таблицы «Активные эффекты»")) &&
        io28.replies.some((t) => t.includes("улучшение «Механический горн»: таблица «Активные эффекты»: строка") && t.includes("1 ячейка вместо 2")) &&
        io28.replies.some((t) => t.includes("улучшение «Механический горн»: строка «статус: проект» выглядит как поле постройки")) &&
        io28.replies.some((t) => t.includes("таблица «Добыча» встречается в блоке дважды")) &&
        io28.replies.some((t) => t.includes("улучшение «Механический горн»: в разделе «эффекты: добыча» оставь только строку «удалить»")));
    check("заход 28: !эффекты показывает и удаляет таблицу улучшения",
        io28.replies.some((t) => t.includes("Эффекты улучшения «Механический горн» (у «Кузня на холме») — 1 таблица")) &&
        io28.replies.some((t) => t.includes("Удалил таблицу «Добыча» у улучшения «Механический горн» (у «Кузня на холме»)")));
    /* карточки всех построек - туда и обратно */
    const io28b = makeIo();
    const ctx28b = createCtx();
    const cards28 = bld.buildings.map((b) => cardForShow(buildingCardText(b)));
    const before28 = rawBuildings();
    await handleMessages(ctx28b, io28b, cards28.map((text) => fake(text)));
    const res28b = finishShift(ctx28b, io28b);
    check("заход 28: карточки с таблицами улучшений возвращаются без изменений",
        io28b.replies.filter((t) => t.includes("и так всё именно так")).length === cards28.length &&
        rawBuildings() === before28 && !res28b.text.includes("сайт обновится"));
    const kuznyaCard28 = cards28.find((t) => t.startsWith("!постройка Кузня на холме"));
    check("заход 28: карточка печатает таблицы улучшения внутри его блока",
        !!kuznyaCard28 && kuznyaCard28.includes("**улучшение: Механический горн**\n") &&
        kuznyaCard28.indexOf("**улучшение: Механический горн**") < kuznyaCard28.indexOf("**эффекты: Добыча**\nРуда | Штук в день\nЖелезо | 12") &&
        kuznyaCard28.indexOf("**эффекты: Добыча**\nРуда | Штук в день\nЖелезо | 12") < kuznyaCard28.indexOf("**улучшение: Механическая молот**"));

    /* Формат файла: 4 пробела, JSON живой */
    const raw = fs.readFileSync(LOGS_PATH, "utf8");
    check("формат: 4 пробела отступа, JSON без потерь",
        raw === JSON.stringify(JSON.parse(raw), null, 4));
    const bRaw = fs.readFileSync("data/buildings.json", "utf8");
    check("формат: buildings.json без потерь (4 пробела + перенос в конце)",
        bRaw === JSON.stringify(JSON.parse(bRaw), null, 4) + "\n");

    console.log("");
    if (failures.length) {
        console.log("ПРОВАЛЕНО: " + failures.length + " (" + failures.join("; ") + ")");
        process.exitCode = 1;
    } else {
        console.log("ВСЕ ПРОВЕРКИ ПРОЙДЕНЫ: " + passed);
    }
}

/* ----------------------------- запуск ----------------------------- */

/* При обычном запуске (node bot/update.js [--test]) - работаем как
 * программа. При подключении через require - только отдаём функции
 * (так устроена самопроверка на настоящих данных). */
if (require.main === module) {
    if (process.argv.includes("--test")) {
        selfTest().catch((e) => {
            console.error(e);
            process.exit(1);
        });
    } else {
        main().catch((e) => {
            console.error("ОШИБКА: " + (e && e.message ? e.message : e));
            process.exit(1);
        });
    }
}

module.exports = {
    parseDate,
    parseProgress,
    parsePayload,
    parseNotePayload,
    parseResourcesArgs,
    parseStatusWord,
    parseFormLines,
    parseFormNumber,
    parseParamsValue,
    parseReqParamsValue,
    parseYesNo,
    parseEffectsCaption,
    captionShort,
    parseEffectsTableLines,
    splitTargetTail,
    imageExt,
    splitStatusArg,
    matchTarget,
    normRu,
    slugOf,
    buildingsPath,
    entryInsertIndex,
    currentStatus,
    entryLine,
    lastEntriesLines,
    journalStatusText,
    createCtx,
    handleMessages,
    finishShift,
    loadJson,
    checkCanSpeak,
    api,
    openPresence,
    closePresence,
    HELP_TEXT,
    CARD_TEMPLATE,
    buildingCardText,
    cardForShow,
    draftsLast,
    parseCardLines,
    planCard,
    LOGS_PATH,
    RESOURCES_PATH,
    BUILDINGS_CANDIDATES,
};
