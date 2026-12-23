// Small line drawings for choice cards. Each is a 48 by 48 drawing in the
// app's two inks: the line in the current colour, the accent in butter.
window.CardArt = (() => {
  const d = {
    contact: `<rect x="7" y="13" width="34" height="23" rx="3"/><path d="M8 15l16 12 16-12"/><path d="M36 6a5 5 0 1 0 5 7 4 4 0 0 1-5-7z" class="af"/>`,
    tip: `<path d="M13 6h15l8 8v28H13z"/><path d="M28 6v8h8"/><path d="M18 22h12M18 27h8"/><circle cx="31" cy="35" r="6" class="af"/><path d="M28.5 35l2 2 3.5-4" class="ak"/>`,
    file: `<path d="M8 16h12l3 4h17v19H8z"/><path d="M8 16v-4h11l3 4"/><path d="M24 33v-9M20 28l4-4 4 4" class="as"/>`,
    custom: `<path d="M10 14h28M10 24h28M10 34h28"/><circle cx="18" cy="14" r="3.5" class="af"/><circle cx="31" cy="24" r="3.5" class="af"/><circle cx="22" cy="34" r="3.5" class="af"/>`,
    keep: `<rect x="8" y="10" width="32" height="10" rx="2"/><rect x="8" y="22" width="32" height="10" rx="2"/><path d="M8 32v4a2 2 0 0 0 2 2h28a2 2 0 0 0 2-2v-4"/><circle cx="34" cy="15" r="1.6" class="af"/><circle cx="34" cy="27" r="1.6" class="af"/>`,
    notrace: `<path d="M30 9a14 14 0 1 0 10 22A11 11 0 0 1 30 9z" stroke-dasharray="3 3"/><circle cx="37" cy="12" r="1.4" class="af"/><circle cx="11" cy="11" r="1" class="af"/>`,
    web: `<circle cx="24" cy="24" r="15"/><path d="M9 24h30M24 9c5 5 5 25 0 30M24 9c-5 5-5 25 0 30"/><circle cx="36" cy="12" r="4" class="af"/>`,
    folder: `<path d="M7 14h13l3 4h18v20H7z"/><rect x="17" y="24" width="14" height="9" rx="1.5" class="as"/><path d="M18 25l6 4 6-4" class="as"/>`,
  };
  function svg(name) {
    const body = d[name] || d.custom;
    return `<svg class="cc-art" viewBox="0 0 48 48" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
  }
  function decorate(root = document) {
    for (const card of root.querySelectorAll(".choice-card[data-art]")) {
      if (card.querySelector(".cc-art")) continue;
      card.insertAdjacentHTML("afterbegin", svg(card.dataset.art));
      card.classList.add("with-art");
    }
  }
  return { svg, decorate };
})();
