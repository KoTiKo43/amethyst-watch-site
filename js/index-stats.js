"use strict";

/* Главная страница - число миссий в Хронике берём из data/chronicles.json */

const REPORTS_URL = "data/chronicles.json";

document.addEventListener("DOMContentLoaded", async () => {
    const counter = document.getElementById("stat-missions");

    /* Та же логика, что в js/chronicle.js: файл бывает в двух видах,
     * список вылазок достаём из любого */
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

    try {
        const response = await fetch(REPORTS_URL);
        if (!response.ok) {
            throw new Error("файл не загрузился (код " + response.status + ")");
        }

        const data = await response.json();
        const reports = extractReports(data);
        if (!reports) {
            throw new Error("в файле не нашлось списка вылазок");
        }

        counter.textContent = reports.length;
    } catch (error) {
        /* Файл не загрузился или в нём ерунда - остаётся запасное число
           из HTML. На Главной нет строки статуса, поэтому причину пишем
           в консоль */
        console.warn("Число миссий оставлено запасным:", error);
    }
});
