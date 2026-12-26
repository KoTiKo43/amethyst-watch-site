#!/usr/bin/env node
"use strict";

/* ==================================================================
 * ЖУРНАЛЬНЫЙ БОТ "АМЕТИСТОВЫЙ ДОЗОР"
 *
 * Как это работает. Скрипт:
 *
 *   1. читает из Discord новые сообщения канала для команд;
 *   2. выполняет их (!запись, !ресурсы, !постройка и т.д.), правя
 *      data/logs.json, data/resources.json и data/buildings.json;
 *   3. делает коммит и отправляет его в репозиторий — после этого
 *      GitHub Pages сам пересобирает сайт;
 *   4. отвечает в канале: реакция "V" на выполненную команду,
 *      "X" на ошибку, плюс сообщение с пояснением.
 *
 *   Перед работой бот проверяет, что ему разрешено писать в канал.
 *   Если нет — останавливается с подсказкой, как выдать право, а
 *   команды остаются в канале непрочитанными и выполнятся после
 *   починки (поэтому они не "сгорают" молча, без ответа).
 *
 *   Если ответить не удалось уже по ходу работы — бот не молчит:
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
 *
 * Чтобы одно и то же сообщение не выполнялось дважды, скрипт
 * хранит в bot/state.json отметку (id последнего обработанного
 * сообщения).
 *
 * Отмена (!отмена) устроена через git revert: бот находит свой
 * последний коммит с данными и делает обратный коммит, поэтому
 * ручные правки файлов позже не затираются.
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
};
const FIELD_KEYS_RU = "название, статус, картинка, описание, материалы, золото, заслуги, персонал, параметры, заметки, требует";
const FIELD_BY_ALIAS = {};
for (const [key, aliases] of Object.entries(FIELD_ALIASES)) {
    FIELD_BY_ALIAS[normRu(key)] = key;
    for (const a of aliases) FIELD_BY_ALIAS[normRu(a)] = key;
}

/* Строки формы (всё после первой строки команды). Возвращает
 * { fields: {поле: значение}, unknown: [строки] } либо { error }. */
