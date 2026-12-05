(function () {
  "use strict";

  function play() {
    if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    if (document.querySelector(".tc-hello-intro")) return;

    var intro = document.createElement("div");
    intro.className = "tc-hello-intro";
    intro.setAttribute("data-theme", document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark");
    intro.setAttribute("aria-hidden", "true");
    intro.innerHTML = '<div class="tc-hello-glow"></div><div class="tc-hello-copy"><span class="tc-hello-word">Hello</span><span class="tc-hello-caption">Добро пожаловать в Таймкод</span></div><div class="tc-hello-progress" aria-hidden="true"></div>';
    document.body.appendChild(intro);

    window.setTimeout(function () {
      intro.classList.add("tc-hello-intro--lift");
    }, 1880);
    window.setTimeout(function () {
      intro.remove();
    }, 2660);
  }

  window.TimecodeHello = { play: play };
})();
