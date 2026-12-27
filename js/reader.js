"use strict";

/* Размер текста по выбору читателя.
 *
 * Подключается на каждой странице в <head> без defer: запомненный
 * размер применяется до первой отрисовки, страница не мигает.
 *
 * Четыре ступени задают размер корня <html> (14, 16, 18, 20 px).
 * Весь текст сайта посчитан в rem, поэтому растёт и уменьшается
 * вместе с корнем. Выбор браузер помнит (localStorage) - на всех
 * страницах один и тот же.
 *
 * Кнопки лежат в шапке: блок .text-size, у каждой кнопки своя
 * ступень в data-size.
 */

const TEXT_SIZE_KEY = "amethyst-watch:text-size";
const TEXT_SIZES = [14, 16, 18, 20];
const TEXT_SIZE_DEFAULT = 16;

/* Запомненная ступень или обычная: если в хранилище чужое значение
 * или хранилище закрыто */
function readTextSize() {
    try {
        const value = Number(window.localStorage.getItem(TEXT_SIZE_KEY));
        return TEXT_SIZES.includes(value) ? value : TEXT_SIZE_DEFAULT;
    } catch (error) {
        return TEXT_SIZE_DEFAULT;
    }
}

function applyTextSize(size) {
    document.documentElement.style.fontSize = size + "px";
}

let textSize = readTextSize();
applyTextSize(textSize);

document.addEventListener("DOMContentLoaded", () => {
    const buttons = document.querySelectorAll(".text-size__btn");

    // Какая ступень выбрана: подсветка и состояние для скринридера
    function showCurrent() {
        buttons.forEach((button) => {
            const on = Number(button.dataset.size) === textSize;
            button.classList.toggle("is-active", on);
            button.setAttribute("aria-pressed", on ? "true" : "false");
        });
    }

    buttons.forEach((button) => {
        button.addEventListener("click", () => {
            textSize = Number(button.dataset.size);
            applyTextSize(textSize);
            try {
                window.localStorage.setItem(TEXT_SIZE_KEY, String(textSize));
            } catch (error) {
                // Запомнить не вышло: размер действует, пока открыта страница
            }
            showCurrent();
        });
    });

    showCurrent();
});
