"use strict";

/* Хроника Дозора - карточки вылазок из data/chronicles.json.
 *
 * Файл данных понимается в двух видах:
 *   1) { "reports": [ ... ] } - простой (рекомендуется);
 *   2) { "/api/reports": { "get": { "reports": [ ... ] } } } -
 *      старый учебный формат - тоже работает, ничего менять
 *      не обязательно.
 */

const FEED_URL = "data/chronicles.json";

document.addEventListener("DOMContentLoaded", () => {
    const feed = document.getElementById("feed-body");
    const status = document.getElementById("feed-status");
    const log = document.getElementById("reports-log");
    const logBody = document.getElementById("reports-body");

    // Достаём массив вылазок из данных любого из двух видов
    function extractReports(data) {
        if (data && Array.isArray(data.reports)) {
            return data.reports;
        }
        const nested = data && data["/api/reports"];
        const get = nested && (nested.get || nested.GET);
        if (get && Array.isArray(get.reports)) {
            return get.reports;
        }
        return null;
    }

    /* "17.07.2026" -> 20260717 - для сортировки от свежих к старым.
     * Нераспознанная дата считается самой старой. */
    function dateKey(value) {
        const m = String(value || "").match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})/);
        return m
            ? Number(m[3]) * 10000 + Number(m[2]) * 100 + Number(m[1])
            : 0;
    }

    // Одна карточка вылазки через DOM методы
    function buildCard(report) {
        const card = document.createElement("article");
        card.className = "mission-card";

        // Шапка: название операции и дата проведения
        const head = document.createElement("header");
        head.className = "mission-card__head";

        const title = document.createElement("h3");
        title.className = "mission-card__title";
        title.textContent = report.title || "Вылазка без названия";
        head.append(title);

        const date = document.createElement("p");
        date.className = "mission-card__date";
        date.textContent = report.date || "дата не указана";
        head.append(date);

        card.append(head);

        // Длительность проведения
        if (report.duration) {
            const duration = document.createElement("p");
            duration.className = "mission-card__meta";
            duration.textContent = "Длительность: " + report.duration;
            card.append(duration);
        }

        // Участники вылазки
        const crew = document.createElement("div");
        crew.className = "mission-card__crew";
        const crewLabel = document.createElement("span");
        crewLabel.className = "mission-card__crew-label";
        crewLabel.textContent = "Участники вылазки:";
        crew.append(crewLabel);

        for (const name of report.participants || []) {
            const chip = document.createElement("span");
            chip.className = "mission-card__chip";
            chip.textContent = name;
            crew.append(chip);
        }
        card.append(crew);

        // Краткая сводка
        const summary = document.createElement("div");
        summary.className = "mission-card__summary";
        const summaryTitle = document.createElement("h4");
        summaryTitle.textContent = "Краткая сводка";
        summary.append(summaryTitle);

        const summaryList = document.createElement("ul");
        for (const item of report.summary || []) {
            const li = document.createElement("li");
            li.textContent = item;
            summaryList.append(li);
        }
        summary.append(summaryList);
        card.append(summary);

        /* Хроника в нестрогом стиле
           Строки, начинающиеся с "## ", становятся подзаголовками,
           всё остальное пишется абзацами. Свёрнута в details, а внутри
           лежит листом - блок paper (рамка "бумага игрового мира") */
        if (Array.isArray(report.chronicle) && report.chronicle.length > 0) {
            const chronicle = document.createElement("details");
            chronicle.className = "mission-card__chronicle";

            const summaryLine = document.createElement("summary");
            summaryLine.textContent = "Хроника вылазки";
            chronicle.append(summaryLine);

            const sheet = document.createElement("div");
            sheet.className = "paper";

            for (const line of report.chronicle) {
                if (line.startsWith("## ")) {
                    const heading = document.createElement("h5");
                    heading.textContent = line.slice(3);
                    sheet.append(heading);
                } else {
                    const paragraph = document.createElement("p");
                    paragraph.textContent = line;
                    sheet.append(paragraph);
                }
            }
            chronicle.append(sheet);
            card.append(chronicle);
        }

        return card;
    }

    // Строка журнала: одна вылазка - одна строка таблицы
    function buildLogRow(report) {
        const row = document.createElement("tr");

        const participants = Array.isArray(report.participants)
            ? report.participants.join(", ")
            : "";

        // [класс выравнивания, текст] в порядке колонок журнала
        const cells = [
            ["ta-l", report.title || "Вылазка без названия"],
            ["ta-c", report.date || "дата не указана"],
            ["ta-r", report.duration || "—"],
            ["ta-l", participants || "—"],
        ];

        for (const [align, text] of cells) {
            const cell = document.createElement("td");
            cell.className = align;
            cell.textContent = text;
            row.append(cell);
        }

        return row;
    }

    // Журнал показываем, только когда есть что показывать
    function renderLog(reports) {
        log.hidden = reports.length === 0;
        logBody.replaceChildren();

        for (const report of reports) {
            logBody.append(buildLogRow(report));
        }
    }

    function renderReports(reports) {
        feed.replaceChildren(); // долой старые карточки!
        renderLog(reports);

        if (reports.length === 0) {
            const empty = document.createElement("p");
            empty.className = "chronicle-feed__empty";
            empty.textContent = "Записей пока нет — Разведчики ещё в поле.";
            feed.append(empty);
            return;
        }

        for (const report of reports) {
            feed.append(buildCard(report));
        }
    }

    /* Главная функция: читаем файл данных один раз при открытии
     * страницы. Записи меняются только вместе с сайтом, так что
     * перечитывать их в фоне не для чего. */
    async function loadReports() {
        status.textContent = "Загружаем записи…";
        status.className = "chronicle-feed__status";

        try {
            const response = await fetch(FEED_URL);
            if (!response.ok) {
                throw new Error("файл не загрузился (код " + response.status + ")");
            }

            const data = await response.json();

            const reports = extractReports(data);
            if (
                !reports ||
                reports.some((report) => report === null || typeof report !== "object")
            ) {
                throw new Error("в файле не нашлось списка вылазок");
            }

            // Свежие вылазки - наверх: и в карточках, и в журнале
            const sorted = reports.slice().sort(
                (a, b) =>
                    dateKey(b.date) - dateKey(a.date) || (b.id || 0) - (a.id || 0),
            );

            renderReports(sorted);

            status.textContent = sorted.length
                ? "Записей: " + sorted.length +
                  " · последняя вылазка: " + (sorted[0].date || "дата не указана")
                : "Записей пока нет";
            status.className =
                "chronicle-feed__status chronicle-feed__status--ok";
        } catch (error) {
            // Сюда приводит любой throw выше или отказ сети
            status.textContent =
                "Не вышло прочитать хронику: " + (error.message || error) +
                ". Попробуй обновить страницу; если не поможет - " +
                "загляни в data/chronicles.json.";
            status.className =
                "chronicle-feed__status chronicle-feed__status--error";
        }
    }

    loadReports();
});