function parseFormLines(lines) {
    const fields = {};
    const unknown = [];
    for (const raw of lines) {
        const line = String(raw).replace(/\r/g, "").trim();
        if (!line) continue;
        const m = line.match(/^([^:]{1,40}?)\s*:\s*(.*)$/);
        const key = m ? FIELD_BY_ALIAS[normRu(m[1])] : null;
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

/* Число из значения формы: "3000", "3 000", "1.5". Не число - null. */
function parseFormNumber(value) {
    const cleaned = String(value).replace(/\s+/g, "").replace(",", ".");
    if (!/^-?\d+(\.\d+)?$/.test(cleaned)) return null;
    return Number(cleaned);
}

function numberErrorText(field, value) {
    return field + ": не понял число «" + value + "» — пример: 3000 (можно с пробелами: 3 000)";
}

/* Параметры лагеря: "Военное дело +1, Торговля +1" -> массив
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
        /* settlement.html рядом нет — проверка имён просто не сработает */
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

/* !статус Название | статус — разделителем может быть | или :,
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
    if (hasReq) patch.requirements = req;

    if (fields["параметры"] !== undefined) {
        const parsed = parseParamsValue(fields["параметры"]);
        if (parsed.error) return { error: parsed.error };
        for (const p of parsed.params) paramWarning(p.name, warnings);
        patch.params = parsed.params;
    }

    if (fields["заметки"] !== undefined && fields["заметки"] !== "") {
        patch.notes = fields["заметки"].split(";").map((s) => s.trim()).filter(Boolean);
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

/* ------------------ статус «В сети» на время смены ----------------- */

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

/* Конец смены: аккуратно закрываем соединение, бот снова «не в сети». */
function closePresence(closer) {
    if (!closer) return;
    closer.stopTimers();
    if (closer.ws) {
        try {
            closer.ws.close(1000, "смена окончена");
        } catch { /* уже закрыто — не страшно */ }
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
        changes: [],
        counts: { added: 0, edited: 0, deleted: 0, resources: 0, buildings: 0 },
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

function saveBuildings(ctx) {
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
    "**Постройки:**",
    "!постройки — список построек и улучшений",
    "!статус Конюшни | построено — быстрый статус (построено / проект / черновик)",
    "!постройка новая Кузница — карточка-проект одной строкой",
    "!постройка новая + поля с новых строк (перенос строки — Shift+Enter):",
    "название: Кузница",
    "статус: проект",
    "картинка: img/settlement/имя.jpg",
    "описание: текст",
    "материалы: 3000",
    "золото: 500",
    "персонал: 10",
    "параметры: Военное дело +1, Торговля +1",
    "заметки: одна; вторая",
    "требует: Каменный карьер, Кузница",
    "!постройка изменить Конюшни + те же поля (кроме названия)",
    "!постройка удалить Конюшни",
    "!улучшение новая Система укреплений + поля (название, статус, материалы...)",
    "",
    "!отмена — отменить последнее изменение бота",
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

    /* "!постройка/!улучшение новая|изменить" - единственные команды,
     * понимающие поля на следующих строках (форма). */
    const owner = (name === "постройка" || name === "улучшение") ? name : null;
    const sub = owner ? (rest.split(/\s+/)[0] || "").toLowerCase() : "";
    const isFormCommand = !!owner && ["новая", "новую", "новый", "добавить", "добавь",
        "изменить", "поменять", "обновить", "обнови", "поправить"].includes(sub);

    if (hasForm && !isFormCommand) {
        await commandError(io, message,
            "команда должна быть одной строкой, без переносов (поля с новых строк понимают только !постройка и !улучшение)");
        return;
    }

    switch (name) {
        case "помощь":
        case "help":
        case "команды":
            await safeReact(io, message.id, "✅");
            await safeReply(io, HELP_TEXT);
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
            if (["новая", "новую", "новый", "добавить", "добавь"].includes(sub)) {
                return name === "улучшение"
                    ? upgradeNewCommand(ctx, io, message, subRest, formLines)
                    : buildingNewCommand(ctx, io, message, subRest, formLines);
            }
            if (["изменить", "поменять", "обновить", "обнови", "поправить"].includes(sub)) {
                return targetEditCommand(ctx, io, message, subRest, formLines);
            }
            if (["удалить", "снести", "убрать", "убери"].includes(sub)) {
                return targetDeleteCommand(ctx, io, message, subRest);
            }
            await commandError(io, message,
                name === "улучшение"
                    ? "примеры: !улучшение новая Система укреплений (потом поля с новых строк), !улучшение изменить Шпиль, !улучшение удалить Шпиль — подробности в !помощь"
                    : "примеры: !постройки, !постройка новая Кузница, !постройка изменить Конюшни, !постройка удалить Конюшни — подробности в !помощь");
            return;
        }

        case "статус":
            return statusCommand(ctx, io, message, rest);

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

function badStatusError(io, message, word) {
    return commandError(io, message,
        "не понял статус «" + word + "» — напиши: построено, проект или черновик");
}

function unknownFieldsError(io, message, unknown) {
    return commandError(io, message,
        "не понял " + (unknown.length === 1 ? "строку" : "строки") + ": " +
        unknown.map((s) => "«" + s + "»").join(", ") +
        ".\nПоля, которые я понимаю: " + FIELD_KEYS_RU +
        ".\nКаждое поле — с новой строки, например: статус: построено");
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
    const obj = t.kind === "building" ? t.building : t.upgrade;
    const what = t.kind === "building"
        ? "«" + t.name + "»"
        : "улучшение «" + t.name + "» (у «" + t.building.name + "»)";

    const diffs = [];
    const warnings = [];

    if (fields["статус"] !== undefined) {
        const next = parseStatusWord(fields["статус"]);
        if (!next) return badStatusError(io, message, fields["статус"]);
        const problem = statusChangeProblem(t, next);
        if (problem) return commandError(io, message, problem);
        if (obj.status !== next) {
            diffs.push("статус: " + (STATUS_RU[obj.status] || obj.status || "—") + " → " + STATUS_RU[next]);
        }
        obj.status = next;
    }

    if (fields["картинка"] !== undefined) {
        if (t.kind === "upgrade") {
            return commandError(io, message, "у улучшений картинки не бывает — убери строку «картинка»");
        }
        const v = fields["картинка"];
        if (["нет", "без", "нету", "-", "—"].includes(normRu(v))) {
            if (obj.image !== undefined) diffs.push("картинка: убрана");
            delete obj.image;
        } else {
            if (!checkImagePath(v)) {
                return commandError(io, message,
                    "картинки «" + v + "» нет в репозитории — проверь путь (например: img/settlement/имя.jpg) или напиши «картинка: нет», чтобы убрать");
            }
            if (obj.image !== v) diffs.push("картинка: " + (obj.image || "—") + " → " + v);
            obj.image = v;
        }
    }

    if (fields["описание"] !== undefined) {
        if (obj.description !== fields["описание"]) diffs.push("описание обновлено");
        obj.description = fields["описание"];
    }

    for (const pair of [["материалы", "materials"], ["золото", "gold"], ["заслуги", "merit"]]) {
        if (fields[pair[0]] === undefined) continue;
        const n = parseFormNumber(fields[pair[0]]);
        if (n === null) return commandError(io, message, numberErrorText(pair[0], fields[pair[0]]));
        if (n < 0) return commandError(io, message, pair[0] + ": отрицательное число нельзя");
        if (!obj.cost) obj.cost = {};
        const old = obj.cost[pair[1]];
        if (old !== n) diffs.push(pair[0] + ": " + (old === undefined ? "—" : old) + " → " + n);
        obj.cost[pair[1]] = n;
    }

    if (fields["персонал"] !== undefined) {
        const n = parseFormNumber(fields["персонал"]);
        if (n === null) return commandError(io, message, numberErrorText("персонал", fields["персонал"]));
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
        if (!obj.requirements) obj.requirements = {};
        obj.requirements.buildings = names;
        diffs.push("требует постройки: " + (names.length ? names.join(", ") : "нет"));
    }

    if (fields["параметры"] !== undefined) {
        const parsed = parseParamsValue(fields["параметры"]);
        if (parsed.error) return commandError(io, message, parsed.error);
        for (const p of parsed.params) paramWarning(p.name, warnings);
        const oldLine = paramsLine(obj.params);
        obj.params = parsed.params;
        if (oldLine !== paramsLine(obj.params)) {
            diffs.push("параметры: " + (oldLine || "—") + " → " + (paramsLine(obj.params) || "—"));
        }
    }

    if (fields["заметки"] !== undefined) {
        const notes = fields["заметки"] === ""
            ? []
            : fields["заметки"].split(";").map((s) => s.trim()).filter(Boolean);
        if (notes.length === 0) delete obj.notes;
        else obj.notes = notes;
        diffs.push("заметки обновлены");
    }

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

async function undoCommand(ctx, io, message) {
    /* Сначала откатываем то, что сделано в ЭТОМ же запуске: файлы
     * просто возвращаются к исходному виду, коммитить нечего. */
    if (ctx.logsDirty || ctx.resDirty || ctx.buildingsDirty) {
        const rolled = ctx.changes.length;
        ctx.logs = structuredClone(ctx.pristine.logs);
        ctx.resources = structuredClone(ctx.pristine.resources);
        writeJson(LOGS_PATH, ctx.logs, ctx.tails[LOGS_PATH]);
        writeJson(RESOURCES_PATH, ctx.resources, ctx.tails[RESOURCES_PATH]);
        if (ctx.buildingsDirty && ctx.buildings !== null) {
            ctx.buildings = structuredClone(ctx.pristine.buildings);
            writeJson(ctx.bPath, ctx.buildings, ctx.tails[ctx.bPath]);
        }
        ctx.logsDirty = false;
        ctx.resDirty = false;
        ctx.buildingsDirty = false;
        ctx.changes = [];
        ctx.counts = { added: 0, edited: 0, deleted: 0, resources: 0, buildings: 0 };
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
    if (!bits.length) bits.push("обновление данных");
    return bits.join(", ");
}

/* Финал смены: коммит данных, отмена накопленных !отмена, коммит
 * отметки, общий push. Возвращает { text, ok } для итогового
 * сообщения в канал. */
function finishShift(ctx, io) {
    const lines = [];
    let ok = true;

    if (ctx.logsDirty || ctx.resDirty || ctx.buildingsDirty) {
        git(["add", LOGS_PATH, RESOURCES_PATH, ctx.bPath]);
        git(["commit", "-m", BOT_COMMIT_TAG + shiftSubject(ctx)]);
        console.log("Коммит с данными: " + shiftSubject(ctx));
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

    const somethingNew = ctx.logsDirty || ctx.resDirty || ctx.buildingsDirty || ctx.pendingReverts.length > 0 || ctx.lastId;
    if (somethingNew) {
        if (!io.gitPush()) {
            ok = false;
            lines.push("⚠️ Не смог отправить изменения в репозиторий — посмотри вкладку Actions и позови владельца.");
        } else if (ctx.logsDirty || ctx.resDirty || ctx.buildingsDirty) {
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

    /* На время смены бот показывается «В сети» — косметика, см.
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
    const fake = (content, who) => ({
        id: String(idSeq++),
        content,
        author: { id: "u" + idSeq, username: who || "Тестер", global_name: who || "Тестер" },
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

    /* Заход 6: постройки — список, создание, статусы, улучшения */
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
    check("заход 6: реакции V x6, X x8",
        io6.reactions.filter(([, e]) => e === "✅").length === 6 &&
        io6.reactions.filter(([, e]) => e === "❌").length === 8);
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

    /* Заход 9: отмена коммита захода 7 — всё вернётся */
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

/* При обычном запуске (node bot/update.js [--test]) — работаем как
 * программа. При подключении через require — только отдаём функции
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
    LOGS_PATH,
    RESOURCES_PATH,
    BUILDINGS_CANDIDATES,
};
