(function () {
  "use strict";

  var HELLO_POINTS = [[318,396],[340,386],[362,373],[385,353],[404,330],[416,305],[425,278],[429,254],[422,239],[405,234],[392,243],[386,262],[381,290],[378,320],[375,350],[371,380],[368,404,1],[378,384],[393,355],[403,335],[409.6,328.2],[417.9,326],[424,326],[432.2,328.2],[438.3,334.2],[440.5,342.5],[440,355],[438,380],[442,402],[455,412],[472,413],[490,404],[512,390],[533,372],[544,350],[540,330],[522,318],[502,322],[490,342],[489,370],[498,397],[514,412],[535,414],[557,406],[578,392],[599,370],[623,337],[639,305],[650,272],[651,248],[641,237],[626,236],[610,248],[602,275],[598,310],[596,350],[598,385],[607,406],[625,411],[650,407],[669,401],[684,387],[704,347],[725,300],[739,265],[739,247],[730,237],[714,236],[699,248],[691,272],[687,310],[685,350],[688,385],[698,408],[718,412],[739,403],[755,389],[767,363],[777,337],[795,323],[815,322],[835,333],[845,355],[843,383],[830,402],[808,407],[786,400],[772,382],[768,360],[774,338],[790,325],[812,320],[838,324],[857,331],[873,326],[888,317]].map(function (point) {
    return [point[0] - 300, point[1] - 410];
  });

  function buildHelloPath() {
    var first = HELLO_POINTS[0];
    var path = "M" + first[0].toFixed(2) + " " + first[1].toFixed(2);
    for (var i = 1; i < HELLO_POINTS.length - 1; i++) {
      var current = HELLO_POINTS[i];
      var next = HELLO_POINTS[i + 1];
      var midX = (current[0] + next[0]) / 2;
      var midY = (current[1] + next[1]) / 2;
      path += " Q" + current[0].toFixed(2) + " " + current[1].toFixed(2) + " " + midX.toFixed(2) + " " + midY.toFixed(2);
    }
    var last = HELLO_POINTS[HELLO_POINTS.length - 1];
    return path + " L" + last[0].toFixed(2) + " " + last[1].toFixed(2);
  }

  function play() {
    if (document.hidden || (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches)) return;
    if (document.querySelector(".tc-hello-intro")) return;

    var intro = document.createElement("div");
    intro.className = "tc-hello-intro";
    intro.setAttribute("data-theme", document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark");
    intro.setAttribute("aria-hidden", "true");
    intro.innerHTML = '<div class="tc-hello-copy"><svg class="tc-hello-word" viewBox="0 -200 620 230" focusable="false"><path d="' + buildHelloPath() + '" pathLength="1" /></svg><span class="tc-hello-caption">Добро пожаловать в Таймкод</span></div><div class="tc-hello-progress" aria-hidden="true"></div>';
    document.body.appendChild(intro);

    // Keep the word visible by default. Animate only once the stylesheet is ready.
    if (window.getComputedStyle(intro).position !== "fixed") { intro.remove(); return; }
    var compact = window.matchMedia && window.matchMedia("(max-width: 600px)").matches;
    var timers = [];
    function finish() {
      timers.forEach(function (timer) { window.clearTimeout(timer); });
      document.removeEventListener("visibilitychange", onVisibility);
      intro.remove();
    }
    function onVisibility() { if (document.hidden) finish(); }
    document.addEventListener("visibilitychange", onVisibility);
    // Two frames allow the initial state to paint before starting the stroke.
    window.requestAnimationFrame(function () {
      window.requestAnimationFrame(function () {
        if (!intro.isConnected || document.hidden) { finish(); return; }
        intro.classList.add("tc-hello-intro--playing");
        timers.push(window.setTimeout(function () { intro.classList.add("tc-hello-intro--lift"); }, compact ? 1650 : 2640));
        timers.push(window.setTimeout(finish, compact ? 2350 : 3600));
      });
    });
    // Also remove the overlay if animation frames never arrive.
    timers.push(window.setTimeout(finish, 4500));
  }

  window.TimecodeHello = { play: play };
})();
