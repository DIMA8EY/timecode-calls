(function () {
  "use strict";

  function node(tag, className, value) {
    var item = document.createElement(tag);
    if (className) item.className = className;
    if (value != null) item.textContent = value;
    return item;
  }

  function start(options) {
    var steps = options.steps || [];
    if (!steps.length) return function () {};
    if (window.TimecodeTour.active) window.TimecodeTour.active(false);
    var index = 0, closed = false, timer = null, audio = new Audio(), voiceOn = true, audioMap = {};
    var previousFocus = document.activeElement;
    var mask = node("div", "tour-mask");
    var spot = node("div", "tour-spot");
    var bubble = node("section", "tour-bubble");
    bubble.setAttribute("role", "dialog");
    bubble.setAttribute("aria-modal", "true");
    bubble.setAttribute("aria-label", "Экскурсия по кабинету");
    var kicker = node("span", "tour-kicker", "ЭКСКУРСИЯ ПО КАБИНЕТУ");
    var count = node("span", "tour-count");
    var top = node("div", "tour-top");
    var closeButton = node("button", "tour-close", "×");
    closeButton.type = "button"; closeButton.setAttribute("aria-label", "Закрыть экскурсию");
    top.append(kicker, closeButton);
    var title = node("h2", "tour-title");
    var copy = node("p", "tour-copy");
    var voice = node("button", "tour-voice", "▶ Слушать голос");
    voice.type = "button"; voice.hidden = true;
    var progress = node("div", "tour-progress");
    var bar = node("span", "tour-progress-bar"); progress.append(bar);
    var back = node("button", "btn ghost sm", "Назад"); back.type = "button";
    var next = node("button", "btn sm", "Далее"); next.type = "button";
    var actions = node("div", "tour-actions"); actions.append(back, next, count);
    bubble.append(top, title, copy, voice, progress, actions);
    document.body.append(mask, spot, bubble);

    function stopAudio() { audio.pause(); audio.currentTime = 0; }
    function close(notify) {
      if (closed) return;
      closed = true; clearTimeout(timer); stopAudio(); audio.removeAttribute("src");
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      document.removeEventListener("keydown", onKeydown);
      mask.remove(); spot.remove(); bubble.remove();
      if (window.TimecodeTour.active === close) window.TimecodeTour.active = null;
      if (previousFocus && previousFocus.isConnected && previousFocus.focus) previousFocus.focus();
      if (notify !== false && typeof options.onClose === "function") options.onClose();
    }
    window.TimecodeTour.active = close;

    function target() {
      var step = steps[index];
      return typeof step.target === "function" ? step.target() : document.querySelector(step.target);
    }
    function place() {
      if (closed) return;
      var element = target();
      if (!element || !element.isConnected) { spot.hidden = true; bubble.style.left = "max(12px, calc((100vw - 380px)/2))"; bubble.style.top = "max(12px, calc((100vh - 260px)/2))"; return; }
      spot.hidden = false;
      var rect = element.getBoundingClientRect(), pad = 5, gap = 14;
      spot.style.left = Math.max(0, rect.left - pad) + "px";
      spot.style.top = Math.max(0, rect.top - pad) + "px";
      spot.style.width = rect.width + pad * 2 + "px";
      spot.style.height = rect.height + pad * 2 + "px";
      var width = bubble.offsetWidth, height = bubble.offsetHeight;
      var right = rect.right + gap, left = rect.left - width - gap;
      var x = right + width <= innerWidth - 12 ? right : left >= 12 ? left : Math.max(12, Math.min(rect.left, innerWidth - width - 12));
      var y = Math.max(12, Math.min(rect.top, innerHeight - height - 12));
      if (x >= rect.left && x < rect.right && rect.bottom + height + gap < innerHeight) y = rect.bottom + gap;
      bubble.style.left = x + "px"; bubble.style.top = y + "px";
    }
    function playCurrent() {
      var source = audioMap[steps[index].id];
      stopAudio();
      if (!source || !voiceOn) return;
      audio.src = source;
      audio.play().then(function () { voice.textContent = "Ⅱ Пауза"; }).catch(function () {
        voiceOn = false; voice.textContent = "▶ Включить голос";
      });
    }
    function show() {
      if (closed) return;
      var step = steps[index];
      stopAudio();
      if (options.onStep) options.onStep(step);
      var highlighted = target();
      if (highlighted && highlighted.scrollIntoView) highlighted.scrollIntoView({ block: "nearest", inline: "nearest" });
      title.textContent = step.title; copy.textContent = step.text;
      count.textContent = (index + 1) + " / " + steps.length;
      bar.style.width = ((index + 1) / steps.length * 100) + "%";
      back.disabled = index === 0;
      next.textContent = index === steps.length - 1 ? "Готово" : "Далее";
      voice.hidden = !audioMap[step.id];
      voice.textContent = voiceOn ? "Ⅱ Пауза" : "▶ Включить голос";
      timer = setTimeout(place, 80);
      if (voiceOn) playCurrent();
      next.focus();
    }
    function onKeydown(event) {
      if (event.key === "Escape") close();
      if (event.key === "Tab") {
        var focusable = [closeButton, voice, back, next].filter(function (button) { return !button.hidden && !button.disabled; });
        var current = focusable.indexOf(document.activeElement);
        if (event.shiftKey && current <= 0) { event.preventDefault(); focusable[focusable.length - 1].focus(); }
        else if (!event.shiftKey && current === focusable.length - 1) { event.preventDefault(); focusable[0].focus(); }
      }
    }
    closeButton.addEventListener("click", close);
    mask.addEventListener("click", close);
    back.addEventListener("click", function () { if (index > 0) { index--; show(); } });
    next.addEventListener("click", function () { if (index === steps.length - 1) close(); else { index++; show(); } });
    voice.addEventListener("click", function () {
      if (!voiceOn || audio.ended) { voiceOn = true; playCurrent(); }
      else { voiceOn = false; stopAudio(); voice.textContent = "▶ Слушать голос"; }
    });
    audio.addEventListener("ended", function () {
      if (closed) return;
      if (index < steps.length - 1) { index++; show(); }
      else voice.textContent = "▶ Прослушать ещё раз";
    });
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    document.addEventListener("keydown", onKeydown);
    show();
    fetch("/tour-audio.json", { cache: "no-store" }).then(function (response) {
      if (!response.ok) throw new Error("Audio manifest unavailable");
      return response.json();
    }).then(function (manifest) {
      if (closed) return;
      var configured = manifest[options.voiceGroup] || {};
      Object.keys(configured).forEach(function (key) {
        var path = configured[key];
        if (typeof path === "string" && /^\/assets\/tours\/[a-z0-9/_-]+\.(mp3|m4a|ogg|wav)$/i.test(path)) audioMap[key] = path;
      });
      voice.hidden = !audioMap[steps[index].id];
      if (voiceOn) playCurrent();
      place();
    }).catch(function () {});
    return close;
  }

  window.TimecodeTour = { start: start, active: null };
})();
