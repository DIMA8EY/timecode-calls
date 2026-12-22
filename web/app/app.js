(function () {
  "use strict";

  /* ===================== утилиты ===================== */
  var $ = function (s, r) { return (r || document).querySelector(s); };
  function h(tag, attrs, kids) {
    var e = document.createElement(tag);
    if (attrs) for (var k in attrs) {
      if (k === "class") e.className = attrs[k];
      else if (k === "html") e.innerHTML = attrs[k]; // только для собственной статической разметки (иконки), не для данных
      else if (k.slice(0, 2) === "on") e.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] != null && attrs[k] !== false) e.setAttribute(k, attrs[k]);
    }
    (Array.isArray(kids) ? kids : kids == null ? [] : [kids]).forEach(function (c) { if (c != null && c !== false) e.appendChild(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c); });
    return e;
  }
  function mmss(s) { s = Math.round(s || 0); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); }
  function dativeFirstName(value) {
    var name = String(value || "").trim().split(/\s+/)[0] || "";
    var lower = name.toLocaleLowerCase("ru-RU");
    if (lower === "павел") return name.slice(0, -2) + "лу";
    if (lower === "лев") return name.slice(0, -2) + "ьву";
    if (lower === "любовь") return name.slice(0, -1) + "и";
    if (/ия$/i.test(name)) return name.slice(0, -2) + "ии";
    if (/ий$/i.test(name)) return name.slice(0, -2) + "ию";
    if (/й$/i.test(name)) return name.slice(0, -1) + "ю";
    if (/[ая]$/i.test(name)) return name.slice(0, -1) + "е";
    if (/ь$/i.test(name)) return name.slice(0, -1) + "ю";
    if (/[бвгджзклмнпрстфхцчшщ]$/i.test(name)) return name + "у";
    return name;
  }
  function when(ms) {
    return new Date(ms).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  }
  function scoreTag(n) { return h("span", { class: "tag " + (n < 40 ? "bad" : n < 65 ? "warn" : "good") + " mono" }, [n + " из 100"]); }
  var ROLE_NAME = { owner: "Владелец", rop: "Руководитель", mgr: "Менеджер" };

  /* Все запросы идут с заголовком, который чужой сайт подделать не может: это защита от CSRF. */
  function req(path, opts) {
    opts = opts || {};
    opts.headers = Object.assign({ "X-Requested-With": "moment" }, opts.headers || {});
    opts.credentials = "same-origin";
    return fetch(path, opts);
  }
  function api(path, opts) {
    return req(path, opts).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        if (r.status === 401 && me) { me = null; if (leaveHook) { try { leaveHook(); } catch (e) {} leaveHook = null; } showAuth("login", "Сессия закончилась, войдите снова"); }
        if (!r.ok) { var e = new Error(d.error || ("код " + r.status)); e.code = r.status; throw e; }
        return d;
      });
    });
  }
  function jpost(path, obj, method) {
    return api(path, { method: method || "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(obj) });
  }
  function jdel(path) {
    return api(path, { method: "DELETE", headers: { "Content-Type": "application/json" } });
  }

  var me = null, info = null, RUBRIC = null, crmOAuthReturn = null, state = { screen: "dash", call: null };
  utmData();

  function utmData() {
    var out = {};
    try {
      var saved = JSON.parse(localStorage.getItem("timecode_utm") || "null");
      if (saved && typeof saved === "object") out = saved;
      var q = new URLSearchParams(location.search);
      ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "utm_region"].forEach(function (k) { if (q.get(k)) out[k] = q.get(k); });
      localStorage.setItem("timecode_utm", JSON.stringify(out));
    } catch (e) {}
    return out;
  }
  function track(event, dedupeKey) {
    var payload = JSON.stringify({ event: event, utm: utmData() });
    // Успешная регистрация уже подтверждена /api/auth/register. Не ставим
    // отправку рекламной цели в зависимость от ответа отдельного API-журнала.
    if (event === "registration") {
      var alreadySent = false;
      var registrationKey = "timecode_metrika_registration_sent_v1:" + encodeURIComponent(String(dedupeKey || "unknown").trim().toLowerCase());
      try { alreadySent = sessionStorage.getItem(registrationKey) === "1"; } catch (e) {}
      if (!alreadySent && typeof window.ym === "function") {
        window.ym(113725045, "reachGoal", event);
        try { sessionStorage.setItem(registrationKey, "1"); } catch (e) {}
      }
      api("/api/analytics/event", { method: "POST", headers: { "Content-Type": "application/json" }, body: payload }).catch(function () {});
      return;
    }
    api("/api/analytics/event", { method: "POST", headers: { "Content-Type": "application/json" }, body: payload }).then(function (result) {
      if (result && result.recorded && typeof window.ym === "function") window.ym(113725045, "reachGoal", event);
    }).catch(function () {});
  }

  /* ===================== вход и регистрация ===================== */
  function showAuth(mode, notice) {
    if(assistantWidget) { assistantWidget.remove(); assistantWidget=null; }
    $("#app").classList.remove("on");
    var box = $("#auth"); box.hidden = false; box.innerHTML = "";
    var reg = mode === "register";
    var err = h("div", { class: "err", role: "alert", hidden: true });
    var company = h("input", { class: "inp", name: "organization", "aria-label": reg ? "Название компании, обязательно" : "Название компании", placeholder: reg ? "Название компании *" : "Название компании", autocomplete: "organization", required: reg, "aria-required": reg ? "true" : null });
    var name = h("input", { class: "inp", name: "name", "aria-label": reg ? "Ваше имя, обязательно" : "Ваше имя", placeholder: reg ? "Ваше имя *" : "Ваше имя", autocomplete: "name", required: reg, "aria-required": reg ? "true" : null });
    [company, name].forEach(function (field) { field.addEventListener("input", function () { if (field.value.trim()) field.removeAttribute("aria-invalid"); }); });
    var regRole = h("select", { class: "inp", name: "role", "aria-label": "Ваша роль", required: true }, [h("option", { value: "", disabled: true, selected: true }, ["Выберите роль"]), h("option", { value: "rop" }, ["Руководитель отдела продаж (РОП)"]), h("option", { value: "owner" }, ["Основатель"])]);
    var regHint = h("p", { class: "sub2", style: "margin:-8px 0 4px" }, ["После регистрации вы попадёте в кабинет выбранной роли."]);
    regRole.addEventListener("change", function () {
      regHint.textContent = regRole.value === "rop"
        ? "Вы попадёте в кабинет РОПа. В разделе «Команда» сможете добавить основателя, других руководителей и менеджеров."
        : "Вы попадёте в кабинет основателя компании. При необходимости добавьте РОПа и менеджеров в разделе «Команда».";
    });
    var email = h("input", { class: "inp", name: "email", "aria-label": "Рабочая почта", type: "email", placeholder: "Рабочая почта", autocomplete: "username" });
    var pass = h("input", { class: "inp", name: "password", "aria-label": "Пароль", type: "password", placeholder: reg ? "Пароль, не короче 8 символов" : "Пароль", autocomplete: reg ? "new-password" : "current-password" });
      var consent = h("input", { type: "checkbox", id: "consent", "aria-label": "Согласие на обработку персональных данных" });
      var dataBasis = h("input", { type: "checkbox", id: "data-basis-confirmation", "aria-label": "Подтверждение правового основания обработки записей" });
    var go = h("button", { class: "btn", type: "button" }, [reg ? "Создать компанию" : "Войти"]);
    function fail(m) { err.hidden = false; err.textContent = m; }
    function submit() {
      if (go.disabled) return;
      if (reg && !company.value.trim()) { company.setAttribute("aria-invalid", "true"); fail("Укажите название компании"); company.focus(); return; }
      if (reg && !name.value.trim()) { name.setAttribute("aria-invalid", "true"); fail("Укажите ваше имя"); name.focus(); return; }
      if (!email.value.trim() || !pass.value) { fail("Введите почту и пароль"); return; }
      if (reg && regRole.value !== "rop" && regRole.value !== "owner") { fail("Выберите роль: руководитель или основатель"); return; }
      if (reg && !dataBasis.checked) { fail("Подтвердите, что компания определила правовые основания записи и передачи разговоров"); return; }
      err.hidden = true; go.disabled = true;
      var p = reg
        ? jpost("/api/auth/register", { company: company.value.trim(), name: name.value.trim(), email: email.value, password: pass.value, role: regRole.value, consent: consent.checked, consentVersion: "3.0", dataBasisConfirmed: dataBasis.checked, dataBasisVersion: "1.0", referralCode: (function () { try { return (JSON.parse(localStorage.getItem("timecode_utm") || "{}") || {}).ref || (JSON.parse(localStorage.getItem("timecode_utm") || "{}") || {}).referral || ""; } catch (e) { return ""; } })() })
        : jpost("/api/auth/login", { email: email.value, password: pass.value });
      p.then(function () { if (reg) track("registration", email.value); box.hidden = true; boot(); }).catch(function (e) { go.disabled = false; fail(e.message); });
    }
    go.addEventListener("click", submit);
    [email, pass].forEach(function (i) { i.addEventListener("keydown", function (e) { if (e.key === "Enter") submit(); }); });

    var authSupport = h("button", { class: "btn ghost", type: "button", style: "width:100%;margin-top:12px" }, ["Не получается войти? Написать в поддержку"]);
    authSupport.addEventListener("click", function () { showSupport(false); });
    box.appendChild(h("div", { class: "auth-box" }, [
      h("div", { class: "brand" }, [
        h("span", { class: "logo", html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path pathLength="1" d="M3 12h3"/><path pathLength="1" d="M6 12 8.5 5"/><path pathLength="1" d="M8.5 5 12.5 19"/><path pathLength="1" d="M12.5 19 15 10"/><path pathLength="1" d="M15 10l1.8 4"/><path pathLength="1" d="M16.8 14H21"/></svg>' }),
        h("span", {}, [h("b", {}, ["Таймкод"])])
      ]),
      h("h1", {}, [reg ? "Зарегистрируйте компанию" : "Вход в кабинет"]),
      h("p", { class: "sub" }, [reg
        ? "Выберите свою роль в компании. Сотрудников можно будет добавить в разделе «Команда»."
        : "Контроль качества звонков: расшифровка, проверка по оценочной карте, тренажёр."]),
      notice ? h("div", { class: "ok-msg" }, [notice]) : null,
      err,
      h("div", { class: "fields" }, reg ? [company, regRole, regHint, name, email, pass] : [email, pass]),
      reg ? h("label", { class: "chk", for: "consent" }, [consent, h("span", {}, [
        "Даю отдельное ", h("a", { href: "/consent", target: "_blank", rel: "noopener" }, ["согласие на обработку персональных данных"]), " и ознакомлен с ", h("a", { href: "/privacy", target: "_blank", rel: "noopener" }, ["политикой обработки данных"]), ". Обработка загруженных компанией записей регулируется договором и поручением."
      ])]) : null,
      reg ? h("label", { class: "chk", for: "data-basis-confirmation" }, [dataBasis, h("span", {}, ["Подтверждаю, что компания определила законные основания для записи разговоров сотрудников и клиентов и передачи записей Timecode Calls для обработки. Если закон требует информирования или согласия участников, компания обеспечила это. Подтверждение не заменяет согласия субъектов персональных данных."])]) : null,
      go,
      h("div", { class: "switch" }, [
        reg ? "Уже есть аккаунт? " : "Первый раз здесь? ",
        h("button", { type: "button", onclick: function () { showAuth(reg ? "login" : "register"); } }, [reg ? "Войти" : "Зарегистрировать компанию"]),
        reg ? null : h("div", { style: "margin-top:8px" }, [h("button", { type: "button", onclick: showRecover }, ["Забыли пароль?"])])
      ]), authSupport
    ]));
    (reg ? company : email).focus();
  }

  function showSupport(withAccount) {
    var sup = withAccount && info ? info.support || {} : {};
    api("/api/public/support").then(function (d) { sup = d.support || {}; }).catch(function () {}).finally(function () {
      var items = [];
      if (sup.telegram) items.push(h("a", { class: "btn", href: "https://t.me/" + String(sup.telegram).replace(/^@/, ""), target: "_blank", rel: "noopener" }, ["Написать в Telegram"]));
      if (sup.email) items.push(h("a", { class: "btn ghost", href: "mailto:" + sup.email + "?subject=" + encodeURIComponent("Помощь со входом в Таймкод") }, ["Написать на email"]));
      openModal("Поддержка", [h("p", { class: "sub2" }, ["Не удаётся войти или восстановить доступ? Напишите нам с почты, указанной в аккаунте, и укажите название компании."]), h("div", { style: "display:flex;gap:8px;flex-wrap:wrap;margin-top:10px" }, items.length ? items : [h("span", { class: "sub2" }, ["Контакты поддержки временно недоступны."])])]);
    });
  }

  /* ===================== запуск ===================== */
  function boot() {
    var paidReturn = new URLSearchParams(location.search).get("paid") === "1";
    crmOAuthReturn = new URLSearchParams(location.search).get("crm_oauth");
    if (crmOAuthReturn !== "connected" && crmOAuthReturn !== "failed") crmOAuthReturn = null;
    var returnedPaymentId = null;
    if (paidReturn) {
      try { returnedPaymentId = localStorage.getItem("timecode_checkout_payment"); } catch (e) {}
    }
    api("/api/me").then(function (d) {
      me = d.user; info = d;
      return api("/api/rubric");
    }).then(function (r) {
      RUBRIC = r.rubric;
      if (paidReturn || crmOAuthReturn) history.replaceState(null, "", location.pathname + location.hash);
      $("#auth").hidden = true; $("#app").classList.add("on");
      mountAssistantWidget();
      $("#acctName").textContent = me.name;
      $("#acctRole").textContent = ROLE_NAME[me.role] + " · " + info.company;
      startProblemNotificationPolling();
      if (paidReturn && (me.role === "owner" || me.role === "rop")) showPaymentResult(returnedPaymentId);
      else if (crmOAuthReturn) go("integr");
      else go("dash");
      if (window.TimecodeHello) window.TimecodeHello.play();
      if (!paidReturn && !crmOAuthReturn) {
        jpost("/api/onboarding/claim", {}).then(function (result) {
          if (result.show) setTimeout(function () { if (!window.TimecodeTour.active && me) startTour(); }, 500);
        }).catch(function () {});
      }
    }).catch(function (e) { if (e.code === 401) showAuth("login"); else showAuth("login", "Сервер недоступен: " + e.message); });
  }
  function showPaymentResult(paymentId, preview) {
    var screens = $("#screens");
    buildNav(); addQuota();
    $("#ttl").textContent = "Оплата";
    screens.innerHTML = "";

    function render(data) {
      screens.innerHTML = "";
      var payments = data.payments || [];
      var payment = paymentId
        ? payments.find(function (p) { return p.id === paymentId; }) || null
        : payments.find(function (p) { return Number(p.created) > Date.now() - 24 * 60 * 60 * 1000; }) || null;
      var status = payment ? payment.status : "unknown";
      var success = status === "paid", pending = status === "pending", retryable = pending || !!data.error;
      var plan = payment && (data.plans || []).find(function (p) { return p.id === payment.plan; });
      var title = success ? (preview ? "Предпросмотр успешной оплаты" : payment.is_test ? "Тестовая оплата прошла!" : "Оплата прошла!") : pending ? "Платёж проверяется" : data.error ? "Проверяем платёж" : status === "canceled" ? "Платёж не завершён" : status === "mismatch" ? "Не удалось подтвердить оплату" : "Пока не нашли платёж";
      var description = success && payment.is_test ? "Проверка завершена. Деньги не списаны, действующая подписка не изменена." : success
        ? "Тариф подключён. Теперь можно спокойно разбирать звонки, видеть качество разговоров и помогать команде увереннее двигаться к своим целям."
        : pending ? "ЮKassa ещё подтверждает операцию. Мы не будем отмечать тариф оплаченным, пока не получим подтверждение. Обновите статус через несколько секунд."
        : data.error ? "Не получилось получить актуальный статус прямо сейчас. Попробуйте проверить ещё раз через несколько секунд."
        : status === "canceled" ? "Оплата была отменена или не завершилась. Вы можете вернуться к тарифам и попробовать ещё раз."
        : status === "mismatch" ? "Статус или сумма платежа не совпали с заказом. Напишите в поддержку — поможем разобраться."
        : "Не удалось найти заказ для этой попытки оплаты. Откройте тарифы или обратитесь в поддержку, если деньги уже списаны.";
      var details = payment ? h("div", { class: "payment-result-details" }, [
        h("div", {}, [h("span", {}, ["Тариф"]), h("b", {}, [plan ? plan.name : payment.plan])]),
        h("div", {}, [h("span", {}, ["Сумма"]), h("b", {}, [Number(payment.amount).toLocaleString("ru-RU") + " ₽"])]),
        success && plan ? h("div", {}, [h("span", {}, ["Включено"]), h("b", {}, [plan.minutes.toLocaleString("ru-RU") + " минут анализа в месяц"])]): null
      ]) : null;
      var support = info.support && info.support.email
        ? h("a", { href: "mailto:" + info.support.email }, [info.support.email])
        : h("button", { class: "lnk", type: "button", onclick: function () { $("#support").click(); } }, ["Свяжитесь с поддержкой"]);
      var actions = [success
        ? h("button", { class: "btn", type: "button", onclick: function () { go(preview ? "plans" : "dash"); } }, [preview ? "Вернуться к тарифам" : "Перейти в кабинет"])
        : retryable ? h("button", { class: "btn", type: "button", onclick: function () { showPaymentResult(paymentId); } }, ["Проверить ещё раз"])
        : h("button", { class: "btn", type: "button", onclick: function () { go("plans"); } }, ["Вернуться к тарифам"])];
      if (success) actions.push(h("button", { class: "btn ghost", type: "button", onclick: function () { go("calls"); } }, ["Открыть звонки"]));
      var seal = success ? h("div", { class: "payment-seal", "aria-hidden": "true", html:
        '<svg viewBox="0 0 96 96" fill="none"><circle cx="48" cy="48" r="44" stroke="currentColor" stroke-opacity=".22"/><circle cx="48" cy="48" r="36" stroke="currentColor" stroke-width="2"/><path d="M32 48l11 11 22-24" stroke="currentColor" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/></svg>'
      }) : null;
      var card = h("section", { class: "payment-result-card" + (success ? " payment-result-success" : "") }, [
        seal || h("div", { class: "payment-result-icon " + (pending ? "pending" : "attention") }, [pending ? "…" : "!"]),
        h("p", { class: "payment-result-kicker" }, [success ? "ВСЁ ГОТОВО" : pending ? "ПОДТВЕРЖДЕНИЕ ОПЛАТЫ" : "СТАТУС ПЛАТЕЖА"]),
        h("h1", {}, [title]),
        h("p", { class: "payment-result-copy" }, [description]), details,
        h("div", { class: "payment-result-actions" }, actions),
        h("p", { class: "payment-result-support" }, ["Нужна помощь? ", support])
      ]);
      screens.appendChild(h("div", { class: "payment-result-wrap" }, [card]));
      if (!preview && (success || status === "canceled" || status === "mismatch")) {
        try { localStorage.removeItem("timecode_checkout_payment"); } catch (e) {}
      }
      if (success && !preview) {
        info.plan = data.plan;
        try { if (localStorage.getItem("timecode_tracked_payment") !== payment.id) { localStorage.setItem("timecode_tracked_payment", payment.id); track("payment"); } } catch (e) {}
      }
    }
    if (preview) {
      render({payments:[{id:"preview",status:"paid",plan:"start",amount:29990}],plans:info.plans || []});
    } else api("/api/billing/status").then(render).catch(function () { render({ payments: [], plans: [], error: true }); });
  }
  $("#toSettings").addEventListener("click", function () { if (me) go("settings"); });
  $("#out").addEventListener("click", function () {
    jpost("/api/auth/logout", {}).finally(function () { me = null; if(problemNotificationTimer)clearInterval(problemNotificationTimer); problemNotificationTimer=null; if(taskToastStack)taskToastStack.remove(); taskToastStack=null; showAuth("login"); });
  });

  /* ---- экскурсия по кабинету ---- */
  function startTour() {
    if (!me) return;
    var steps = me.role === "owner" ? [
      { id:"dash", screen:"dash", key:"dash", title:"Ваш дашборд", text:"Здесь видно, сколько звонков разобрано, какие проблемы повторяются и что происходит с качеством разговоров в команде." },
      { id:"integr", screen:"integr", key:"integr", title:"Источники звонков", text:"В интеграциях показаны варианты подключения CRM и телефонии. Доступность зависит от вашей системы и настроек; при необходимости мы поможем с подключением." },
      { id:"upload", screen:"upload", key:"upload", title:"Первые записи", text:"Для начала можно загрузить звонок вручную. На пробном доступе есть отдельные квоты анализа и голосового тренажёра." },
      { id:"calls", screen:"calls", key:"calls", title:"Разбор каждого разговора", text:"Откройте звонок, чтобы увидеть расшифровку, оценку по критериям и моменты, которые стоит обсудить с менеджером." },
      { id:"audit", screen:"audit", key:"audit", title:"Отчёт по отделу", text:"Этот отчёт собирает общую картину по разобранным звонкам: сильные стороны, повторяющиеся ошибки и следующий шаг для команды." },
      { id:"team", screen:"team", key:"team", title:"Команда", text:"Добавьте руководителя и менеджеров, чтобы у каждого были свои права доступа и результаты." },
      { id:"support", target:"#support", title:"Поможем разобраться", text:"Если понадобится помощь с подключением или разбором отчёта, напишите нам через эту кнопку." }
    ] : [
      { id:"dash", screen:"dash", key:"dash", title:"Ваш кабинет", text:"Здесь видны ваши звонки, оценки и задачи команды." },
      { id:"upload", screen:"upload", key:"upload", title:"Загрузите запись", text:"Загружайте разговоры, о записи которых собеседник предупреждён." },
      { id:"calls", screen:"calls", key:"calls", title:"Смотрите разбор", text:"Здесь появятся расшифровка, оценка и конкретные моменты разговора." },
      { id:"support", target:"#support", title:"Мы на связи", text:"Если возникнет вопрос, напишите нам через эту кнопку." }
    ];
    steps = steps.filter(function (step) { return !step.key || NAV.some(function (nav) { return nav.k === step.key && nav.r.indexOf(me.role) >= 0; }); });
    steps.forEach(function (step) {
      if (step.key) step.target = function () { return Array.from(document.querySelectorAll("#nav .nv")).find(function (button) { return button.textContent.trim() === NAV.find(function (nav) { return nav.k === step.key && nav.r.indexOf(me.role) >= 0; }).t; }); };
    });
    window.TimecodeTour.start({ voiceGroup: me.role === "owner" ? "owner" : "staff", steps: steps, onStep: function (step) { if (step.screen && state.screen !== step.screen) go(step.screen); } });
  }
  $("#tourHelp").addEventListener("click", startTour);

  /* ---- тема ---- */
  var SUN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="4.2"/><path d="M12 2v2.4M12 19.6V22M2 12h2.4M19.6 12H22M4.9 4.9l1.7 1.7M17.4 17.4l1.7 1.7M19.1 4.9l-1.7 1.7M6.6 17.4l-1.7 1.7"/></svg>';
  var MOON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.5 14.2A8.5 8.5 0 019.8 3.5a8.5 8.5 0 1010.7 10.7z"/></svg>';
  function paintTheme() { $("#theme").innerHTML = document.documentElement.getAttribute("data-theme") === "dark" ? SUN : MOON; }
  $("#theme").addEventListener("click", function () {
    var next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    try { localStorage.setItem("moment-theme", next); } catch (e) {}
    paintTheme();
  });
  paintTheme();

  /* ---- поддержка ---- */
  var SUPPORT_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3.3"/><path d="M5.3 5.3l3 3M18.7 5.3l-3 3M5.3 18.7l3-3M18.7 18.7l-3-3"/></svg>';
  $("#support").innerHTML = SUPPORT_ICON;
  $("#support").addEventListener("click", function () {
    var sup = (info && info.support) || {};
    var items = [];
    if (sup.telegram) items.push(h("a", { class: "btn", href: "https://t.me/" + String(sup.telegram).replace(/^@/, ""), target: "_blank", rel: "noopener" }, ["Написать в Telegram"]));
    if (sup.email) items.push(h("a", { class: "btn ghost", href: "mailto:" + sup.email }, ["Написать на email"]));
    if (!items.length) items.push(h("p", { class: "sub2" }, ["Контакты поддержки пока не настроены."]));
    openModal("Поддержка", [h("p", { class: "sub2" }, ["Остались вопросы по работе сервиса? Напишите нам — ответим как можно скорее."]), h("div", { style: "display:flex;gap:8px;flex-wrap:wrap;margin-top:10px" }, items)]);
  });

  /* ===================== навигация ===================== */
  var ICONS = {
    dash: "M3 13h7V3H3v10zm0 8h7v-6H3v6zm11 0h7V11h-7v10zm0-18v6h7V3h-7z",
    calls: "M4 4h6l2 5-3 2a12 12 0 006 6l2-3 5 2v6a16 16 0 01-18-18z",
    up: "M12 19V5m-7 7l7-7 7 7",
    team: "M16 20v-2a4 4 0 00-8 0v2M12 11a4 4 0 100-8 4 4 0 000 8z",
    rub: "M5 4h14M5 10h14M5 16h9",
    train: "M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z",
    ana: "M4 20V10M10 20V4M16 20v-7M22 20V8",
    report: "M6 3h9l4 4v14H6a2 2 0 01-2-2V5a2 2 0 012-2zm8 1v4h4M8 12h8M8 16h8",
    problem: "M12 3 2.8 20h18.4L12 3zm0 6v5m0 3h.01",
    tasks: "M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01",
    rank: "M8 21h8M12 17v4M7 4h10v5a5 5 0 01-10 0V4zM17 5h3v2a3 3 0 01-3 3M7 5H4v2a3 3 0 003 3",
    link: "M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1M14 10a4 4 0 00-5.7 0l-3 3A4 4 0 0010 18.7l1-1",
    pay: "M3 7h18v10H3zM3 11h18M7 15h3",
    set: "M4 6h10M18 6h2M4 12h2M10 12h10M4 18h12M14 4v4M8 10v4M16 16v4",
    admin: "M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4"
  };
  var NAV = [
    { k: "dash", t: "Дашборд", i: "dash", r: ["owner", "rop", "mgr"] },
    { k: "calls", t: "Звонки", i: "calls", r: ["owner", "rop"] },
    { k: "calls", t: "Мои звонки", i: "calls", r: ["mgr"] },
    { k: "upload", t: "Загрузить", i: "up", r: ["owner", "rop"] },
    { k: "train", t: "Тренажёр", i: "train", r: ["owner", "rop", "mgr"] },
    { k: "mytasks", t: "Мои задачи", i: "tasks", r: ["mgr"] },
    { k: "analytics", t: "Аналитика", i: "ana", r: ["owner", "rop", "mgr"] },
    { k: "audit", t: "Отчёт по звонкам", i: "report", r: ["owner", "rop"] },
    { k: "problems", t: "Проблемы", i: "problem", r: ["owner", "rop"] },
    { k: "rank", t: "Рейтинг", i: "rank", r: ["owner", "rop", "mgr"] },
    { k: "team", t: "Команда", i: "team", r: ["owner", "rop"] },
    { k: "rubric", t: "Оценочная карта", i: "rub", r: ["owner", "rop"] },
    { k: "integr", t: "Интеграции", i: "link", r: ["owner", "rop"] },
    { k: "plans", t: "Тарифы", i: "pay", r: ["owner", "rop"] },
    { k: "settings", t: "Настройки", i: "set", r: ["owner", "rop", "mgr"] }
  ];
  var TITLES = { dash: "Дашборд", calls: "Звонки", call: "Разбор звонка", upload: "Загрузить записи", train: "Тренажёр", mytasks: "Мои задачи", rank: "Рейтинг менеджеров", analytics: "Аналитика", audit: "Отчёт по звонкам", problems: "Проблемы", team: "Команда", rubric: "Оценочная карта", settings: "Настройки", plans: "Тарифы", integr: "Интеграции", admin: "Админ-панель" };
  var pollTimer = null;
  var problemNotificationTimer = null;
  var refreshProblemScreen = null;
  var refreshMyTasksScreen = null;
  var taskToastStack = null;
  var leaveHook = null; // уход с экрана тренажёра: гасим микрофон, голос и запросы звонка
  function buildNav() {
    var n = $("#nav");
    var items = NAV.filter(function (x) { return x.r.indexOf(me.role) >= 0; });
    if (info && info.isAdmin) items.push({ k: "admin", t: "Админ", i: "admin", r: [] });
    var signature = me.role + ":" + Boolean(info && info.isAdmin);
    if (n.getAttribute("data-nav-signature") !== signature) {
      n.innerHTML = "";
      items.forEach(function (x) {
        n.appendChild(h("button", { class: "nv", type: "button", "aria-current": "false", onclick: function () { go(x.k); } }, [
          h("span", { class: "nv-icon", "aria-hidden": "true", html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path pathLength="1" d="' + ICONS[x.i] + '"/></svg>' }),
          h("span", { class: "nv-label" }, [x.t])
        ]));
      });
      n.setAttribute("data-nav-signature", signature);
    }
    items.forEach(function (x, index) {
      var cur = state.screen === x.k || (state.screen === "call" && x.k === "calls");
      n.children[index].setAttribute("aria-current", String(cur));
    });
  }
  function addQuota() {
    var quota = $("#quota"); if (!quota) return;
    quota.innerHTML = "";
    if (!info || !info.plan) return;
    var p = info.plan;
    var expired = !!(p.until && p.until <= Date.now());
    var trialExhausted = !!(p.trial && p.left <= 0);
    var leftPct = p.limit > 0 ? Math.max(0, Math.min(100, p.left / p.limit * 100)) : 0;
    var low = p.left <= p.limit * 0.1;
    function quotaAlert(label,used,limit){if(!limit)return null;var pct=used/limit*100;if(pct>=100)return h("span",{class:"quota-warning"},[label+" — лимит исчерпан"]);if(pct>=90)return h("span",{class:"quota-warning"},[label+" — использовано 90% квоты"]);if(pct>=80)return h("span",{class:"quota-warning"},[label+" — использовано 80% квоты"]);return null;}
    var card = h("div", { class: "quota-card" + (low ? " low" : "") }, [
      h("b", {}, [expired ? "Тариф закончился" : (trialExhausted ? "Пробные минуты закончились" : (p.trial ? "Пробный период" : "Тариф «" + p.name + "»"))]),
      !p.trial && p.until ? h("span", { class: "quota-date" }, ["до " + new Date(p.until).toLocaleDateString("ru-RU", { day: "numeric", month: "long" })]) : null,
      h("div", { class: "quota-track", role: "meter", "aria-label": p.trial ? "Остаток пробных минут" : "Остаток минут тарифа", "aria-valuemin": "0", "aria-valuemax": String(p.limit), "aria-valuenow": String(p.left), "aria-valuetext": p.left + " из " + p.limit + " минут" }, [h("i", { style: "width:" + leftPct + "%" })]),
      h("span", { class: "quota-caption" }, ["Осталось " + p.left + " из " + p.limit + " минут"]),
      h("div", { class: "quota-track", role: "meter", "aria-label": "Остаток минут голосового тренажёра", "aria-valuemin": "0", "aria-valuemax": String(p.trainerLimit || 0), "aria-valuenow": String(p.trainerLeft || 0), "aria-valuetext": (p.trainerLeft || 0) + " из " + (p.trainerLimit || 0) + " минут" }, [h("i", { style: "width:" + (p.trainerLimit > 0 ? Math.max(0, Math.min(100, p.trainerLeft / p.trainerLimit * 100)) : 0) + "%" })]),
      h("span", { class: "quota-caption" }, ["Тренажёр: осталось " + (p.trainerLeft || 0) + " из " + (p.trainerLimit || 0) + " минут"]),
      quotaAlert("Анализ звонков",p.used,p.limit), quotaAlert("Тренажёр",p.trainerUsed,p.trainerLimit),
      low && !expired ? h("span", { class: "quota-warning" }, [trialExhausted ? "Выберите тариф, чтобы продолжить разборы" : "Осталось не более 10% минут"]) : null,
      me.role === "owner" || me.role === "rop" ? h("button", { class: "quota-manage", type: "button", onclick: function () { go("plans"); } }, ["Управление тарифом"]) : null
    ]);
    quota.appendChild(card);
  }
  function trialNotice() {
    if (!info || !info.plan || !info.plan.trial || info.plan.left <= 0 || (info.trialCallCount || 0) < 10 || me.role === "mgr") return null;
    var notice = h("div", { class: "trial-notice dismissible-trial" }, [h("span", {}, ["Вы разобрали " + info.trialCallCount + " звонков. Осталось " + info.plan.left + " минут анализа и " + (info.plan.trainerLeft || 0) + " минут тренажёра."]), h("button", { type: "button", class: "lnk", onclick: function () { go("plans"); } }, ["Тарифы"]), h("button",{class:"notice-close",type:"button","aria-label":"Закрыть уведомление",onclick:function(){sessionStorage.setItem("timecode_trial_hidden_"+me.id,"1");notice.remove();}},["×"])]);
    return sessionStorage.getItem("timecode_trial_hidden_"+me.id)?null:notice;
  }
  function trialExhaustedNotice(screen) {
    if (screen === "plans" || !info || !info.plan || !info.plan.trial || info.plan.left > 0) return null;
    var canManage = me.role === "owner" || me.role === "rop";
    return h("section", { class: "trial-exhausted-notice", role: "region", "aria-label": "Пробный лимит исчерпан" }, [
      h("span", { class: "trial-exhausted-icon", "aria-hidden": "true", html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"></circle><path d="M12 7v5l3 2"></path></svg>' }),
      h("div", { class: "trial-exhausted-copy" }, [
        h("b", {}, ["Пробные минуты закончились"]),
        h("p", {}, [canManage ? "Квота анализа звонков исчерпана. Голосовой тренажёр имеет отдельный лимит. Выберите тариф, чтобы продолжить разборы." : "Пробная квота анализа звонков исчерпана. У компании также есть отдельная квота голосового тренажёра."])
      ]),
      canManage ? h("button", { class: "btn sm", type: "button", onclick: function () { go("plans"); } }, ["Посмотреть тарифы"]) : null
    ]);
  }
  function paymentNotice() {
    var p = info && info.pendingPayment;
    if (!p || (me.role !== "owner" && me.role !== "rop")) return null;
    // Закрытие действует для конкретного платежа и сохраняется при переходах по кабинету.
    try { if (window.localStorage.getItem("dismissedPendingPayment") === String(p.id)) return null; } catch (e) {}
    var resume = p.confirmationUrl && /^https:\/\//i.test(p.confirmationUrl);
    var close = h("button", { class: "payment-notice-close", type: "button", "aria-label": "Скрыть уведомление о незавершённой оплате", title: "Скрыть", onclick: function () {
      try { window.localStorage.setItem("dismissedPendingPayment", String(p.id)); } catch (e) {}
      var notice = document.querySelector(".payment-notice"); if (notice) notice.remove();
    } }, ["×"]);
    return h("div", { class: "payment-notice" }, [h("span", {}, ["Платёж за тариф «" + p.planName + "» ожидает оплаты. Завершите оплату, чтобы подключить тариф."]), resume ? h("a", { class: "btn sm", href: p.confirmationUrl, target: "_blank", rel: "noopener noreferrer" }, ["Продолжить оплату"]) : h("button", { class: "btn sm", type: "button", onclick: function () { go("plans"); } }, ["Тарифы"]), close]);
  }
  function subscriptionNotice() {
    var a = info && info.access;
    if (!a || (a.state !== "export" && a.state !== "expired")) return null;
    var exportUntil = a.exportUntil ? new Date(a.exportUntil).toLocaleString("ru-RU", { day:"numeric", month:"long", hour:"2-digit", minute:"2-digit" }) : "";
    var parts = [h("b", {}, [a.state === "export" ? "Подписка закончилась. Доступен экспорт данных" : "Период экспорта завершён"]),
      h("span", {}, [a.state === "export" ? "Скачайте архив до " + exportUntil + ". Загрузка, анализ и импорт из CRM приостановлены." : "Чтобы восстановить доступ, продлите тариф или обратитесь в поддержку."])];
    if (a.state === "export" && me.role === "owner") parts.push(h("a", { class:"btn sm", href:"/api/export/download" }, ["Скачать данные"]));
    parts.push(h("button", { class:"btn ghost sm", type:"button", onclick:function(){go("plans");} }, ["Продлить тариф"]));
    return h("div", { class:"payment-notice subscription-notice" }, parts);
  }
  function showActionToast(message, duration) {
    if (!taskToastStack) {
      taskToastStack = h("div", { class:"task-toast-stack", "aria-live":"polite", "aria-relevant":"additions" });
      document.body.appendChild(taskToastStack);
    }
    while (taskToastStack.children.length >= 3) taskToastStack.firstElementChild.remove();
    var toast = h("section", { class:"task-toast action-toast-error", role:"alert" }, [
      h("div", { class:"task-toast-heading" }, [h("span", { class:"task-toast-label" }, ["Нужно действие"]), h("button", { class:"task-toast-close", type:"button", "aria-label":"Закрыть уведомление", onclick:function(){toast.remove();} }, ["×"])]),
      h("p", {}, [String(message || "Не удалось выполнить действие")])
    ]);
    taskToastStack.appendChild(toast);
    window.setTimeout(function(){if(toast.isConnected)toast.remove();},duration||6000);
  }
  function showSuccessToast(message){
    if(!taskToastStack){taskToastStack=h("div",{class:"task-toast-stack","aria-live":"polite","aria-relevant":"additions"});document.body.appendChild(taskToastStack);}
    while(taskToastStack.children.length>=3)taskToastStack.firstElementChild.remove();
    var toast=h("section",{class:"task-toast",role:"status"},[
      h("div",{class:"task-toast-heading"},[h("span",{class:"task-toast-label"},["Сохранено"]),h("button",{class:"task-toast-close",type:"button","aria-label":"Закрыть уведомление",onclick:function(){toast.remove();}},["×"])]),h("p",{},[message])]);
    taskToastStack.appendChild(toast);window.setTimeout(function(){toast.remove();},6000);
  }
  function showProblemNotification(notification) {
    if (!taskToastStack) {
      taskToastStack = h("div", { class:"task-toast-stack", "aria-live":"polite", "aria-relevant":"additions" });
      document.body.appendChild(taskToastStack);
    }
    while (taskToastStack.children.length >= 3) taskToastStack.firstElementChild.remove();
    var target = notification.kind === "manager_task" ? "mytasks" : "problems";
    var label = notification.kind === "rop_assignment" ? "Новая проблема" : notification.kind === "manager_completed" ? "Статус задачи" : "Новое поручение";
    var toast = h("section", { class:"task-toast", role:"status" }, [
      h("div", { class:"task-toast-heading" }, [h("span", { class:"task-toast-label" }, [label]), h("button", { class:"task-toast-close", type:"button", "aria-label":"Закрыть уведомление", onclick:function(){toast.remove();} }, ["×"])]),
      h("b", {}, [notification.title]),
      h("p", {}, [notification.message]),
      h("button", { class:"btn sm task-toast-open", type:"button", onclick:function(){toast.remove();go(target);} }, [target === "mytasks" ? "Открыть мои задачи" : "Открыть проблемы"])
    ]);
    taskToastStack.appendChild(toast);
    setTimeout(function(){if(toast.isConnected)toast.remove();},12000);
  }
  function pollProblemNotifications() {
    if (!me || document.hidden) return;
    api("/api/task-notifications").then(function(d){
      var notifications=d.notifications||[];
      notifications.forEach(showProblemNotification);
      if(notifications.some(function(n){return n.kind==="rop_assignment"||n.kind==="manager_completed";})&&state.screen==="problems"&&refreshProblemScreen)refreshProblemScreen();
      if(notifications.some(function(n){return n.kind==="manager_task";})&&state.screen==="mytasks"&&refreshMyTasksScreen)refreshMyTasksScreen();
    }).catch(function(){});
  }
  function startProblemNotificationPolling() {
    if(!me)return;
    if(problemNotificationTimer)clearInterval(problemNotificationTimer);
    pollProblemNotifications();
    problemNotificationTimer=setInterval(pollProblemNotifications,6000);
  }
  document.addEventListener("visibilitychange",function(){
    if(!document.hidden) {
      pollProblemNotifications();
      var inbox=document.querySelector(".task-inbox");
      if(inbox && me) renderTaskInbox(inbox);
    }
  });
  setInterval(function(){
    var inbox=document.querySelector(".task-inbox");
    if(inbox && me && !document.hidden) renderTaskInbox(inbox);
  },60000);
  function refreshPaymentNotice() {
    if (!me || document.visibilityState === "hidden") return;
    api("/api/me").then(function (d) {
      if (!me || !d.user || d.user.id !== me.id) return;
      me = d.user; info = d;
      addQuota();
      var screens = $("#screens"); if (!screens) return;
      var existing = screens.querySelector(".subscription-notice, .payment-notice:not(.subscription-notice), .trial-exhausted-notice, .trial-notice");
      var notice = currentAccessNotice(state.screen);
      if (existing && notice && existing.className === notice.className && existing.textContent === notice.textContent) return;
      if (existing) existing.remove();
      if (notice) screens.insertBefore(notice, screens.firstChild);
    }).catch(function () {});
  }
  // При возврате из платёжной формы (в том числе из BFCache) актуализируем
  // статус оплаты без перезагрузки кабинета.
  window.addEventListener("pageshow", refreshPaymentNotice);
  window.addEventListener("focus", refreshPaymentNotice);
  document.addEventListener("visibilitychange", function () { if (!document.hidden) refreshPaymentNotice(); });
  function currentAccessNotice(screen) {
    return subscriptionNotice() || paymentNotice() || trialExhaustedNotice(screen) || ((screen === "dash" || screen === "plans") ? trialNotice() : null);
  }
  function verifyBanner() {
    var msg = h("span", { class: "sub2" }, ["Мы отправили письмо со ссылкой на " + me.email + ". Пока почта не подтверждена, загрузка звонков недоступна."]);
    var btn = h("button", { class: "btn ghost", type: "button" }, ["Отправить письмо ещё раз"]);
    btn.addEventListener("click", function () {
      btn.disabled = true;
      jpost("/api/auth/resend", {}).then(function (d) { msg.textContent = d.verified ? "Эта почта уже подтверждена." : "Почтовый сервер принял письмо к отправке. Проверьте входящие и папку «Спам»."; })
        .catch(function (e) { msg.textContent = e.message; }).then(function () { btn.disabled = false; });
    });
    return h("div", { class: "card p", style: "display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-bottom:16px;border-color:var(--acc)" }, [h("b", {}, ["Подтвердите почту"]), msg, btn]);
  }
  function renderTaskInbox(container) {
    if (!me || (me.role!=="rop" && me.role!=="mgr")) return;
    api("/api/task-inbox").then(function(d) {
      if (!container.isConnected) return;
      var tasks=d.tasks||[];
      if (!tasks.length) { container.hidden=true; container.replaceChildren(); return; }
      container.replaceChildren(h("h2",{},["Поручения для вас"]), ...tasks.map(function(t) {
        var due=t.due_at ? new Date(t.due_at).toLocaleDateString("ru-RU") : "Срок не указан";
        return h("article",{class:"task-inbox-item"},[
          h("div",{},[h("b",{},[t.title]),h("p",{},[(me.role==="rop"&&t.manager_name?t.manager_name+" · ":"")+due]),h("p",{},[t.note])]),
          h("div",{class:"task-inbox-actions"},[
            h("button",{class:"btn sm",type:"button",onclick:function(){if(me.role==="rop"){requestedProblem=t.id;requestedManager=t.manager_id;go("problems");}else go("mytasks");}},[me.role==="rop"?"Открыть и передать менеджеру":"Открыть поручение"]),
            me.role==="mgr" && t.trainer_client_id?h("button",{class:"btn ghost sm",type:"button",onclick:function(){requestedTrainerClient=t.trainer_client_id;go("train");}},["Отработать в тренажёре"]):null
          ])
        ]);
      }));
      container.hidden=false;
      var key="timecode_task_reminder_"+me.id+"_"+new Date().toLocaleDateString("en-CA");
      try { if(!localStorage.getItem(key)) { localStorage.setItem(key,"1"); showActionToast("У вас есть поручения для отработки: "+tasks.length,6000); } } catch(e) {}
    }).catch(function(){container.remove();});
  }
  var requestedProblem=null, requestedManager=null;
  function go(k) {
    if (k === "upload" && me.role === "mgr") k = "calls";
    if(k!=="problems")refreshProblemScreen=null;
    if(k!=="mytasks")refreshMyTasksScreen=null;
    clearTimeout(pollTimer);
    if(k!=="call") state.callSource=null;
    if (leaveHook) { var lh = leaveHook; leaveHook = null; try { lh(); } catch (e) {} }
    state.screen = k; buildNav(); addQuota();
    $("#ttl").textContent = k === "calls" && me.role === "mgr" ? "Мои звонки" : TITLES[k];
    var r = $("#screens"); r.innerHTML = "";
    if (info && info.verified === false) r.appendChild(verifyBanner());
    var notice = currentAccessNotice(k);
    if (notice) r.appendChild(notice);
    if (me.role==="rop" || me.role==="mgr") {
      if(k==="problems" && me.role==="rop") {
        var inbox=h("section",{class:"task-inbox",hidden:true}); r.appendChild(inbox); renderTaskInbox(inbox);
      }
    }
    ({ dash: scrDash, calls: scrCalls, call: scrCall, upload: scrUpload, train: scrTrain, mytasks: scrMyTasks, rank: scrRank, analytics: scrAnalytics, audit: scrAudit, problems: scrProblems, team: scrTeam, rubric: scrRubric, settings: scrSettings, plans: scrPlans, integr: scrIntegr, admin: scrAdmin }[k])(r);
    window.scrollTo({ top: 0 });
  }
  function ruTitle(code) { var c = (RUBRIC || []).filter(function (x) { return x.code === code; })[0]; return c ? c.title : code; }
  function loading() { return h("div", { class: "empty" }, [h("span", { class: "spin" }), "Загрузка…"]); }
  function fail(box, e) { box.innerHTML = ""; box.appendChild(h("div", { class: "err" }, ["Ошибка: " + e.message])); }

  /* ===================== дашборд ===================== */
  function kpi(k, v, d) {
    return h("div", { class: "kpi" }, [h("div", { class: "k" }, [k]), h("div", { class: "v" }, [v]), d ? h("div", { class: "d" }, [d]) : null]);
  }
  function thoughtOfDay() {
    var thoughts = (window.TIMECODE_THOUGHTS || {})[me.role] || (window.TIMECODE_THOUGHTS || {}).mgr || [];
    var item = thoughts[Math.floor(Date.now() / 86400000) % thoughts.length];
    if (!item) return "Каждый день — возможность сделать следующий разговор лучше.";
    if (typeof item === "string") return item;
    return h("span", {}, [item.text]);
  }
  function crmLogo(id) {
    var logos = { bitrix24: "bitrix24.svg", amocrm: "amocrm.svg", onecrm: "1c-crm.png", uis: "uis.png", zadarma: "zadarma.svg", retailcrm: "retailcrm.svg", megaplan: "megaplan-icon.jpg" };
    var span = h("span", { class:"crm-mark crm-mark-" + id, "aria-hidden":"true" });
    if (logos[id]) span.appendChild(h("img", { src:"/assets/crm/" + logos[id], alt:"", loading:"lazy", decoding:"async" }));
    else if (id === "mango") span.appendChild(h("span", { style:"font:800 9px/1.05 Arial,sans-serif;letter-spacing:.02em;text-align:center;color:#ef5423" }, ["MANGO", h("br", {}), h("span", { style:"font-size:7px;letter-spacing:.11em" }, ["OFFICE"])]));
    else if (id === "sipuni") span.appendChild(h("span", { style:"font:800 12px/1 Arial,sans-serif;letter-spacing:.02em;color:#e54b3c" }, ["sipuni"]));
    return span;
  }
  function firstName(name) {
    var parts = (name || "").trim().split(/\s+/).filter(Boolean);
    if (parts.length >= 3) {
      var patronymic = /(?:ович|евич|ич|овна|евна|ична)$/i;
      if (patronymic.test(parts[2])) return parts[1]; // Фамилия Имя Отчество
      if (patronymic.test(parts[1])) return parts[0]; // Имя Отчество Фамилия
    }
    return parts[0] || "";
  }
  function genitiveFirstName(name) {
    var first = firstName(name), lower = first.toLocaleLowerCase("ru-RU");
    var irregular = { "лев": "Льва", "павел": "Павла", "пётр": "Петра", "петр": "Петра", "любовь": "Любови" };
    if (irregular[lower]) return irregular[lower];
    if (!/^[А-ЯЁа-яё-]+$/.test(first)) return first;
    if (/[я]$/i.test(first)) return first.slice(0, -1) + "и";
    if (/а$/i.test(first)) return first.slice(0, -1) + (/[гкхжчшщц]а$/i.test(first) ? "и" : "ы");
    if (/й$/i.test(first)) return first.slice(0, -1) + "я";
    if (/ь$/i.test(first)) return first.slice(0, -1) + "я";
    if (/[еёиоуыэю]$/i.test(first)) return first;
    return first + "а";
  }
  function greeting(name) {
    var hr = new Date().getHours();
    var part = hr < 5 ? "Доброй ночи" : hr < 12 ? "Доброе утро" : hr < 18 ? "Добрый день" : "Добрый вечер";
    var first = firstName(name);
    return part + (first ? ", " + first : "") + "!";
  }
  function greetingCard() {
    return h("div", { class: "card p" }, [
      h("b", { style: "font-size:18px" }, [greeting(me.name)]),
      h("p", { class: "sub2", style: "margin:8px 0 0" }, [h("span", { class: "tag mute", style: "margin-right:8px" }, ["Мысль дня"]), thoughtOfDay()])
    ]);
  }
  function quickTile(label, icon, onclick) {
    return h("button", { class: "qtile", type: "button", onclick: onclick }, [
      h("span", { class: "qticon", html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="' + icon + '"/></svg>' }),
      label
    ]);
  }
  function quickActions() {
    var tiles = me.role === "mgr"
      ? [["Тренажёр", ICONS.train, "train"], ["Мои звонки", ICONS.calls, "calls"], ["Рейтинг", ICONS.rank, "rank"]]
      : me.role === "rop"
        ? [["Загрузить звонок", ICONS.up, "upload"], ["Звонки", ICONS.calls, "calls"], ["Аналитика", ICONS.ana, "analytics"], ["Команда", ICONS.team, "team"]]
        : [["Загрузить звонок", ICONS.up, "upload"], ["Звонки", ICONS.calls, "calls"], ["Аналитика", ICONS.ana, "analytics"], ["Команда", ICONS.team, "team"]];
    return h("div", { class: "qgrid" }, tiles.map(function (t) {
      return quickTile(t[0], t[1], function () { go(t[2]); });
    }));
  }
  /* ---- «главное сейчас» и прогноз: только у владельца и руководителя, и только если на это есть данные ---- */
  function nowBanner(s) {
    var dismissKey = "timecode_now_banner_dismissed_" + me.id;
    try { if (sessionStorage.getItem(dismissKey) === "1") return null; } catch (e) {}
    var mgrs = s.managers.filter(function (m) { return m.calls >= 2; }).sort(function (a, b) { return a.score - b.score; });
    var worstMgr = mgrs[0], worstCode = s.weakest[0];
    if (!worstMgr || !worstCode) return null;
    var banner = h("div", { class: "fcast now-banner" }, [
      h("div", { class: "now-banner-copy" }, [
        h("b", {}, ["Главное сейчас: "]),
        "В отделе чаще всего не выполняют пункт «" + ruTitle(worstCode.code) + "»" + (worstCode.share ? " — так в " + worstCode.share + "% звонков" : "") + ". ",
        h("span", {}, ["Самая низкая средняя оценка у " + genitiveFirstName(worstMgr.name) + " — " + worstMgr.score + " из 100 по " + worstMgr.calls + " звонкам."])
      ]),
      h("button", { class: "now-banner-close", type: "button", "aria-label": "Закрыть сообщение «Главное сейчас»", title: "Закрыть", onclick: function () {
        try { sessionStorage.setItem(dismissKey, "1"); } catch (e) {}
        banner.remove();
      } }, ["×"])
    ]);
    return banner;
  }
  function forecastLine(weeks) {
    var pts = []; weeks.forEach(function (w, i) { if (w.score != null) pts.push([i, w.score]); });
    if (pts.length < 3) return null;
    var n = pts.length, sx = 0, sy = 0, sxy = 0, sxx = 0;
    pts.forEach(function (p) { sx += p[0]; sy += p[1]; sxy += p[0] * p[1]; sxx += p[0] * p[0]; });
    var denom = n * sxx - sx * sx; if (!denom) return null;
    var slope = (n * sxy - sx * sy) / denom, intercept = (sy - slope * sx) / n;
    var future = Math.max(0, Math.min(100, Math.round(intercept + slope * (weeks.length - 1 + 4))));
    var dir = slope > 0.3 ? "растёт" : slope < -0.3 ? "снижается" : "держится на одном уровне";
    var forecast=h("div",{class:"fcast now-banner"},[h("div",{},[
      h("b", {}, ["Прогноз: "]),
      "средняя оценка команды " + dir + ", при текущей динамике через 4 недели она будет около " + future + " из 100. ",
      ""
    ]),h("button",{class:"notice-close",type:"button","aria-label":"Закрыть прогноз",onclick:function(){sessionStorage.setItem("timecode_forecast_hidden_"+me.id,"1");forecast.remove();}},["×"])]);
    return sessionStorage.getItem("timecode_forecast_hidden_"+me.id)?null:forecast;
  }
  function refreshDashboardProblems(card) {
    var request=String((Number(card.dataset.request)||0)+1);
    card.dataset.request=request;
    api("/api/problems").then(function(d){
      if(card.dataset.request!==request || !card.isConnected || state.screen!=="dash")return;
      var ps=(d.problems||[]).filter(function(x){return x.status!=="closed";});
      var signature=JSON.stringify(ps.map(function(x){return [x.title,x.frequency];}));
      if(card.dataset.signature===signature)return;
      card.dataset.signature=signature;
      var children=[h("div",{class:"ch"},[h("h2",{},["Проблемы отдела"]),h("span",{class:"tag "+(ps.length?"warn":"mute")},[ps.length+" активных"])])];
      children.push(ps.length?h("p",{},["Чаще всего не выполняется критерий «"+ps[0].title+"» · "+ps[0].frequency+"% звонков"]):h("p",{class:"sub2"},["Активных повторяющихся проблем нет."]));
      children.push(h("button",{class:"btn ghost sm",type:"button",onclick:function(){go("problems");}},["Посмотреть проблемы"]));
      card.replaceChildren.apply(card,children);
    }).catch(function(){
      if(!card.isConnected || card.dataset.request!==request || card.dataset.signature)return;
      card.replaceChildren(h("h2",{},["Проблемы отдела"]),h("p",{class:"sub2"},["Не удалось загрузить данные."]));
    });
  }
  function dashboardStatsSignature(s) {
    // The API includes rolling timestamps on every request.
    var stable=Object.assign({},s,{
      currentPeriod:Object.assign({},s.currentPeriod,{to:undefined}),
      weeks:(s.weeks||[]).map(function(w){return {score:w.score,calls:w.calls};})
    });
    return JSON.stringify(stable);
  }
  var dashboardCache=null;
  var assistantWidget=null;
  function mountAssistantWidget() {
    if(assistantWidget) { assistantWidget.remove(); assistantWidget=null; }
    if(!me || (me.role!=="owner" && me.role!=="rop")) return;
    var questions=["Какие звонки проверить?","Что чаще не получается?","Как изменилось качество?","Как работают менеджеры?"];
    var result=h("div",{class:"tc-chat-result","aria-live":"polite"},["Выберите вопрос о звонках за последние 7 дней."]);
    var panel=h("section",{class:"tc-chat-panel",role:"dialog","aria-label":"Помощник руководителя",hidden:""});
    var launcher=h("button",{class:"tc-chat-launch",type:"button","aria-label":"Открыть помощника","aria-expanded":"false",html:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.5 8.5 0 0 1-8.5 8.5H4l2-4a8.5 8.5 0 1 1 15-4.5Z"/><path d="M9 11h7M9 14h4"/></svg>'});
    function open(value) {
      panel.hidden=!value; launcher.setAttribute("aria-expanded",String(value));
      launcher.setAttribute("aria-label",value?"Закрыть помощника":"Открыть помощника");
      if(value) close.focus(); else launcher.focus();
    }
    var close=h("button",{class:"tc-chat-close",type:"button","aria-label":"Закрыть помощника",onclick:function(){open(false);}},["×"]);
    var buttons=questions.map(function(q,i){return h("button",{class:"tc-chat-question",type:"button",onclick:function(){
      result.replaceChildren(loading());
      jpost("/api/sales-assistant",{question:i}).then(function(d){
        result.replaceChildren(h("b",{},[q]),h("p",{style:"white-space:pre-line"},[d.text]));
        (d.calls||[]).forEach(function(c){result.appendChild(h("button",{class:"tc-chat-question",type:"button",onclick:function(){
          open(false); state.callSource=null;state.call=c.id;go("call");
        }},["Открыть звонок #"+c.id+(c.at!=null?" · "+mmss(c.at):"")]));});
      }).catch(function(e){result.replaceChildren(h("p",{class:"err"},[e.message]));});
    }},[q]);});
    panel.appendChild(h("header",{class:"tc-chat-header"},[h("b",{},["Помощник руководителя"]),close]));
    panel.appendChild(h("div",{class:"tc-chat-body"},[result,h("div",{class:"tc-chat-questions"},buttons)]));
    launcher.addEventListener("click",function(){open(panel.hidden);});
    panel.addEventListener("keydown",function(e){if(e.key==="Escape") open(false);});
    assistantWidget=h("div",{class:"tc-chat-widget"},[panel,launcher]);
    document.body.appendChild(assistantWidget);
  }
  function scrDash(r) {
    var identity=String(me.id)+":"+String(me.company_id||"")+":"+me.role;
    if(dashboardCache && dashboardCache.identity!==identity){
      if(dashboardCache.unmount)dashboardCache.unmount();
      dashboardCache=null;
    }
    var cached=dashboardCache;
    var box=cached?cached.box:h("div", { style: "display:flex;flex-direction:column;gap:16px" }, [loading()]);
    if(cached){
      box.classList.add("dashboard-settled");
    }
    r.appendChild(box);
    if(cached){
      box.classList.remove("dashboard-return");
      void box.offsetWidth;
      box.classList.add("dashboard-return");
      animateDashboardValues(box);
    }
    api("/api/stats").then(function (s) {
      if(!box.isConnected || state.screen!=="dash")return;
      var signature=dashboardStatsSignature(s);
      if(cached && cached.signature===signature){
        var summary=box.querySelector(".problem-summary");
        if(summary)refreshDashboardProblems(summary);
        return;
      }
      var previousSummary=cached?box.querySelector(".problem-summary"):null;
      var previousValues=new Map();
      if(cached)box.querySelectorAll(".dashboard-value").forEach(function(el){
        previousValues.set(el.dataset.metric,Number(el.dataset.target));
      });
      if(cached && cached.unmount)cached.unmount();
      if(!cached)box.classList.remove("dashboard-settled");
      box.innerHTML = "";
      dashboardCache={identity:identity,box:box,signature:signature,unmount:null};
      box.appendChild(greetingCard());
      if (me.role === "owner" && !localStorage.getItem("timecode_owner_intro_" + me.id)) {
        var intro = h("div", { class: "card p" }, [
          h("b", { style: "font-size:18px" }, ["Добро пожаловать в кабинет владельца"]),
          h("p", { class: "sub2" }, ["Начните с записи звонка, добавьте руководителя и посмотрите отчёт. Если нужна помощь, напишите нам."]),
          h("div", { style: "display:flex;gap:8px;flex-wrap:wrap;margin-top:12px" }, [
            h("button", { class: "btn sm", type: "button", onclick: function () { go("upload"); } }, ["Загрузить звонок"]),
            h("button", { class: "btn ghost sm", type: "button", onclick: function () { go("team"); } }, ["Добавить команду"]),
            h("button", { class: "btn ghost sm", type: "button", onclick: function () { $("#support").click(); } }, ["Запросить помощь"]),
            h("button", { class: "btn ghost sm", type: "button", onclick: function () { localStorage.setItem("timecode_owner_intro_" + me.id, "1"); intro.remove(); } }, ["Понятно"])
          ])
        ]);
        box.appendChild(intro);
      }
      box.appendChild(quickActions());
      if (me.role !== "mgr") {
        box.appendChild(h("button", { class: "btn", type: "button", style: "width:100%;font-size:17px;padding:16px", onclick: function () { go("audit"); } }, ["Открыть отчёт по звонкам"]));
        var problemSummary=previousSummary||h("div",{class:"card p problem-summary"},[h("h2",{},["Проблемы отдела"])]);
        box.appendChild(problemSummary);
        refreshDashboardProblems(problemSummary);
      }
      if(s.trainingCount!=null) box.appendChild(h("div",{class:"card p",style:"display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap"},[
        h("div",{},[h("b",{},["Тренировки на этой неделе"]),h("div",{class:"sub2"},[auditPlural(s.trainingCount,"тренировка","тренировки","тренировок")])]),
        h("button",{class:"btn ghost sm",type:"button",onclick:function(){callF.res="training";callF.offset=0;callF.period="thisWeek";go("calls");}},["Посмотреть тренировки"])
      ]));
      if (!s.total && !s.processing) {
        var managerWelcome = me.role === "mgr";
        box.appendChild(h("div", { class: "card p" }, [
          h("b", { style: "font-size:19px" }, ["Добро пожаловать в Таймкод"]),
          h("p", { class: "sub2", style: "margin:7px 0 16px" }, [managerWelcome ? "Когда руководитель загрузит записи, здесь появятся ваши звонки и разборы." : "За несколько минут вы получите первый разбор реального звонка. Дальше система сама покажет слабые места отдела."]),
          h("div", { class: "onboard-grid" }, [
            me.role === "mgr"
              ? h("div", { class: "onboard-step" }, [h("b", {}, ["1. Записи загружает руководитель"]), h("span", { class: "sub2" }, ["После загрузки вы сможете открыть их разборы в своих звонках."])])
              : h("div", { class: "onboard-step" }, [h("b", {}, ["1. Загрузите звонок"]), h("span", { class: "sub2" }, ["Подойдут mp3, wav, ogg, amr и m4a."]), h("button", { class: "btn sm", type: "button", onclick: function () { go("upload"); } }, ["Загрузить запись"])]),
            me.role === "mgr"
              ? h("div", { class: "onboard-step" }, [h("b", {}, ["2. Посмотрите свои звонки"]), h("span", { class: "sub2" }, ["Здесь будут записи и разборы ваших разговоров."]), h("button", { class: "btn ghost sm", type: "button", onclick: function () { go("calls"); } }, ["Мои звонки"])])
              : h("div", { class: "onboard-step" }, [h("b", {}, ["2. Пригласите команду"]), h("span", { class: "sub2" }, ["Добавьте руководителя или менеджеров в разделе «Команда»."]), h("button", { class: "btn ghost sm", type: "button", onclick: function () { go("team"); } }, ["Открыть команду"])]),
            h("div", { class: "onboard-step" }, [h("b", {}, ["3. Нужна помощь?"]), h("span", { class: "sub2" }, ["Напишите в поддержку — пока отвечаем лично."]), h("button", { class: "btn ghost sm", type: "button", onclick: function () { $("#support").click(); } }, ["Запросить помощь"])])
          ])
        ]));
        return;
      }
      if (me.role !== "mgr") { var nb = nowBanner(s); if (nb) box.appendChild(nb); }
      box.appendChild(h("div", { class: "kpis" }, [
        dashboardValue("Звонков разобрано · эта неделя",Number(s.currentPeriod.calls)||0,String,s.processing ? "ещё в обработке: " + s.processing : ""),
        s.currentPeriod.average != null ? dashboardValue("Средняя оценка",Number(s.currentPeriod.average),function(n){return n+" из 100";},s.currentPeriod.delta != null ? (s.currentPeriod.delta >= 0 ? "↑ " : "↓ ") + Math.abs(s.currentPeriod.delta) + " к прошлой неделе" : "нет данных для сравнения") : kpi("Средняя оценка","—","нет данных для сравнения"),
        s.currentPeriod.nextStepShare != null ? dashboardValue("Со следующим шагом",Number(s.currentPeriod.nextStepShare),function(n){return n+"%";}) : kpi("Со следующим шагом","—",""),
        s.noContact ? dashboardValue("Дозвон до ЛПР",Number(s.total)||0,function(n){return n+" из "+s.attempts;},"Без разговора: "+s.noContact) : null
      ]));
      if (me.role !== "mgr") box.appendChild(moneyCard(s.money));
      animateDashboardValues(box,cached?previousValues:null);
      var chartMount=weeksChart(s.weeks);
      dashboardCache.unmount=chartMount._unmount;
      box.appendChild(chartMount);
      if (me.role !== "mgr") { var fc = forecastLine(s.weeks); if (fc) box.appendChild(fc); }
      var g = h("div", { class: "grid g2" }, []);
      if (me.role !== "mgr") g.appendChild(managersCard(s.managers));
      g.appendChild(weakCard(s.weakest));
      box.appendChild(g);
      // Reattaching the dashboard must not replay chart entrance effects.
      if(!cached)setTimeout(function(){box.classList.add("dashboard-settled");},1200);
    }).catch(function (e) {
      if(box.isConnected && !cached)fail(box,e);
    });
  }
  function scrAudit(r) {
    var today=new Date(),startDate=new Date(today); startDate.setDate(startDate.getDate()-29);
    function dateValue(d){return d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0")+"-"+String(d.getDate()).padStart(2,"0");}
    var fromInput=h("input",{class:"inp",type:"date",value:dateValue(startDate),"aria-label":"Дата начала периода"});
    var toInput=h("input",{class:"inp",type:"date",value:dateValue(today),"aria-label":"Дата конца периода"});
    var periodMode="30";
    var rangeMessage=h("span",{class:"sub2",hidden:true});
    function shortDate(value){return new Date(value+"T12:00:00").toLocaleDateString("ru-RU",{day:"numeric",month:"short"});}
    function rangeLabel(){return shortDate(fromInput.value)+" — "+shortDate(toInput.value);}
    var rangeSummary=h("summary",{},["Выбрать даты"]);
    var applyPeriod=h("button",{class:"btn sm",type:"button"},["Применить"]);
    var rangeMenu=h("details",{class:"audit-date-menu"},[
      rangeSummary,h("div",{class:"audit-date-popover"},[
        h("label",{},[h("span",{class:"sub2"},["С"]),fromInput]),
        h("label",{},[h("span",{class:"sub2"},["По"]),toInput]),applyPeriod,rangeMessage
      ])
    ]);
    var managerSelect=h("select",{class:"audit-manager-select","aria-label":"Менеджер"},[h("option",{value:""},["Все менеджеры"])]);
    var periodButtons=[
      ["7","7 дней"],["30","30 дней"],["90","90 дней"],["all","За всё время"]
    ].map(function(item){return h("button",{class:"audit-period-button",type:"button","data-period":item[0],"aria-pressed":item[0]==="30"?"true":"false",onclick:function(){
      periodMode=item[0];
      if(periodMode!=="all"){
        var days=Number(periodMode),end=new Date(),start=new Date(end);
        start.setDate(start.getDate()-days+1);
        fromInput.value=dateValue(start);toInput.value=dateValue(end);
      }
      updatePeriodControls();loadAudit();
    }},[item[1]]);});
    function updatePeriodControls(){
      periodButtons.forEach(function(button){button.setAttribute("aria-pressed",button.getAttribute("data-period")===periodMode?"true":"false");});
      rangeSummary.textContent=periodMode==="custom"?rangeLabel():"Выбрать даты";
      rangeMessage.hidden=true;
    }
    var periodControls=h("div",{class:"audit-filters","aria-label":"Период отчёта"},periodButtons.concat(rangeMenu));
    var requestVersion=0, selectedManager="";
    var box=h("div",{class:"audit-report-loading"},[loading()]);
    var printPeriod=h("strong",{},["—"]),printManager=h("span",{},["Все менеджеры"]),printDuration=h("span",{},["0 минут"]);
    var printBrand=h("header",{class:"audit-print-brand"},[
      h("div",{class:"audit-print-brand-main"},[
        h("span",{class:"audit-print-logo",html:'<svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="9" fill="#df4b0d"/><path d="M4 16h4l2.4-7 4 14 3.2-10 2.2 6H28" fill="none" stroke="#fff8ef" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>'}),
        h("div",{},[h("strong",{},["Таймкод"]),h("span",{},["Управленческий отчёт по звонкам"])])
      ]),
      h("div",{class:"audit-print-brand-details"},[h("span",{},["Период отчёта"]),printPeriod,printManager,printDuration]),
      h("div",{class:"audit-print-qr"},[h("img",{src:"/assets/timecode-report-qr.svg",alt:"QR-код сайта Таймкод"}),h("span",{},["timecode-calls.ru"])])
    ]);
    var heading=h("header",{class:"audit-head audit-page-head"},[
      h("div",{class:"audit-heading"},[
        h("span",{class:"audit-eyebrow"},["Управленческий отчёт"]),
        h("h2",{},["Сводка отдела"]),
        h("p",{class:"audit-description"},["Завершённые реальные разговоры компании с разбором."])
      ]),
      h("div",{class:"audit-toolbar"},[
        periodControls,
        h("label",{class:"audit-manager-filter"},[h("span",{},["Менеджер"]),managerSelect]),
        h("button",{class:"btn ghost sm audit-print",type:"button",onclick:function(){window.print();}},["Сохранить PDF"])
      ])
    ]);
    r.appendChild(printBrand);r.appendChild(heading);r.appendChild(box);
    function loadAudit(){
      var from=fromInput.value,to=toInput.value;
      if(periodMode!=="all"&&(!from||!to||from>to)){rangeMessage.hidden=false;rangeMessage.className="err";rangeMessage.textContent="Укажите обе даты; начало периода должно быть не позже конца.";return;}
      rangeMessage.hidden=true; applyPeriod.disabled=true; rangeMenu.open=false;
      if(periodMode==="custom")rangeSummary.textContent=rangeLabel();
      var version=++requestVersion;
      box.className="audit-report-loading"; box.replaceChildren(loading());
      var query=periodMode==="all"?"?period=all":"?from="+encodeURIComponent(from)+"&to="+encodeURIComponent(to);
      if(selectedManager)query+="&manager="+encodeURIComponent(selectedManager);
      api("/api/audit"+query).then(function(a){
      if(version!==requestVersion)return;
      managerSelect.replaceChildren(h("option",{value:""},["Все менеджеры"]));
      (a.managers||[]).forEach(function(m){managerSelect.appendChild(h("option",{value:String(m.id)},[m.name]));});
      managerSelect.value=selectedManager;
      box.innerHTML=""; box.className="audit-report";
      var period = a.allTime?"За всё время":a.periodFrom!=null&&a.periodTo!=null
        ? new Date(a.periodFrom).toLocaleDateString("ru-RU",{timeZone:"Europe/Moscow"})+" — "+new Date(a.periodTo).toLocaleDateString("ru-RU",{timeZone:"Europe/Moscow"})
        : rangeLabel();
      var volume = auditDuration(a.duration);
      var managerName=selectedManager?((a.managers||[]).find(function(m){return String(m.id)===selectedManager;})||{}).name:"Все менеджеры";
      printPeriod.textContent=period;printManager.textContent="Менеджер: "+(managerName||"Все менеджеры");printDuration.textContent="Суммарная длительность: "+volume;
      box.appendChild(h("div",{class:"audit-period"},[
        h("span",{class:"audit-period-label"},["Выбранная выборка"]),
        h("strong",{},[period]),
        h("span",{class:"audit-volume"},[managerName?"Менеджер: "+managerName:"Все менеджеры"]),
        h("span",{class:"audit-volume"},["Суммарная длительность звонков: "+volume])
      ]));
      if(!a.ready){
        var minimum=a.minimumCalls||3, currentCalls=Number(a.calls)||0;
        box.appendChild(h("section",{class:"audit-empty"},[
          h("span",{class:"audit-empty-mark","aria-hidden":"true"},[String(a.calls||0)]),
          h("div",{},[
            h("h3",{},["Пока недостаточно звонков для сводки"]),
            h("p",{},["Минимум для отчёта — "+auditPlural(minimum,"звонок","звонка","звонков")+" с разбором. Сейчас в выборке "+currentCalls+" из "+minimum+"."])
          ])
        ]));
        if((a.trend||[]).some(function(p){return p.score!=null;})) box.appendChild(auditTrendChart(a.trend,a.trendUnit));
        return;
      }

      var topErrors=Array.isArray(a.topErrors)?a.topErrors:[];
      var recommendations=Array.isArray(a.recommendations)?a.recommendations:[];
      var highRiskCalls=Number(a.highRiskCalls)||0;
      var stats=h("section",{class:"audit-stats","aria-label":"Основные показатели"},[
        auditStat("Звонков в отчёте",String(a.calls||0),"завершённые реальные", ""),
        auditStat("Длительность",auditDuration(a.duration),"суммарно", ""),
        auditStat("Средняя оценка",a.averageScore==null?"—":String(a.averageScore),"из 100 баллов", ""),
        auditStat("Без следующего шага",a.withoutNextStep==null?"—":a.withoutNextStep+"%",auditPlural(Number(a.withoutNextStepCalls)||0,"звонок","звонка","звонков"), "risk")
      ]);
      box.appendChild(stats);
      animateAuditStats(stats);
      var insightGrid=h("div",{class:"audit-insight-grid"},[auditTrendChart(a.trend||[],a.trendUnit)]);
      box.appendChild(insightGrid);

      var lead=topErrors[0]||null;
      var focusText=lead
        ? "Пункт оценочной карты «"+lead.title+"» — самый частый повторяющийся сбой в выборке. Ниже есть цитаты для перепроверки."
        : "В этой выборке нет повторяющихся ошибок с подтверждёнными цитатами. Продолжайте проверять звонки по оценочной карте.";
      var focus=h("section",{class:"audit-focus"},[
        h("div",{class:"audit-focus-copy"},[
          h("span",{class:"audit-section-kicker"},["Главный фокус"]),
          h("h3",{},[lead?"Чаще всего пропускают":"Повторяющихся ошибок не найдено"]),
          h("p",{},[focusText]),
          lead?h("div",{class:"audit-focus-count"},[
            h("strong",{},[String(lead.count)]),
            h("span",{},["из "+a.calls+" звонков · "+lead.share+"% выборки"])
          ]):null,
        ]),
        h("div",{class:"audit-risk"},[
          h("span",{class:"audit-section-kicker"},[a.avgCheck>0?"Оценка риска потерь":"Сильный сигнал"]),
          h("strong",{class:"audit-risk-value"},[a.avgCheck>0?money(a.potentialLoss):auditPlural(highRiskCalls,"звонок","звонка","звонков")]),
          a.avgCheck>0?null:h("p",{},["Сильный сигнал риска найден в "+auditPlural(highRiskCalls,"звонке","звонках","звонках")+". Средний чек не указан, поэтому денежная оценка не рассчитывается."]),
          a.avgCheck>0?h("span",{class:"audit-risk-foot"},["Средний чек: "+money(a.avgCheck)]):null
        ])
      ]);
      insightGrid.appendChild(focus);

      var issueSection=h("section",{class:"audit-issues"},[
        h("div",{class:"audit-section-head"},[
          h("div",{},[
            h("h3",{},["Что повторяется в звонках"]),
            h("p",{},["Частые ошибки с цитатами и точками в записи"])
          ]),
          h("span",{class:"audit-count-tag"},[auditPlural(topErrors.length,"повторяющаяся ошибка","повторяющиеся ошибки","повторяющихся ошибок")])
        ])
      ]);
      if(!topErrors.length) issueSection.appendChild(h("p",{class:"audit-no-issues"},["В этой выборке нет системных ошибок с подтверждёнными цитатами."]));
      topErrors.forEach(function(e,index){
        var share=Math.max(0,Math.min(100,Number(e.share)||0));
        var citations=Array.isArray(e.citations)?e.citations:[];
        function citationCard(c){
          var at=c.at==null?"Секунда не указана":Math.floor(c.at)+" сек.";
          return h("article",{class:"audit-citation"},[
            h("blockquote",{},["«"+c.quote+"»"]),
            h("div",{class:"audit-citation-meta"},[
              h("span",{},[at]),
              h("button",{class:"audit-open",type:"button","aria-label":"Открыть звонок #"+c.callId,onclick:function(){state.call=c.callId;go("call");}},["Открыть звонок",h("span",{"aria-hidden":"true"},["↗"])])
            ])
          ]);
        }
        var evidence=h("div",{class:"audit-evidence"});
        citations.slice(0,2).forEach(function(c){evidence.appendChild(citationCard(c));});
        if(citations.length>2){
          var moreCount=citations.length-2;
          var more=h("details",{class:"audit-more"},[
            h("summary",{},["Показать ещё "+auditPlural(moreCount,"цитату","цитаты","цитат")]),
            h("div",{class:"audit-more-list"},citations.slice(2).map(citationCard))
          ]);
          evidence.appendChild(more);
        }
        if(!citations.length)evidence.appendChild(h("p",{class:"audit-no-citation"},["Для этого критерия нет подтверждённых цитат в выборке."]));
        issueSection.appendChild(h("article",{class:"audit-issue"},[
          h("div",{class:"audit-issue-rank","aria-hidden":"true"},[String(index+1).padStart(2,"0")]),
          h("div",{class:"audit-issue-main"},[
            h("h4",{},[e.title]),
            h("span",{class:"audit-issue-status"},["Не выполнено"]),
            h("div",{class:"audit-issue-frequency"},[
              h("strong",{},[e.count+" из "+a.calls]),
              h("span",{},[share+"% звонков"])
            ]),
            h("div",{class:"audit-meter","aria-hidden":"true"},[h("span",{style:"width:"+share+"%"})])
          ]),
          evidence
        ]));
      });
      box.appendChild(issueSection);

      if(recommendations.length){
        box.appendChild(h("section",{class:"audit-recommendations"},[
          h("div",{class:"audit-section-head"},[
            h("div",{},[
              h("h3",{},["Что сделать дальше"]),
              h("p",{},["Рекомендации по этой выборке"])
            ])
          ]),
          h("ol",{class:"audit-recommendation-list"},recommendations.map(function(x,i){return h("li",{},[
            h("span",{class:"audit-recommendation-number","aria-hidden":"true"},[String(i+1).padStart(2,"0")]),
            h("p",{},[x])
          ]);} ))
        ]));
      }
      if(a.truncated) box.appendChild(h("p",{class:"audit-period-warning"},[a.allTime?"За всё время найдено больше 5 000 звонков. В отчёт вошли последние 5 000 записей.":"В выбранном диапазоне больше 5 000 звонков. В отчёт вошли последние 5 000; сузьте даты, чтобы увидеть остальные отдельно."]));
      box.appendChild(h("p",{class:"audit-disclaimer"},[
        "В отчёт входят завершённые реальные разговоры с разбором; тренировки, демо, ошибки и недозвоны исключены. Денежная оценка, если она рассчитана, — условный ориентир, а не подтверждение потерянных сделок."
      ]));
      }).catch(function(e){if(version===requestVersion)fail(box,e);}).finally(function(){if(version===requestVersion)applyPeriod.disabled=false;});
    }
    applyPeriod.addEventListener("click",function(){periodMode="custom";updatePeriodControls();loadAudit();});
    managerSelect.addEventListener("change",function(){selectedManager=managerSelect.value;loadAudit();});
    [fromInput,toInput].forEach(function(input){input.addEventListener("keydown",function(e){if(e.key==="Enter"){periodMode="custom";updatePeriodControls();loadAudit();}});});
    loadAudit();
  }
  function auditTrendChart(points,unit) {
    var valid=points.filter(function(p){return p.score!=null&&Number.isFinite(Number(p.score));});
    var card=h("section",{class:"card audit-trend"},[
      h("div",{class:"ch"},[h("div",{},[h("h2",{},["Динамика средней оценки"]),h("span",{class:"sub2"},[unit==="day"?"По дням · баллы из 100":"По неделям · баллы из 100"])]),h("span",{class:"audit-trend-legend"},[h("i",{"aria-hidden":"true"}),"Оценка"])])
    ]);
    if(!valid.length){card.appendChild(h("div",{class:"empty"},["Нет оценок за выбранный период"]));return card;}
    var width=700,height=280,left=46,right=18,top=22,bottom=38,focusedPoint=null,activeIndex=null;
    function x(i){return left+(width-left-right)*(points.length===1?.5:i/(points.length-1));}
    function y(score){return top+(height-top-bottom)*(1-Math.max(0,Math.min(100,score))/100);}
    var canvas=h("div",{class:"dashboard-trend-canvas audit-trend-canvas"});
    var tooltip=h("div",{class:"dashboard-trend-tooltip audit-trend-tooltip",role:"status",hidden:true});
    function renderSvg(){
      var grid=[0,25,50,75,100].map(function(v){return '<path d="M'+left+' '+y(v)+' H'+(width-right)+'" stroke="var(--line)" stroke-dasharray="4 5"/><text x="0" y="'+(y(v)+4)+'" fill="var(--ink3)" font-size="12">'+v+'</text>';}).join("");
      var observed=valid.map(function(p){return {x:x(points.indexOf(p)),y:y(Number(p.score))};});
      var series="";
      if(observed.length>1){
        var d=observed.map(function(p,index){return (index?"L":"M")+p.x.toFixed(1)+" "+p.y.toFixed(1);}).join(" ");
        var area=d+" L"+observed[observed.length-1].x.toFixed(1)+" "+(height-bottom)+" L"+observed[0].x.toFixed(1)+" "+(height-bottom)+" Z";
        series='<path class="dashboard-trend-area audit-trend-area" d="'+area+'" fill="var(--acc)" opacity=".09"/><path class="dashboard-trend-line audit-trend-line" pathLength="1" d="'+d+'" fill="none" stroke="var(--acc)" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>';
      }
      var labelStep=Math.max(1,Math.ceil(points.length/Math.max(2,Math.floor(width/72))));
      var labels=points.map(function(p,i){if(i!==0&&i!==points.length-1&&i%labelStep!==0)return "";var label=new Date(p.from).toLocaleDateString("ru-RU",{day:"numeric",month:"short",timeZone:"Europe/Moscow"});return '<text x="'+x(i)+'" y="'+(height-7)+'" text-anchor="'+(i===0?"start":i===points.length-1?"end":"middle")+'" fill="var(--ink3)" font-size="11">'+label+'</text>';}).join("");
      var pointMarkup=valid.map(function(p,index){var i=points.indexOf(p),px=x(i),py=y(Number(p.score)),date=new Date(p.from).toLocaleDateString("ru-RU",{day:"numeric",month:"long",year:"numeric",timeZone:"Europe/Moscow"});return '<g class="dashboard-trend-point audit-trend-point" data-point="'+i+'" tabindex="0" role="button" aria-label="'+date+', '+Number(p.score)+' из 100, '+auditPlural(Number(p.calls)||0,"звонок","звонка","звонков")+'" style="animation-delay:'+(180+index*85)+'ms"><circle cx="'+px+'" cy="'+py+'" r="16" fill="transparent"/><circle class="audit-trend-halo" cx="'+px+'" cy="'+py+'" r="10" fill="var(--acc)" opacity="0"/><circle class="audit-trend-dot" cx="'+px+'" cy="'+py+'" r="5" fill="var(--acc)" stroke="var(--card)" stroke-width="2"/><text x="'+px+'" y="'+(py-13)+'" text-anchor="middle" fill="var(--acc)" font-size="12" font-weight="700">'+Number(p.score)+'</text></g>';}).join("");
      pointMarkup+=points.map(function(p,i){if(p.score!=null)return "";var date=new Date(p.from).toLocaleDateString("ru-RU",{day:"numeric",month:"long",year:"numeric",timeZone:"Europe/Moscow"});return '<g class="audit-trend-point" data-point="'+i+'" tabindex="0" role="button" aria-label="'+date+', нет звонков"><rect x="'+(x(i)-12)+'" y="'+top+'" width="24" height="'+(height-top-bottom)+'" fill="transparent"/></g>';}).join("");
      var cursor='<line class="audit-trend-cursor" x1="'+left+'" x2="'+left+'" y1="'+top+'" y2="'+(height-bottom)+'" stroke="var(--acc)" stroke-dasharray="4 4" opacity="0" pointer-events="none"/>';
      canvas.innerHTML='<svg class="dashboard-trend audit-trend-svg" viewBox="0 0 '+width+' '+height+'" role="group" aria-label="Динамика средней оценки. Наведите курсор на график или выберите точку с клавиатуры.">'+grid+series+cursor+pointMarkup+labels+'</svg>';
      canvas.appendChild(tooltip);
    }
    function showPoint(index){
      var item=points[index];if(!item)return;
      var px=x(index),py=item.score==null?top+35:y(Number(item.score)),rect=canvas.querySelector("svg").getBoundingClientRect(),line=canvas.querySelector(".audit-trend-cursor");
      line.setAttribute("x1",px);line.setAttribute("x2",px);line.setAttribute("opacity",".7");
      canvas.querySelectorAll(".audit-trend-point").forEach(function(node){node.classList.toggle("is-active",Number(node.getAttribute("data-point"))===index);});
      tooltip.replaceChildren(
        h("strong",{},[new Date(item.from).toLocaleDateString("ru-RU",{day:"numeric",month:"long",year:"numeric",timeZone:"Europe/Moscow"})]),
        item.score==null?h("span",{},["Нет звонков за "+(unit==="day"?"день":"неделю")]):h("span",{},["Средняя оценка",h("b",{},[Number(item.score)+" / 100"])]),
        h("span",{},["Звонки",h("b",{},[auditPlural(Number(item.calls)||0,"звонок","звонка","звонков")])])
      );
      tooltip.hidden=false;
      var leftPx=px/width*rect.width,topPx=py/height*rect.height;
      tooltip.style.left=Math.max(4,Math.min(canvas.clientWidth-176,leftPx+12))+"px";
      tooltip.style.top=Math.max(4,Math.min(canvas.clientHeight-tooltip.offsetHeight-4,topPx-tooltip.offsetHeight-12))+"px";
      activeIndex=index;
    }
    function hidePoint(){if(focusedPoint!=null)return;tooltip.hidden=true;canvas.querySelector(".audit-trend-cursor").setAttribute("opacity","0");activeIndex=null;canvas.querySelectorAll(".audit-trend-point").forEach(function(node){node.classList.remove("is-active");});}
    function selectNearest(event){var rect=canvas.querySelector("svg").getBoundingClientRect();if(!rect.width)return;var targetX=(event.clientX-rect.left)/rect.width*width,nearest=points.reduce(function(best,p,i){return Math.abs(x(i)-targetX)<Math.abs(x(points.indexOf(best))-targetX)?p:best;},points[0]);showPoint(points.indexOf(nearest));}
    canvas.addEventListener("pointermove",selectNearest);
    canvas.addEventListener("pointerdown",selectNearest);
    canvas.addEventListener("pointerleave",hidePoint);
    canvas.addEventListener("focusin",function(event){var node=event.target.closest(".audit-trend-point");if(node){focusedPoint=Number(node.getAttribute("data-point"));showPoint(focusedPoint);}});
    canvas.addEventListener("focusout",function(event){if(!canvas.contains(event.relatedTarget)){focusedPoint=null;hidePoint();}});
    canvas.addEventListener("keydown",function(event){var node=event.target.closest(".audit-trend-point");if(!node||(event.key!=="ArrowLeft"&&event.key!=="ArrowRight"))return;event.preventDefault();var current=Number(node.getAttribute("data-point")),next=Math.max(0,Math.min(points.length-1,current+(event.key==="ArrowRight"?1:-1)));canvas.querySelector('[data-point="'+next+'"]').focus();});
    function layoutChart(){if(!canvas.isConnected)return;var nextWidth=Math.max(320,Math.round(canvas.getBoundingClientRect().width)||700),nextHeight=nextWidth<600?240:280;if(nextWidth===width&&nextHeight===height)return;width=nextWidth;height=nextHeight;renderSvg();if(activeIndex!=null)showPoint(activeIndex);}
    renderSvg();
    if(typeof ResizeObserver!=="undefined"){var chartObserver=new ResizeObserver(layoutChart);chartObserver.observe(canvas);}
    else window.addEventListener("resize",layoutChart);
    card.appendChild(h("div",{class:"audit-trend-plot"},[canvas]));
    return card;
  }
  function auditStat(label,value,note,kind){
    return h("article",{class:"audit-stat"+(kind?" audit-stat-"+kind:"")},[
      h("span",{class:"audit-stat-label"},[label]),
      h("strong",{class:"audit-stat-value"},[value]),
      h("span",{class:"audit-stat-note"},[note])
    ]);
  }
  function animateCountUp(el,target,format,duration) {
    if(window.matchMedia("(prefers-reduced-motion: reduce)").matches || !Number.isFinite(target) || !target)return;
    var start=null, version=(el._animationVersion||0)+1;
    el._animationVersion=version;
    el.textContent=format(0);
    function frame(time){
      if(!el.isConnected || el._animationVersion!==version)return;
      if(start===null)start=time;
      var progress=Math.min(1,(time-start)/(duration||550));
      el.textContent=format(Math.round(target*(1-Math.pow(1-progress,3))));
      if(progress<1)requestAnimationFrame(frame);
      else el.textContent=format(target);
    }
    requestAnimationFrame(frame);
  }
  function animateAuditStats(stats) {
    stats.querySelectorAll(".audit-stat-value").forEach(function(el){
      var final=el.textContent;
      if(!/^\d+%?$/.test(final))return;
      var target=parseInt(final,10),suffix=final.endsWith("%")?"%":"";
      animateCountUp(el,target,function(n){return n+suffix;});
    });
  }
  function auditDuration(seconds){
    var total=Math.max(0,Math.round(Number(seconds)||0)), minutes=Math.floor(total/60), rest=total%60;
    if(minutes>=60)return Math.floor(minutes/60)+" ч "+String(minutes%60).padStart(2,"0")+" мин";
    return rest?minutes+" мин "+String(rest).padStart(2,"0")+" сек":minutes+" мин";
  }
  function auditPlural(count,one,few,many){
    var n=Math.abs(Number(count)||0),lastTwo=n%100,last=n%10;
    var word=lastTwo>=11&&lastTwo<=14?many:last===1?one:last>=2&&last<=4?few:many;
    return count+" "+word;
  }
  function scrProblems(r) {
    var box=h("div",{class:"problem-list"},[loading()]); r.appendChild(box);
    var clientCatalog=null;
    api("/api/clients").then(function(c){clientCatalog=c.clients||[];}).catch(function(){});
    function trainerPicker(){
      var select=h("select",{class:"inp","aria-label":"Клиент тренажёра"},[h("option",{value:""},["Без тренажёра"])]);
      function fill(){(clientCatalog||[]).forEach(function(c){select.appendChild(h("option",{value:c.id},[c.name+" · "+c.role]));});
        if(select.dataset.initialClient) select.value=select.dataset.initialClient;
      }
      if(clientCatalog)fill();else api("/api/clients").then(function(c){clientCatalog=c.clients||[];fill();}).catch(function(){});
      return select;
    }
    function load(){
      api("/api/problems").then(function(d){
        if(!box.isConnected||state.screen!=="problems")return;
        box.replaceChildren();
        box.appendChild(h("p",{class:"sub2"},["Повторяющиеся ошибки по оценочной карте за последние 30 дней. Выберите сотрудника и передайте короткое поручение."]));
        var items=d.problems||[];
        if(!items.length){box.appendChild(h("div",{class:"card"},[h("div",{class:"empty"},["Повторяющихся проблем пока не найдено."])]));return;}
        var groups={work:h("section",{class:"problem-list"},[h("h2",{},["В работе"])]),attention:h("section",{class:"problem-list"},[h("h2",{},["Требуют внимания"])]),result:h("section",{class:"problem-list"},[h("h2",{},["Результаты и закрытые"])] )};
        var counts={work:0,attention:0,result:0};
        items.sort(function(a,b){return (b.frequency||0)-(a.frequency||0)||(b.calls||0)-(a.calls||0);});
        items.forEach(function(p,index){
          var routes=p.routes||[], people=(p.people||[]).filter(function(u){return u.detected||routes.some(function(x){return x.manager_id===u.id;});});
          var choices=h("div",{class:"problem-people"}), checks=[];
          people.forEach(function(u){
            var route=routes.find(function(x){return x.manager_id===u.id;});
            var check=h("input",{type:"checkbox",value:u.id});
            checks.push(check);
            var destination=me.role==="owner" ? (u.supervisor_name?"Руководитель: "+u.supervisor_name:"Руководитель не назначен") : "";
            var task=(p.taskResults||[]).find(function(t){return t.manager_id===u.id;});
            choices.appendChild(h("label",{class:"problem-person"},[check,h("span",{},[h("b",{},[u.name]),destination?h("small",{class:"sub2"},[destination]):null]),task?h("span",{class:"tag mute"},[task.completed_at?"Выполнено":"Передано менеджеру"]):null]));
          });
          var note=h("textarea",{class:"inp problem-note-input",rows:3,placeholder:"Например, отработать представление и вопрос об имени клиента"});
          note.value="Отработать: "+p.title+".";
          var trainer=trainerPicker();
          var inherited=me.role==="rop" ? routes.find(function(x){return x.recipient_id===me.id && x.trainer_client_id;}) : null;
          if(inherited) {
            trainer.dataset.initialClient=inherited.trainer_client_id;
            trainer.value=inherited.trainer_client_id;
            trainer.addEventListener("change",function(){delete trainer.dataset.initialClient;});
          }
          var suggest=h("button",{class:"btn ghost sm",type:"button",onclick:function(){
            api("/api/clients").then(function(c){var words=(p.title+" "+(p.description||"")).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(function(w){return w.length>4;});
              var ranked=(c.clients||[]).map(function(x){var text=(x.description+" "+x.role).toLowerCase();return {client:x,score:words.filter(function(w){return text.indexOf(w.slice(0,5))>=0;}).length};}).sort(function(a,b){return b.score-a.score;});
              if(ranked.length){trainer.value=ranked[0].client.id;suggest.textContent="Подсказка: "+ranked[0].client.name;}
            }).catch(function(e){alert(e.message);});
          }},["Подобрать клиента"]);
          var due=h("input",{class:"inp",type:"date","aria-label":"Срок поручения"});
          if(me.role==="rop") {
            var inheritedDue=routes.find(function(x){return x.recipient_id===me.id && x.due_at;});
            if(inheritedDue) {
              var dt=new Date(inheritedDue.due_at);
              due.value=dt.getFullYear()+"-"+String(dt.getMonth()+1).padStart(2,"0")+"-"+String(dt.getDate()).padStart(2,"0");
            }
          }
          var recipient=me.role==="owner"?h("select",{class:"inp","aria-label":"Кому передать поручение"},[
            h("option",{value:""},["Закреплённым руководителям"]),
            ...(p.supervisors||[]).map(function(s){return h("option",{value:s.id},["Руководителю: "+s.name]);}),
            h("option",{value:"direct"},["Напрямую сотрудникам"])
          ]):null;
          var recipientLabel=recipient?h("label",{},["Кому направить поручение",recipient]):null;
          function updateRecipientLabel(){
            if(!recipient)return;
            var one=checks.filter(function(c){return c.checked;}).length===1;
            recipient.options[0].textContent=one?"Закреплённому руководителю":"Закреплённым руководителям";
            recipient.options[recipient.options.length-1].textContent=one?"Напрямую сотруднику":"Напрямую сотрудникам";
          }
          checks.forEach(function(c){c.addEventListener("change",updateRecipientLabel);});
          var error=h("p",{class:"err",hidden:true});
          var button=h("button",{class:"btn sm",type:"button",onclick:function(){
            var ids=checks.filter(function(c){return c.checked;}).map(function(c){return Number(c.value);});
            if(!ids.length||!note.value.trim()){error.hidden=false;error.textContent="Выберите сотрудника и напишите поручение.";return;}
            button.disabled=true;error.hidden=true;
            var body={managerIds:ids,note:note.value.trim()};
            if(trainer.value)body.trainerClientId=trainer.value;
            if(recipient&&recipient.value&&recipient.value!=="direct")body.ropId=Number(recipient.value);
            if(recipient&&recipient.value==="direct")body.direct=true;
            if(due.value)body.dueAt=new Date(due.value+"T23:59:59").getTime();
            jpost("/api/problems/"+p.id+"/assign",body).then(function(){showSuccessToast("Проблема «"+p.title+"» передана в работу.");load();}).catch(function(e){button.disabled=false;error.hidden=false;error.textContent=e.message;});
          }},["Передать поручение"]);
          var compose=h("details",{class:"problem-compose"},[
            h("summary",{},[me.role==="owner"?"Назначить задачу":"Передать менеджеру"]),
            h("div",{class:"problem-compose-body"},[h("b",{},["Сотрудники, которым нужно отработать критерий"]),choices,recipientLabel,h("label",{},["Поручение",note]),h("label",{},["Клиент для тренировки (необязательно)",trainer]),suggest,h("div",{class:"toolbar"},[h("label",{},["Срок выполнения поручения (необязательно)",due]),button]),error])
          ]);
          var details=h("details",{class:"problem-history"},[h("summary",{},["История действий"]),...(p.history||[]).map(function(a){return h("p",{},[h("b",{},[a.actor_name+" · "+new Date(a.created).toLocaleString("ru-RU")]),a.note?" — "+a.note:" — действие обновлено"]);})]);
          var lastCheck=(p.rechecks||[])[0];
          var checkResult=lastCheck&&lastCheck.verdict?h("p",{class:"sub2"},[
            lastCheck.verdict==="insufficient_data"?"Пока мало новых звонков для сравнения.":
            "Проверка результата · "+lastCheck.baseline_bad+"/"+lastCheck.baseline_calls+" → "+lastCheck.result_bad+"/"+lastCheck.result_calls+" нарушений"
          ]):lastCheck?h("p",{class:"sub2"},["Проверка запланирована на "+new Date(lastCheck.scheduled).toLocaleDateString("ru-RU")]):null;
          var checkControls=null;
          var reviewControls=(p.taskResults||[]).filter(function(t){return !t.reviewed_at;}).map(function(t){
            return h("button",{class:"btn ghost sm",type:"button",onclick:function(e){var b=e.currentTarget;b.disabled=true;
              jpost("/api/problems/"+p.id+"/review",{managerId:t.manager_id}).then(load).catch(function(err){b.disabled=false;alert(err.message);});
            }},["Отметить разбор · "+t.name]);
          });
          if(p.status!=="closed"&&me.role==="owner"){
            var days=h("select",{class:"inp","aria-label":"Срок проверки"},[h("option",{value:7},["Через 7 дней"]),h("option",{value:14},["Через 14 дней"]),h("option",{value:30},["Через 30 дней"])]);
            var checkButton=h("button",{class:"btn ghost sm",type:"button",onclick:function(){
              checkButton.disabled=true;
              jpost("/api/problems/"+p.id,{status:"waiting_recheck",recheckDays:Number(days.value)}).then(load).catch(function(e){checkButton.disabled=false;alert(e.message);});
            }},["Запланировать проверку"]);
            var closeButton=h("button",{class:"btn ghost sm",type:"button",onclick:function(e){
              if(!confirm("Закрыть проблему и все связанные поручения? История действий сохранится."))return;
              e.currentTarget.disabled=true;
              jpost("/api/problems/"+p.id,{status:"closed"}).then(function(){showSuccessToast("Проблема закрыта.");load();}).catch(function(err){alert(err.message);load();});
            }},["Закрыть проблему"]);
            checkControls=h("div",{class:"toolbar"},[routes.length&&(!lastCheck||lastCheck.verdict)?days:null,routes.length&&(!lastCheck||lastCheck.verdict)?checkButton:null,closeButton]);
          }
          var examples=(p.examples||[]).map(function(e){return h("p",{class:"quote"},[e.quote?"«"+e.quote+"» · ":"",e.manager+" · Звонок от "+new Date(e.created).toLocaleDateString("ru-RU")+" ",h("button",{class:"lnk",type:"button",onclick:function(){state.callSource=null;state.call=e.callId;state.callAt=e.at;go("call");}},[e.at!=null?"Открыть с таймкода":"Открыть звонок"])]);});
          var group=p.status==="closed"?"result":routes.length?"work":(p.taskResults||[]).some(function(t){return t.reviewed_at&&t.new_calls>=5;})?"result":"attention";
          var rank=++counts[group];
          groups[group].appendChild(h("article",{class:"card p problem-card","data-problem-id":p.id},[
            h("div",{class:"ch"},[h("h2",{},[rank+". "+p.title]),p.confidence==="мало данных"?h("span",{class:"tag warn"},["Мало данных"]):null]),
            h("p",{class:"sub2"},[p.calls!=null?"Критерий нарушен в "+p.calls+" из "+p.sample+" проверенных звонков за 30 дней ("+p.frequency+"% звонков)":"Нет новых звонков по критерию"]),
            ...examples,
            ...(p.taskResults||[]).filter(function(t){return t.reviewed_at;}).map(function(t){return h("p",{class:"sub2"},[t.name+" · После отработки: "+(t.new_calls<5?"недостаточно данных ("+t.new_calls+" из 5 звонков)":t.new_bad+" из "+t.new_calls+" звонков с нарушением")+". До отработки: "+t.baseline_bad+" из "+t.baseline_calls+"."]);}),
            routes.length?h("div",{class:"problem-owner-note"},[h("b",{},["Переданные поручения"]),...routes.map(function(x){return h("p",{},[x.manager_name+" · "+(x.recipient_role==="rop"?"Руководитель "+x.recipient_name:"Напрямую")+" · "+(x.completed_at?"выполнено":x.task_note&&x.recipient_role==="rop"?"передано менеджеру":"в работе")+(x.due_at?" · Срок выполнения: "+new Date(x.due_at).toLocaleDateString("ru-RU"):"")+(x.task_note||x.note?" — "+(x.task_note||x.note):"")]);})]):null,
            p.status!=="closed"&&people.length?compose:null,
            p.status!=="closed"&&!people.length?h("p",{class:"sub2"},["Чтобы назначить задачу, привяжите звонки к менеджеру в разделе «Команда»."]):null,
            ...reviewControls,checkResult,checkControls,
            details
          ]));
        });
        Object.keys(groups).forEach(function(k){if(counts[k])box.appendChild(groups[k]);});
        if(requestedProblem) {
          var target=box.querySelector('[data-problem-id="'+requestedProblem+'"]');
          requestedProblem=null;
          if(target){
            var form=target.querySelector(".problem-compose");
            if(form) {
              form.open=true;
              if(requestedManager!=null) Array.prototype.forEach.call(form.querySelectorAll(".problem-person input"),function(c){c.checked=Number(c.value)===Number(requestedManager);c.dispatchEvent(new Event("change"));});
            }
            target.scrollIntoView({block:"start"});target.classList.add("problem-highlight");
          }
          requestedManager=null;
        }
      }).catch(function(e){if(box.isConnected)fail(box,e);});
    }
    refreshProblemScreen=load;load();
  }
  function scrMyTasks(r) {
    var box=h("div",{class:"problem-list"},[loading()]);r.appendChild(box);
    function load(){api("/api/my-problem-tasks").then(function(d){if(!box.isConnected||state.screen!=="mytasks")return;box.innerHTML="";var tasks=d.tasks||[];
      if(!tasks.length){box.appendChild(h("div",{class:"card"},[h("div",{class:"empty"},["Назначенных задач пока нет."])]));return;}
      tasks.forEach(function(t){var note=h("input",{class:"inp",placeholder:"Коротко: что изменил или отработал"});
        box.appendChild(h("article",{class:"card p problem-task-card"},[h("div",{class:"ch"},[h("h2",{},[t.title]),t.completed_at?h("span",{class:"tag good"},["Прохождение отмечено"]):h("span",{class:"tag warn"},["Нужно отработать"])]),
          t.note?h("div",{class:"problem-task-note"},[h("b",{},["Поручение"]),h("p",{},[t.note])]):null,
          h("p",{},["Что отработать: "+t.required]),t.example?h("blockquote",{},["Пример из звонка: «"+t.example.quote+"»"]):null,t.due_at?h("p",{class:"sub2"},["Срок: "+new Date(t.due_at).toLocaleDateString("ru-RU")]):null,
          t.completed_at?(t.completion_note?h("p",{class:"sub2"},["Ваш комментарий: "+t.completion_note]):null):h("div",{class:"toolbar"},[note,h("button",{class:"btn",type:"button",onclick:function(e){var button=e.currentTarget;button.disabled=true;jpost("/api/my-problem-tasks/"+t.id+"/complete",{note:note.value}).then(load).catch(function(e){button.disabled=false;alert(e.message);});}},["Отметить прохождение"]),h("button",{class:"btn ghost",type:"button",onclick:function(){go("train");}},["Перейти в тренажёр"])]) ]));
        if(t.trainer_client_id){
          var card=box.lastElementChild;
          card.appendChild(h("button",{class:"btn ghost",type:"button",onclick:function(){requestedTrainerClient=t.trainer_client_id;go("train");}},["Открыть назначенного клиента"]));
        }
      });
    }).catch(function(e){if(box.isConnected)fail(box,e);});}
    refreshMyTasksScreen=load;load();
  }
  function money(n) { return Number(n).toLocaleString("ru-RU") + " ₽"; }
  function dashboardValue(label, value, format, note) {
    var el=kpi(label,format(value),note||"");
    var number=el.querySelector(".v");
    number.classList.add("dashboard-value");
    number.dataset.target=String(value);
    number.dataset.metric=label;
    number._format=format;
    return el;
  }
  function animateDashboardValues(root,previousValues) {
    root.querySelectorAll(".dashboard-value").forEach(function(el){
      var target=Number(el.dataset.target);
      if(previousValues && previousValues.get(el.dataset.metric)===target)return;
      animateCountUp(el,target,el._format,1500);
    });
  }
  function moneyCard(m) {
    var body;
    if (!m.avgCheck) {
      body = h("div", { style: "padding:15px 17px" }, [
        h("p", { class: "sub2", style: "margin:0 0 12px" }, ["Укажите средний чек, чтобы увидеть оценку риска потерь."]),
        me.role === "owner" ? h("button", { class: "btn", type: "button", onclick: function () { go("settings"); } }, ["Указать средний чек"]) : h("span", { class: "sub2" }, ["Средний чек задаёт владелец."])
      ]);
    } else {
      body = h("div", { class: "kpis dashboard-money", style: "padding:15px 17px" }, [
        dashboardValue("Оценка риска потерь за 30 дней",Number(m.potentialLoss)||0,money),
        dashboardValue("Звонков с высоким сигналом риска",Number(m.lostCalls)||0,String),
        dashboardValue("Средний чек",Number(m.avgCheck)||0,money)
      ]);
    }
    return h("div", { class: "card" }, [h("div", { class: "ch" }, [h("h2", {}, ["Деньги"])]), body]);
  }
  function weeksChart(weeks) {
    var mount=h("div",{class:"dashboard-chart-mount"});
    if(window.TimecodeDashboard){
      var unmount=window.TimecodeDashboard.mountWeeklyChart(mount,weeks);
      mount._unmount=unmount;
    } else {
      mount.appendChild(h("div",{class:"empty"},["График временно недоступен"]));
    }
    return mount;
  }
  function managersCard(list) {
    return h("div", { class: "card" }, [
      h("div", { class: "ch" }, [h("h2", {}, ["Менеджеры"]), h("span", { class: "hint" }, ["сильные сверху"])]),
      list.length ? h("div", { class: "bars", style: "padding:15px 17px" }, list.slice().sort(function(a,b){return b.score-a.score;}).map(function (m) {
        return h("div", { class: "brow manager-score-row" }, [
          h("span", {}, [m.name]),
          h("span", { class: "track" }, [h("span", { class: "fill", style: "width:" + Math.max(0, Math.min(100, Number(m.score) || 0)) + "%" })]),
          h("span", { class: "val" }, [m.score + "/100 · " + auditPlural(m.calls,"звонок","звонка","звонков")])
        ]);
      })) : h("div", { class: "empty" }, ["Нет данных"])
    ]);
  }
  function weakCriterionTitle(code) {
    return ruTitle(code);
  }
  function weakCard(list) {
    return h("div", { class: "card" }, [
      h("div", { class: "ch" }, [h("h2", {}, ["Какие критерии чаще всего не выполняются"]), h("span", { class: "hint" }, ["доля звонков по пункту карты"])]),
      list.length ? h("div", {}, list.map(function (x, i) {
        return h("div", { class: "listnum" }, [
          h("i", {}, [String(i + 1).padStart(2, "0")]),
          h("div", {}, [h("b", {}, [weakCriterionTitle(x.code)]), h("div", { class: "sub2" }, [x.share + "% звонков · проверено звонков: " + x.seen])])
        ]);
      })) : h("div", { class: "empty" }, ["Нет данных"])
    ]);
  }

  /* ===================== список звонков ===================== */
  var NC_REASON = { secretary: "Секретарь не пропустил к ЛПР", voicemail: "Автоответчик или голосовая почта", wrong_number: "Ошибся номером или не тот человек", no_answer: "Не взяли трубку или сразу сбросили" };
  var callF = { mgr: "", res: "", q: "", period: "month", fromDate:"", toDate:"", minScore: "", maxScore: "", minDuration: "", maxDuration: "", offset: 0, total: 0, limit: 50 };
  var PERIODS = [["month", "30 дней"], ["thisWeek", "Эта неделя"], ["lastWeek", "Прошлая неделя"], ["custom", "Выбрать период"]];
  function statusTag(c) {
    if(c.source==="training")return h("span",{class:"tag good"},["разобран"]);
    if (c.status === "processing") return h("span", { class: "tag warn" }, [h("span", { class: "spin" }), "обрабатывается"]);
    if (c.status === "error") return h("span", { class: "tag bad" }, ["ошибка"]);
    if (c.kind === "no_contact") return h("span", { class: "tag mute", title: NC_REASON[c.reason] || "" }, ["не дозвонился до ЛПР"]);
    return c.status === "done" ? h("span", { class: "tag good" }, ["разобран"]) : null;
  }
  var STAGE_LABELS = { "Начало": "Установление контакта", "Потребность": "Потребность", "Презентация": "Презентация", "Возражения": "Возражения", "Закрытие": "Следующий шаг" };
  function stageSummary(criteria) {
    var blocks = [];
    (RUBRIC || []).forEach(function (criterion) { if (!blocks.some(function (x) { return x.key === criterion.block; })) blocks.push({ key: criterion.block, items: [] }); });
    blocks.forEach(function (block) {
      block.items = criteria.filter(function (finding) { var item = RUBRIC.filter(function (x) { return x.code === finding.code; })[0]; return item && item.block === block.key && finding.verdict !== "na"; });
    });
    return blocks.filter(function (block) { return block.items.length; }).map(function (block) {
      var bad = block.items.filter(function (x) { return x.verdict === "bad"; }).length;
      var warn = block.items.filter(function (x) { return x.verdict === "warn"; }).length;
      var ok = block.items.filter(function (x) { return x.verdict === "ok"; }).length;
      var names = block.items.map(function (x) { return ruTitle(x.code) + ": " + (x.verdict === "ok" ? "выполнено" : x.verdict === "warn" ? "частично" : "не выполнено"); }).join("; ");
      var complete = ok + warn === block.items.length && !bad;
      var failed = bad === block.items.length;
      return h("span", { class: "criterion " + (complete ? "ok" : failed ? "bad" : "warn"), title: names }, [STAGE_LABELS[block.key] || (block.key === "Решение" ? "Презентация" : block.key), " ", ok + warn, "/", block.items.length]);
    });
  }
  function callOutcome(c) {
    if(c.source==="training")return "Тренажёр";
    if (c.kind === "no_contact") return "Не дозвонились до ЛПР";
    if (c.status === "done" || c.kind==="talk") return "Разговор с ЛПР";
    return "—";
  }
  function openTraining(id) {
    state.call=id; state.callSource="training"; go("call");
  }
  function renderTrainingPage(box,id) {
    api("/api/trainings/"+id).then(function(t){
      box.replaceChildren(h("div",{class:"detail-heading",style:"display:flex;gap:9px;align-items:center;flex-wrap:wrap"},[
        h("button",{class:"btn ghost sm",type:"button",onclick:function(){go("calls");}},["← К списку"]),
        h("b",{},["Тренировка от "+when(t.created)]),h("span",{class:"tag mute"},[t.user_name])
      ]));
      box.appendChild(h("div",{class:"card p detail-score"},[h("span",{class:"big-score"},[t.score!=null?t.score+" из 100":"Оценка —"])]));
      var findings=Array.isArray(t.findings)?t.findings:[];
      if(findings.length){
        var signals=callRiskSignals({criteria:findings},true);
        if(!(signals.length===1 && signals[0]==="—")) box.appendChild(h("div",{class:"risk-signals"},signals));
      }
      var lines=t.transcript&&Array.isArray(t.transcript.lines)?t.transcript.lines:[];
      if(t.has_audio) box.appendChild(h("div",{class:"card p"},[h("b",{},["Запись тренировки"]),h("audio",{controls:"",preload:"none",src:"/api/trainings/"+id+"/audio",style:"width:100%;margin-top:10px"})]));
      box.appendChild(h("div",{class:"card"},[
        h("div",{class:"ch"},[h("h2",{},["Проверка по оценочной карте"])]),
        findings.length?findingsList(findings,t.user_name||""):h("p",{class:"sub2 p"},["Подробный разбор недоступен."])
      ]));
      if(lines.length) box.appendChild(h("div",{class:"card"},[
        h("div",{class:"ch"},[h("h2",{},["Расшифровка"])]),
        transcriptBox(t.transcript,null)
      ]));
    }).catch(function(e){fail(box,e);});
  }
  function scrCalls(r) {
    var periodBar = h("div", { class: "card calls-period" }), bar = h("div", { class: "toolbar calls-filters" }), summaryBox=h("div",{class:"calls-summary"}), box = h("div", {class:"calls-results"}, [loading()]);
    r.appendChild(periodBar); r.appendChild(bar); r.appendChild(summaryBox); r.appendChild(box);
    var all = [], summaryData = null, loadVersion=0;
    var resultCache=new Map(), pending=new Map(), prefetched=false;
    var updating=h("div",{class:"calls-updating",role:"status",hidden:"hidden"},["Обновляем данные…"]);
    r.insertBefore(updating,summaryBox);
    function resOf(c) { return c.status !== "done" ? c.status : c.kind === "no_contact" ? "no_contact" : "done"; }
    function buildPeriodBar() {
      periodBar.innerHTML = "";
      var tabs = h("div", { class: "chipbar" }, PERIODS.map(function (p) {
        return h("button", { type: "button", "aria-pressed": String(callF.period === p[0]), onclick: function () { callF.period = p[0]; callF.offset = 0; buildPeriodBar(); load(); } }, [p[1]]);
      }));
      var periodChildren=[h("span", { class: "flab" }, ["Период"]),tabs];
      if(callF.period==="custom"){
        var today=new Date(), earlier=new Date(today); earlier.setDate(earlier.getDate()-29);
        function dateInput(d){return d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0")+"-"+String(d.getDate()).padStart(2,"0");}
        var from=h("input",{class:"inp",type:"date",value:callF.fromDate||dateInput(earlier),"aria-label":"Начало периода"}),
            to=h("input",{class:"inp",type:"date",value:callF.toDate||dateInput(today),"aria-label":"Конец периода"});
        callF.fromDate=from.value; callF.toDate=to.value;
        var error=h("span",{class:"sub2",role:"status"});
        var apply=h("button",{class:"btn sm",type:"button",onclick:function(){
          if(!from.value||!to.value||from.value>to.value){error.textContent="Проверьте границы периода.";return;}
          error.textContent="";callF.fromDate=from.value;callF.toDate=to.value;callF.offset=0;load();
        }},["Показать"]);
        periodChildren.push(h("div",{class:"calls-date-range"},[
          h("label",{},[from]),h("label",{},["По ",to]),apply,error
        ]));
      }
      periodBar.appendChild(h("div", { class: "filters" }, periodChildren));
    }
    function updateSummary() {
      if(!summaryData || ["training","processing","error","no_contact"].includes(callF.res)){
        summaryBox.replaceChildren();return;
      }
      var values=[
        ["Звонков",String(summaryData.calls),"завершённые разговоры с ЛПР"],
        ["Со следующим шагом",summaryData.nextStepShare==null?"—":summaryData.nextStepShare+"%",""],
        ["Средняя оценка",summaryData.average==null?"—":summaryData.average+" из 100","завершённые реальные звонки"],
        ["Звонков с высоким сигналом риска",String(summaryData.highRiskCalls||0),summaryData.potentialLoss==null?"средний чек не указан":"оценка риска потерь: "+money(summaryData.potentialLoss)]
      ];
      var grid=summaryBox.firstElementChild;
      if(!grid){
        grid=h("div",{class:"kpis"},values.map(function(v){
          var card=kpi(v[0],v[1],v[2]);card.querySelector(".v").classList.add("dashboard-value");return card;
        }));
        summaryBox.appendChild(grid);
        return;
      }
      Array.from(grid.children).forEach(function(card,i){
        var value=card.querySelector(".v"), note=card.querySelector(".d");
        if(value.textContent!==values[i][1])value.textContent=values[i][1];
        if(note && !values[i][2])note.remove();
        else if(note && note.textContent!==values[i][2])note.textContent=values[i][2];
        else if(!note && values[i][2])card.appendChild(h("div",{class:"d"},[values[i][2]]));
      });
    }
    function render() {
      box.innerHTML = "";
      if (!all.length) {
        var emptyCalls = [me.role === "mgr" ? "Звонков пока нет. Попросите руководителя загрузить записи." : "Звонков пока нет. "];
        if (me.role !== "mgr") emptyCalls.push(h("button", { class: "lnk", type: "button", onclick: function () { go("upload"); } }, ["Загрузить первый"]));
        box.appendChild(h("div", { class: "card" }, [h("div", { class: "empty" }, emptyCalls)]));
        return;
      }
      var list = all;
      if (!list.length) { box.appendChild(h("div", { class: "card" }, [h("div", { class: "empty" }, ["По этим фильтрам звонков нет."])])); return; }
      function retryFromList(c, e) {
        e.stopPropagation();
        var b = e.currentTarget; b.disabled = true; b.textContent = "В очереди…";
        jpost("/api/calls/" + c.id + "/retry", {}).then(function () { load(); }).catch(function (x) { b.disabled = false; b.textContent = "Повторить"; alert(x.message); });
      }
      function deleteFromList(c, e) {
        e.stopPropagation();
        if (!confirm(c.source==="training"?"Удалить тренировку, её запись и разбор безвозвратно?":"Удалить запись, расшифровку и результат разбора безвозвратно?")) return;
        var b = e.currentTarget; b.disabled = true;
        api((c.source==="training"?"/api/trainings/":"/api/calls/") + c.id, { method: "DELETE" }).then(function () { load(); }).catch(function (x) { b.disabled = false; alert(x.message); });
      }
      var trashSvg = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M9 3h6l1 2h4v2H4V5h4l1-2Zm-3 6h12l-1 12H7L6 9Zm3 2v8h2v-8H9Zm4 0v8h2v-8h-2Z"/></svg>';
      var rows = list.map(function (c) {
        var crit=stageSummary(c.criteria||[]);
        var next=(c.criteria||[]).filter(function(f){return f.code==="E1";})[0];
        return h("tr", { onclick: function () { if(c.source==="training")openTraining(c.id);else {state.callSource=null;state.call = c.id; go("call");} }, style: c.kind === "no_contact" ? "opacity:.75" : "" }, [
          h("td", { class: "mono" }, [when(c.created)]),
          h("td", {}, [c.manager_name || "—"]),
          h("td", {}, [callOutcome(c), c.kind === "no_contact" ? h("div", { class: "sub2" }, [NC_REASON[c.reason] || ""]) : null]),
          h("td", { class: "mono" }, [c.duration != null ? mmss(c.duration) : "—"]),
          h("td", {}, [c.score!=null?h("span",{class:"call-list-score"},[c.score+" из 100"]):"—"]),
          h("td", {class:"criteria-cell"}, crit.length?crit:"—"),
          h("td", {}, [h("div", {class:"risk-signals"}, callRiskSignals(c,c.source==="training"))]),
          h("td", {}, [next?(next.verdict==="ok"?"Назначен следующий шаг":next.verdict==="warn"?"Частично":"Нет следующего шага"):"—"]),
          h("td", {}, [statusTag(c), c.status === "error" ? h("button", { class: "btn ghost sm", type: "button", style: "margin-top:6px", onclick: function (e) { retryFromList(c, e); } }, ["Повторить"]) : null, me.role !== "mgr" ? h("button", { class: "delcall", type: "button", title: c.source==="training"?"Удалить тренировку":"Удалить запись", "aria-label": c.source==="training"?"Удалить тренировку":"Удалить запись", html: trashSvg, onclick: function (e) { deleteFromList(c, e); } }) : null])
        ]);
      });
      var mobileRows=list.map(function(c){return h("button",{class:"mobile-call",type:"button",onclick:function(){if(c.source==="training")openTraining(c.id);else {state.callSource=null;state.call=c.id;go("call");}}},[
        h("b",{},[c.manager_name||"Менеджер не указан"]),h("span",{},[when(c.created)+" · "+(c.duration!=null?mmss(c.duration):"—")]),
        h("span",{},[callOutcome(c)]),h("span",{},[c.score!=null?"Оценка "+c.score+" из 100":"Оценка —"]),h("span",{class:"risk-signals"},callRiskSignals(c,c.source==="training")), c.status === "error" ? h("span", { class: "tag bad", onclick: function (e) { retryFromList(c, e); } }, ["Повторить обработку"]) : null, me.role !== "mgr" ? h("span", { class: "delcall mobile-del", title: c.source==="training"?"Удалить тренировку":"Удалить запись", onclick: function (e) { deleteFromList(c, e); } , html: trashSvg }) : null
      ]);});
      box.appendChild(h("div", { class: "card calls-table" }, [h("div", { class: "tw" }, [
        h("table", { style: "min-width:1080px" }, [
          h("thead", {}, [h("tr", {}, ["Когда", "Менеджер", "Тип разговора", "Длительность", "Оценка", "Этапы разговора", "Сигналы риска", "Следующий шаг", "Статус разбора"].map(function (t) { return h("th", {}, [t]); }))]),
          h("tbody", {}, rows)
        ])
      ]),h("div",{class:"mobile-calls"},mobileRows)]));
      var scored = list.filter(function (c) { return c.score != null; });
      var avgScore = scored.length ? Math.round(scored.reduce(function (s, c) { return s + c.score; }, 0) / scored.length) : null;
      var lostN = list.filter(function (c) { return c.loss_at != null; }).length;
      box.appendChild(h("p", { class: "sub2", style: "margin:10px 0 0" }, [
        "Показано " + list.length + " из " + callF.total + (avgScore != null ? " · средняя оценка на странице " + avgScore + " из 100" : "") + (lostN ? " · без подтверждённого следующего шага: " + lostN : "") + ""
      ]));
      var page=Math.floor(callF.offset/callF.limit)+1, pages=Math.max(1,Math.ceil(callF.total/callF.limit));
      function changePage(direction){
        var next=callF.offset+direction*callF.limit;
        if(next<0 || next>=callF.total)return;
        callF.offset=next;
        load();
        box.scrollIntoView({block:"start",behavior:window.matchMedia("(prefers-reduced-motion: reduce)").matches?"auto":"smooth"});
      }
      box.appendChild(h("div", { class: "pager calls-pager", "aria-label":"Страницы звонков" }, [
        h("button", { class: "btn ghost sm", type: "button", disabled: page<=1, onclick: function () { changePage(-1); } }, ["Назад"]),
        h("span", { class: "sub2", "aria-live":"polite" }, ["Страница "+page+" из "+pages]),
        h("button", { class: "btn ghost sm", type: "button", disabled: page>=pages, onclick: function () { changePage(1); } }, ["Дальше"])
      ]));
    }
    function queryFor(period) {
      var params=new URLSearchParams();params.set("offset",callF.offset);params.set("limit",callF.limit);
      if(callF.mgr)params.set("manager",callF.mgr);
      if(["talk","no_contact","training"].includes(callF.res)){
        params.set("type",callF.res);if(callF.res!=="training")params.set("kind",callF.res);
      }else if(callF.res)params.set("status",callF.res);
      if(callF.q.trim())params.set("q",callF.q.trim());
      ["minScore","maxScore","minDuration","maxDuration"].forEach(function(k){if(callF[k]!=="")params.set(k,callF[k]);});
      var today=new Date(),start=new Date(today);start.setHours(0,0,0,0);
      start.setDate(start.getDate()-(start.getDay()+6)%7);
      var from,to;
      if(period==="thisWeek"){from=start.getTime();}
      else if(period==="lastWeek"){to=start.getTime();from=to-7*86400000;}
      else if(period==="month"){from=new Date(today.getFullYear(),today.getMonth(),today.getDate()-30).getTime();}
      else if(period==="custom" && callF.fromDate){
        from=new Date(callF.fromDate+"T00:00:00").getTime();
        if(callF.toDate){var end=new Date(callF.toDate+"T00:00:00");end.setDate(end.getDate()+1);to=end.getTime();}
      }
      if(from!=null)params.set("from",from);
      if(to!=null)params.set("to",to);
      return params.toString();
    }
    function fetchResult(key) {
      if(pending.has(key))return pending.get(key);
      var promise=Promise.all([api("/api/conversations?"+key),api("/api/calls/summary?"+key)])
        .then(function(data){
          resultCache.set(key,data);
          if(resultCache.size>20)resultCache.delete(resultCache.keys().next().value);
          return data;
        }).finally(function(){pending.delete(key);});
      pending.set(key,promise);return promise;
    }
    function applyResult(data) {
      var signature=JSON.stringify([data[0],data[1],callF.res]);
      if(box._resultSignature===signature)return;
      box._resultSignature=signature;summaryData=data[1];updateSummary();
      all=data[0].items;callF.total=data[0].total;render();
    }
    function load() {
      var version=++loadVersion,key=queryFor(callF.period);
      var processingBefore=new Set(all.filter(function(c){return c.status==="processing";}).map(function(c){return String(c.id);}));
      var cached=resultCache.get(key);
      if(cached){applyResult(cached);updating.hidden=true;}
      else if(summaryData){updating.hidden=false;}
      fetchResult(key).then(function(data){
        if(state.screen!=="calls"||version!==loadVersion||!box.isConnected)return;
        applyResult(data);updating.hidden=true;
        if(Array.from(processingBefore).some(function(id){return !all.some(function(c){return String(c.id)===id&&c.status==="processing";});}))refreshPaymentNotice();
        if(!prefetched){
          prefetched=true;
          ["thisWeek","lastWeek","month"].forEach(function(period){
            var other=queryFor(period);
            if(other!==key)fetchResult(other).catch(function(){});
          });
        }
        if(all.some(function(c){return c.status==="processing";}))pollTimer=setTimeout(load,3000);
      }).catch(function(e){
        if(version!==loadVersion||!box.isConnected)return;
        updating.hidden=true;
        if(!summaryData)fail(box,e);
        else box.prepend(h("p",{class:"err calls-load-error",role:"status"},["Не удалось обновить звонки: "+e.message]));
      });
    }
    function buildBar() {
      var q = h("input", { class: "inp", placeholder: "Поиск по записи или менеджеру…", "aria-label": "Поиск", value: callF.q });
      q.addEventListener("input", function () { callF.q = q.value; callF.offset = 0; clearTimeout(pollTimer); pollTimer = setTimeout(load, 250); });
      var res = h("select", { class: "inp", "aria-label": "Тип разговора" }, [["", "Все звонки"], ["talk", "Разговор с ЛПР"], ["no_contact", "Не дозвонился до ЛПР"], ["training","Тренажёр"], ["processing", "В обработке"], ["error", "С ошибкой"]].map(function (o) { return h("option", { value: o[0] }, [o[1]]); }));
      res.value = callF.res; res.addEventListener("change", function () { callF.res = res.value; callF.offset = 0; load(); });
      bar.appendChild(q);
      [["minScore", "Оценка от", "0"], ["maxScore", "Оценка до", "100"], ["minDuration", "Секунд от", ""], ["maxDuration", "Секунд до", ""]].forEach(function (x) {
        var inp = h("input", { class: "inp", type: "number", min: "0", placeholder: x[1], "aria-label": x[1], value: callF[x[0]] });
        inp.addEventListener("change", function () { callF[x[0]] = inp.value; callF.offset = 0; load(); }); bar.appendChild(inp);
      });
      bar.appendChild(h("button", { class: "btn ghost sm", type: "button", onclick: function () { callF = { mgr: "", res: "", q: "", period: "thisWeek", fromDate:"", toDate:"", minScore: "", maxScore: "", minDuration: "", maxDuration: "", offset: 0, total: 0, limit: 50 }; go("calls"); } }, ["Сбросить фильтры"]));
      if (me.role !== "mgr") {
        var seen = {}, opts = [h("option", { value: "" }, ["Все менеджеры"])];
        all.forEach(function (c) { var k = String(c.manager_id || 0); if (!seen[k]) { seen[k] = 1; opts.push(h("option", { value: k }, [c.manager_name || "Не назначен"])); } });
        var mg = h("select", { class: "inp", "aria-label": "Менеджер" }, opts);
        mg.value = callF.mgr; mg.addEventListener("change", function () { callF.mgr = mg.value; callF.offset = 0; load(); });
        bar.appendChild(mg);
        api("/api/users").then(function(d){
          if(!mg.isConnected)return;
          var selected=callF.mgr;
          mg.replaceChildren(h("option",{value:""},["Все менеджеры"]));
          (d.users||[]).filter(function(u){return u.role==="mgr";}).forEach(function(u){mg.appendChild(h("option",{value:String(u.id)},[u.name]));});
            mg.value=selected;
        }).catch(function(){});
      }
      bar.appendChild(res);
    }
    buildPeriodBar();
    buildBar();
    load();
  }

  /* ===================== разбор звонка ===================== */
  var VD = { ok: ["ok", "+"], warn: ["wn", "~"], bad: ["bd", "−"], na: ["na", "·"] };
  function introExample(managerName) {
    var companyName = String(info && info.company || "").trim() || "название компании";
    var managerFirstName = firstName(managerName || "") || "имя менеджера";
    return "Здравствуйте! " + companyName + ", меня зовут " + managerFirstName + ". Удобно сейчас говорить?";
  }
  function highRiskCriterionCodes() {
    return new Set((RUBRIC || []).slice().sort(function (a,b) { return Number(b.weight||0)-Number(a.weight||0) || String(a.code).localeCompare(String(b.code)); }).slice(0,2).map(function (c) { return c.code; }));
  }
  function callRiskSignals(c,trainingDetail) {
    var codes=highRiskCriterionCodes(), failed=(c.criteria||[]).filter(function(f){return codes.has(f.code)&&f.verdict==="bad"&&!f.demoted;}), out=[];
    var missingStep=(c.criteria||[]).some(function(f){return f.code==="E1" && f.verdict==="bad" && !f.demoted;});
    if(c.loss_at!=null || (trainingDetail && missingStep)) out.push(h("span",{class:"tag warn mono",title:"Не подтверждены дата и время следующего контакта."},[trainingDetail?"Нет следующего шага":"Нет следующего шага · "+mmss(c.loss_at)]));
    if(failed.length) out.push(h("span",{class:"tag bad"},["Проблемы в критериях: "+failed.map(function(f){return ruTitle(f.code);}).join(", ")]));
    return out.length?out:["—"];
  }
  function findingsList(findings, managerName) {
    return h("div", { class: "rub" }, findings.map(function (f) {
      var better = managerName !== undefined && f.code === "A1" && (f.verdict === "bad" || f.verdict === "warn")
        ? introExample(managerName)
        : f.better;
      return h("div", { class: "find" }, [
        h("span", { class: "st " + VD[f.verdict][0] }, [VD[f.verdict][1]]),
        h("div", {}, [
          h("b", {}, [f.code + " · " + ruTitle(f.code)]),
          f.quote ? h("div", { class: "sub2", style: "font-style:italic" }, ["«" + f.quote + "»" + (f.at != null ? " · " + mmss(f.at) : "")]) : null,
          h("div", { class: "sub2" }, [f.demoted ? f.demoted : f.why]),
          better ? h("div", { class: "better" }, [h("span", { class: "bl" }, ["Как надо было"]), "«" + better + "»"]) : null
        ])
      ]);
    }));
  }
  /* Доля речи считается программой, не моделью: по секундам реплик, а где секунд нет (тренажёр), по объёму текста. */
  function talkShare(t, byChars) {
    var m = 0, c = 0, L = t.lines || [];
    L.forEach(function (l, i) {
      var w;
      if (byChars) w = (l.text || "").length;
      else {
        var next = L[i + 1] ? L[i + 1].at : (t.duration || l.at + 8);
        w = Math.max(0, Math.min(45, next - l.at));
      }
      if (l.who === "manager") m += w; else if (l.who === "client") c += w;
    });
    if (!byChars && m + c <= 0) return talkShare(t, true);
    var tot = m + c;
    return tot > 0 ? Math.round(m / tot * 100) : null;
  }
  function talkCard(t, byChars) {
    var mg = talkShare(t, byChars);
    if (mg == null) return null;
    var tone = "mute";
    return h("div", { class: "card p" }, [
      h("div", { style: "display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap" }, [
        h("b", {}, ["Доля речи"]), h("span", { class: "tag " + tone + " mono" }, ["менеджер " + mg + "% · клиент " + (100 - mg) + "%"])
      ]),
      h("div", { class: "tbar" }, [h("span", { class: "tm", style: "width:" + mg + "%" }), h("span", { class: "tc" })])
    ]);
  }
  function transcriptBox(t, lossAt) {
    var lossIdx = -1;
    if (lossAt != null) t.lines.forEach(function (l, i) { if (l.at <= lossAt) lossIdx = i; });
    return h("div", { class: "tr" }, t.lines.map(function (l, i) {
      return h("div", { class: "ln " + (l.who === "manager" ? "mgr" : "") + (i === lossIdx ? " lossline" : "") }, [
        h("span", { class: "t" }, [mmss(l.at)]),
        h("span", { class: "w" }, [l.who === "manager" ? "Менеджер" : l.who === "client" ? "Клиент" : "?"]),
        h("span", {}, [l.text])
      ]);
    }));
  }
  function scrCall(r) {
    var box = h("div", { class:"call-detail-page", style: "display:flex;flex-direction:column;gap:16px" }, [loading()]); r.appendChild(box);
    if(state.callSource==="training"){renderTrainingPage(box,state.call);return;}
    api("/api/calls/" + state.call).then(function (d) {
      var c = d.call; if (c.status === "done") { track("first_report"); if (info.plan && info.plan.trial) refreshPaymentNotice(); } box.innerHTML = "";
      var callManagerName = (c.manager_id ? c.manager_name : "") || (c.crm_source ? c.crm_employee_name : "") || "";
      box.appendChild(h("div", { style: "display:flex;gap:9px;align-items:center;flex-wrap:wrap" }, [
        h("button", { class: "btn ghost sm", type: "button", onclick: function () { go("calls"); } }, ["← К списку"]),
        h("b", { style: "font-size:16px" }, ["Звонок от " + when(c.created)]),
        h("span", { class: "tag mute" }, [callManagerName || "менеджер не указан"]),
        c.mock ? h("span", { class: "tag warn" }, ["расшифровка тестовая (mock)"]) : null,
        me.role !== "mgr" ? h("button", { class: "btn ghost sm", type: "button", style: "margin-left:auto", onclick: function () {
          if (!confirm("Удалить звонок и его расшифровку безвозвратно?")) return;
          api("/api/calls/" + c.id, { method: "DELETE" }).then(function () { go("calls"); }).catch(function (e) { alert(e.message); });
        } }, ["Удалить"]) : null
      ]));
      if (me.role !== "mgr" && !c.crm_source) {
        var managerBox = h("div", { class: "card p" }, [h("span", { class: "sub2" }, ["Загружаю сотрудников…"])]);
        box.appendChild(managerBox);
        api("/api/users").then(function (d) {
          var managers = (d.users || []).filter(function (u) { return u.role === "mgr" && u.active; });
          var sel = h("select", { class: "inp", style: "max-width:300px", "aria-label": "Менеджер звонка" }, [h("option", { value: "" }, ["Менеджер не указан"])].concat(managers.map(function (u) { return h("option", { value: String(u.id) }, [u.name]); })));
          sel.value = managers.some(function (u) { return u.id === c.manager_id; }) ? String(c.manager_id) : "";
          var save = h("button", { class: "btn ghost sm", type: "button", onclick: function () {
            save.disabled = true;
            jpost("/api/calls/" + c.id + "/manager", { managerId: sel.value ? Number(sel.value) : null }).then(function () { go("call"); }).catch(function (e) { save.disabled = false; alert(e.message); });
          } }, ["Сохранить менеджера"]);
          managerBox.replaceChildren(h("div", { style: "display:flex;align-items:center;gap:10px;flex-wrap:wrap" }, [h("span", { class: "lbl" }, ["Чей это звонок"]), sel, save]), h("p", { class: "sub2", style: "margin:8px 0 0" }, ["Имя сотрудника не определяется по голосу. Выберите его для учёта в отчётах и проблемах."]));
        }).catch(function () { managerBox.textContent = "Не удалось загрузить список сотрудников."; });
      }
      if (c.status === "processing") { box.appendChild(h("div", { class: "card p" }, [h("span", { class: "spin" }), "Запись обрабатывается, обычно около минуты."])); pollTimer = setTimeout(function () { go("call"); }, 3000); return; }
      if (c.status === "error") {
        var retry = h("button", { class: "btn", type: "button" }, ["Повторить обработку"]);
        retry.addEventListener("click", function () { retry.disabled = true; retry.textContent = "Ставлю в очередь…"; jpost("/api/calls/" + c.id + "/retry", {}).then(function () { go("call"); }).catch(function (e) { retry.disabled = false; retry.textContent = "Повторить обработку"; alert(e.message); }); });
        box.appendChild(h("div", { class: "card p" }, [h("div", { class: "err" }, ["Не удалось обработать запись: " + (c.error || "неизвестная ошибка")]), h("p", { class: "sub2" }, ["Сама запись сохранена. Можно запустить обработку заново без повторной загрузки."]), retry])); return;
      }
      var detailHighRiskCodes=highRiskCriterionCodes(), detailHighRisk=(c.findings||[]).filter(function(f){return detailHighRiskCodes.has(f.code)&&f.verdict==="bad"&&!f.demoted;});
      if (c.kind !== "no_contact") box.appendChild(h("div", { class: "card p", style: "display:flex;gap:10px;align-items:center;flex-wrap:wrap" }, [
        h("span", { class: "big-score" }, [c.score + " из 100"]),
        c.loss_at != null ? h("span", { class: "tag warn mono", title: "Не подтверждены дата и время следующего контакта. Это сигнал о риске продолжения диалога, а не факт потери сделки." }, ["Риск потери контакта · " + mmss(c.loss_at)]) : null,
        detailHighRisk.length ? h("span", { class: "tag bad" }, ["Проблемы в критериях: "+detailHighRisk.map(function(f){return ruTitle(f.code);}).join(", ")]) : null
      ]));
      if (c.kind === "no_contact") {
        var back = h("button", { class: "btn", type: "button" }, ["Это был разговор: вернуть в статистику"]);
        back.addEventListener("click", function () {
          back.disabled = true; back.textContent = "Разбираю…";
          jpost("/api/calls/" + c.id + "/talk", {}).then(function () { go("call"); }).catch(function (e) { back.disabled = false; back.textContent = "Это был разговор: вернуть в статистику"; alert(e.message); });
        });
        box.appendChild(h("div", { class: "card p" }, [
          h("span", { class: "tag mute" }, ["Не дозвонился до ЛПР"]),
          h("p", { style: "margin:10px 0 4px;font-weight:600" }, [NC_REASON[c.reason] || "Разговор с лицом, принимающим решение, не состоялся"]),
          h("p", { class: "sub2", style: "margin:0 0 12px" }, ["Этот звонок не получил оценку и не влияет на средний балл, рейтинг и аналитику. Расшифровка ниже. Если система ошиблась, верните звонок в статистику."]),
          back
        ]));
        if (c.audio) box.appendChild(h("div", { class: "card p" }, [h("b", {}, ["Запись звонка"]), h("audio", { controls: "", preload: "metadata", src: "/api/calls/" + c.id + "/audio", style: "width:100%;margin-top:10px" })]));
        else if (c.audio_missing) box.appendChild(h("div", { class: "card p" }, [h("b", {}, ["Запись звонка"]), h("p", { class: "sub2" }, ["Аудиофайл сейчас недоступен. Расшифровка сохранена. Обратитесь в поддержку, если у вас остался исходный файл записи."])]));
        box.appendChild(h("div", { class: "card" }, [h("div", { class: "ch" }, [h("h2", {}, ["Расшифровка"])]), transcriptBox(c.transcript, null)]));
        return;
      }
      var tk = talkCard(c.transcript, false); if (tk) box.appendChild(tk);
      if (c.audio) {
        box.appendChild(h("div", { class: "card p" }, [
          h("div", { style: "display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:center" }, [
            h("b", {}, ["Запись звонка"]),
            h("a", { class: "btn ghost sm", href: "/api/calls/" + c.id + "/audio?download=1", download: "" }, ["Скачать запись"])
          ]),
          h("audio", { controls: "", preload: "metadata", src: "/api/calls/" + c.id + "/audio", style: "width:100%;margin-top:10px" }),
          h("p", { class: "sub2", style: "margin:8px 0 0" }, ["* Аудио новых звонков хранится до 90 дней, транскрипция и отчёт — до 365 дней с даты создания. Доступную запись можно прослушать и скачать."])
        ]));
      }
      else if (c.audio_missing) box.appendChild(h("div", { class: "card p" }, [
        h("b", {}, ["Запись звонка"]),
        h("p", { class: "sub2", style: "margin:8px 0 0" }, ["Аудиофайл сейчас недоступен. Расшифровка и оценка сохранены. Если исходный файл остался у вас, обратитесь в поддержку."])
      ]));
      box.appendChild(h("div", { class: "card" }, [h("div", { class: "ch" }, [h("h2", {}, ["Проверка по оценочной карте"])]), findingsList(c.findings, callManagerName)]));
      box.appendChild(h("div", { class: "card" }, [h("div", { class: "ch" }, [h("h2", {}, ["Расшифровка"]), c.loss_at != null ? h("span", { class: "hint" }, ["Таймкод отмечает фрагмент разговора с сигналом риска потери сделки."]) : null]), transcriptBox(c.transcript, c.loss_at)]));
      if(state.callAt!=null){
        var at=Number(state.callAt);state.callAt=null;
        var audio=box.querySelector("audio");
        if(audio&&Number.isFinite(at)&&at>=0){var seek=function(){audio.currentTime=Math.min(at,Number.isFinite(audio.duration)?audio.duration:at);};
          if(audio.readyState>=1)seek();else audio.addEventListener("loadedmetadata",seek,{once:true});
          audio.scrollIntoView({block:"center",behavior:"smooth"});
        }
      }
    }).catch(function (e) { fail(box, e); });
  }

  /* ===================== загрузка ===================== */
  function scrUpload(r) {
    if (me.role === "mgr") { go("calls"); return; }
    if (!info.dataBasisAccepted) {
      var basis = h("input", { type: "checkbox" });
      var submitBasis = h("button", { class: "btn", type: "button", disabled: true }, ["Подтвердить от имени компании"]);
      basis.addEventListener("change", function () { submitBasis.disabled = !basis.checked; });
      submitBasis.addEventListener("click", function () {
        submitBasis.disabled = true;
        jpost("/api/company/data-basis-acknowledgement", { version: info.dataBasisVersion || "1.0" }).then(function () {
          info.dataBasisAccepted = true; go("upload");
        }).catch(function (e) { submitBasis.disabled = false; alert(e.message); });
      });
      r.appendChild(h("div", { class: "card p" }, [
        h("b", {}, ["Перед загрузкой записей нужно подтверждение владельца компании"]),
        h("p", { class: "sub2", style: "margin:8px 0 12px" }, ["Компания должна сама определить законное основание для записи и передачи разговоров сотрудников, покупателей и других собеседников. Эта отметка фиксирует заявление представителя компании; она не заменяет обязательные по закону согласия или уведомления участников."]),
        me.role === "owner" ? h("label", { class: "chk" }, [basis, h("span", {}, ["Подтверждаю наличие надлежащего правового основания на запись и передачу этих данных для обработки в сервисе."])]): h("p", { class: "sub2" }, ["Попросите владельца компании войти в кабинет и подтвердить правовые основания."]),
        me.role === "owner" ? submitBasis : null
      ]));
      return;
    }
    var mgrSel = h("select", { class: "inp", style: "max-width:300px", required: "", "aria-required": "true" }, [h("option", { value: "" }, ["Сначала выберите менеджера"])]);
    var mgrNotice = h("p", { class: "sub2", role: "status", "aria-live": "polite" }, ["Выберите менеджера: без этого запись не отправится в разбор."]);
    var results = h("div", {});
    if (me.role !== "mgr") {
      api("/api/users").then(function (d) {
        d.users.filter(function (u) { return u.role === "mgr"; }).forEach(function (u) { mgrSel.appendChild(h("option", { value: String(u.id) }, [u.name])); });
        if (!d.users.some(function (u) { return u.role === "mgr"; })) {
          mgrNotice.className = "err";
          mgrNotice.textContent = "В команде пока нет менеджеров. Добавьте сотрудника в разделе «Команда», затем загрузите звонок.";
        }
      }).catch(function () { mgrNotice.className = "err"; mgrNotice.textContent = "Не удалось загрузить список менеджеров. Обновите страницу и попробуйте снова."; });
      r.appendChild(h("div", { class: "card p" }, [h("span", { class: "lbl" }, ["Чей это звонок? *"]), mgrSel, mgrNotice]));
      mgrSel.addEventListener("change", function () { mgrSel.removeAttribute("aria-invalid"); mgrNotice.className = "sub2"; mgrNotice.textContent = "Звонок будет отправлен в разбор от имени выбранного менеджера."; });
    }
    var inp = h("input", { type: "file", multiple: "", accept: "audio/*,.mp3,.wav,.ogg,.amr,.m4a,.aac", style: "display:none", onchange: function (e) { add([].slice.call(e.target.files)); e.target.value = ""; } });
    var drop = h("div", { class: "drop" }, [
      h("b", {}, ["Перетащите записи сюда"]),
      h("span", {}, ["mp3, wav, ogg, amr или m4a, до 500 МБ. Лучше всего распознаётся запись, где менеджер и клиент слышны чётко."]),
      h("div", { style: "margin-top:14px" }, [h("button", { class: "btn sm", type: "button", onclick: function () { inp.click(); } }, ["Выбрать файлы"])])
    ]);
    ["dragover", "dragenter"].forEach(function (ev) { drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.add("over"); }); });
    ["dragleave", "drop"].forEach(function (ev) { drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.remove("over"); }); });
    drop.addEventListener("drop", function (e) { add([].slice.call(e.dataTransfer.files)); });
    function add(files) {
      if (me.role !== "mgr" && !mgrSel.value) {
        mgrSel.setAttribute("aria-invalid", "true");
        mgrNotice.className = "err";
        mgrNotice.textContent = "Сначала выберите менеджера. Звонок не загружен.";
        mgrSel.focus();
        return;
      }
      files.forEach(function (f) {
        var tag = h("span", { class: "tag warn" }, [h("span", { class: "spin" }), "загружается"]);
        var row = h("div", { class: "q-item", style: "grid-template-columns:minmax(0,1fr) auto" }, [h("div", {}, [h("b", {}, [f.name]), h("div", { class: "sub2 mono" }, [(f.size / 1048576).toFixed(1) + " МБ"])]), tag]);
        results.appendChild(row);
        if (f.size > 500 * 1048576) { tag.className = "tag bad"; tag.textContent = "больше 500 МБ"; return; }
        var headers = { "x-filename": encodeURIComponent(f.name) };
        if (mgrSel.value) headers["x-manager-id"] = mgrSel.value;
        api("/api/calls", { method: "POST", headers: headers, body: f }).then(function (d) {
          tag.className = "tag good"; tag.textContent = "принята, идёт разбор"; addQuota(); track("first_call_uploaded");
          row.appendChild(h("button", { class: "lnk", type: "button", onclick: function () { state.call = d.id; go("call"); } }, ["Открыть"]));
        }).catch(function (e) { tag.className = "tag bad"; tag.textContent = e.message; });
      });
    }
    r.appendChild(drop); r.appendChild(inp);
    r.appendChild(h("div", { class: "card", hidden: false }, [h("div", { class: "ch" }, [h("h2", {}, ["Загруженные сейчас"]), h("button", { class: "lnk", type: "button", onclick: function () { go("calls"); } }, ["Все звонки"])]), results]));
    if (me.role === "owner" || me.role === "rop") {
      r.appendChild(h("div", { class: "card p", style: "display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap" }, [
        h("div", { style: "flex:1 1 260px" }, [
          h("h2", { style: "margin:0 0 6px" }, ["Подключить CRM или телефонию"]),
          h("p", { class: "sub2", style: "margin:0" }, ["Настройте автоматическую передачу записей из подключённой системы."])
        ]),
        h("button", { class: "btn ghost sm", type: "button", onclick: function () { go("integr"); } }, ["Перейти к интеграциям"])
      ]));
    }
  }

  /* ===================== тренажёр ===================== */
  var trainCfg = null; // выбранный клиент и очередь возражений; пусто — показываем каталог
  function scrTrain(r) { if (!trainCfg) scrTrainHub(r); else if (!trainCfg.micOk) scrMicCheck(r); else scrTrainCall(r); }
  function scrMicCheck(r) {
    var client = trainCfg.client;
    var fill = h("div", { class: "fill" });
    var status = h("p", { class: "sub2", style: "margin-top:10px" }, ["Разрешите доступ к микрофону, чтобы проверить звук."]);
    var retryBtn = h("button", { class: "btn", type: "button", hidden:true }, ["Повторить проверку"]);
    var backBtn = h("button", { class: "btn ghost sm", type: "button" }, ["Назад"]);
    var stream = null, ctx = null, raf = null, active = true;
    function stopMeter() {
      active = false;
      if (raf) cancelAnimationFrame(raf); raf = null;
      if (stream) { stream.getTracks().forEach(function (t) { t.stop(); }); stream = null; }
      if (ctx) { try { ctx.close(); } catch (e) {} ctx = null; }
    }
    function proceed() { stopMeter(); trainCfg.micOk = true; go("train"); }
    backBtn.addEventListener("click", function () { stopMeter(); trainCfg = null; go("train"); });
    leaveHook = stopMeter;
    r.appendChild(h("div", { class: "card p" }, [
      h("div", { class: "pcard" }, [avatar(client, true), h("div", {}, [h("b", { style: "font-size:15px" }, ["Проверим микрофон"]), h("div", { class: "sub2" }, ["Прежде чем позвонить " + client.name + ", скажите пару слов — убедимся, что вас хорошо слышно."])])]),
      h("div", { style: "margin-top:18px;max-width:420px" }, [h("div", { class: "miclevel" }, [fill])]),
      status,
      h("div", { style: "margin-top:16px;display:flex;gap:8px;flex-wrap:wrap" }, [retryBtn, backBtn])
    ]));
    function micFailed(msg) {
      status.textContent = msg;
      retryBtn.hidden = false;
    }
    retryBtn.addEventListener("click",function(){stopMeter();go("train");});
    if (!navigator.mediaDevices) { micFailed("Микрофон доступен только на HTTPS или localhost."); retryBtn.hidden=true; return; }
    navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }).then(function (s) {
      if(!active){s.getTracks().forEach(function(t){t.stop();});return;}
      stream = s;
      ctx = new (window.AudioContext || window.webkitAudioContext)();
      if(ctx.state==="suspended") ctx.resume().catch(function(){});
      var src = ctx.createMediaStreamSource(stream);
      var analyser = ctx.createAnalyser(); analyser.fftSize = 512;
      src.connect(analyser);
      var data = new Float32Array(analyser.fftSize);
      status.textContent = "Скажите пару слов. Разговор начнётся автоматически, когда мы услышим речь.";
      var noise=0.003, speechMs=0, last=performance.now(), started=false;
      function tick() {
        if(!active || started)return;
        var now=performance.now(), dt=Math.min(100,now-last); last=now;
        analyser.getFloatTimeDomainData(data);
        var sum = 0; for (var i = 0; i < data.length; i++) sum += data[i] * data[i];
        var rms = Math.sqrt(sum / data.length);
        var pct = Math.min(100, Math.round(rms * 400));
        fill.style.width = pct + "%";
        fill.style.background = "var(--good)";
        if(rms>Math.max(0.012,noise*2.8) && rms<0.7) speechMs+=dt;
        else {speechMs=Math.max(0,speechMs-dt*0.65); if(rms<0.012)noise=noise*0.98+rms*0.02;}
        if(speechMs>=650){started=true;status.textContent="Речь слышно. Начинаем разговор…";proceed();return;}
        raf = requestAnimationFrame(tick);
      }
      tick();
    }).catch(function () {
      if(active){stopMeter();micFailed("Не удалось подключить микрофон. Проверьте разрешение в браузере и повторите проверку.");}
    });
  }
  function scrTrainCall(r) {
    var hist = [], done = false, busy = false, call = null, hangup = false, recordingPromise = null, trainerSessionId = null, sessionHeartbeatTimer = null;
    var client = trainCfg.client, cat = trainCfg.cat;
    var character = cat.characters.filter(function (x) { return x.id === client.character; })[0] || { opening: info.scenario.opening };
    var start = cat.starts[client.difficulty] || { trust: 4, patience: 6 };
    var cState = { trust: start.trust, patience: start.patience, noQ: 0, turns: 0, objIdx: 0 }; // доверие и терпение клиента: сервер присылает новое после каждой реплики
    var meters = h("div", { class: "sub2", style: "padding:0 17px 10px;display:flex;gap:18px;flex-wrap:wrap" });
    function paintMeters() {
      if (!cState) { meters.textContent = ""; return; }
      function bar(label, v) { return h("span", {}, [label + " ", h("b", { class: "mono" }, [v + "/10"])]); }
      meters.innerHTML = ""; meters.appendChild(bar("Доверие клиента", cState.trust)); meters.appendChild(bar("Терпение клиента", cState.patience));
    }
    var chat = h("div", { class: "chat" });
    var hint = h("span", { class: "hint" }, [""]);
    var input = h("input", { class: "inp", placeholder: "Ваш ответ клиенту…", "aria-label": "Ваш ответ клиенту" });
    var send = h("button", { class: "btn", type: "button" }, ["Отправить"]);
    var row = h("div", { class: "sendrow" }, [input, send]);
    var after = h("div", { style: "display:flex;flex-direction:column;gap:16px" });
    var PH_CALL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4h5l2 5-2.5 1.5a11 11 0 005 5L15 13l5 2v5a2 2 0 01-2 2A16 16 0 012 6a2 2 0 012-2z"/></svg>';
    var PH_HANG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 9.5a16 16 0 0119 0v3l-5 1-1-3a12 12 0 00-7 0l-1 3-5-1z"/><path d="M3 3l18 18"/></svg>';
    var callBtn = h("button", { class: "phbtn ok", type: "button", "aria-label": "Позвонить клиенту", title: "Позвонить клиенту", html: PH_CALL });
    var hangBtn = h("button", { class: "phbtn no", type: "button", "aria-label": "Положить трубку и получить разбор", title: "Положить трубку и получить разбор", html: PH_HANG });
    var callLabel = h("div", { class: "phlabel" }, ["Позвонить клиенту"]);
    var note = h("div", { class: "phlabel" }, [""]);
    hangBtn.disabled = true;
    hangBtn.addEventListener("click", function () {
      if (done || busy) return;
      if (call) { var withGrade = userTurns() > 0; endCall(withGrade); if (!withGrade) hint.textContent = "звонок завершён"; return; }
      if (userTurns() < 1) { hint.textContent = "сначала скажите клиенту хотя бы одну реплику"; return; }
      finish();
    });
    var convTitle = h("h2", {}, ["Разговор"]);
    var phClock = h("div", { class: "phtop" }, ["--:--"]);
    var phStatus = h("div", { class: "phstat" }, ["Готов к звонку"]);
    var phTimer = h("div", { class: "phtime", style: "display:none" }, ["0:00"]);
    var phAv = avatar(client, true);
    var phone = h("div", { class: "phone" }, [
      phClock, phAv,
      h("b", { class: "phname" }, [client.name]),
      h("div", { class: "phrole" }, [client.role + (client.company ? " · " + client.company : "")]),
      phStatus, phTimer,
      h("div", { class: "phkeys" }, [callBtn, hangBtn]),
      callLabel, note
    ]);
    var clockTimer = null, callStart = 0, responseWaitTimer = null, responseTimedOut = false;
    function clearResponseWait() {
      if (responseWaitTimer) { clearTimeout(responseWaitTimer); responseWaitTimer = null; }
    }
    function waitForResponse() {
      clearResponseWait();
      if (done || busy || hangup) return;
      hint.textContent = "Клиент ждёт ответа — до 60 секунд";
      responseWaitTimer = setTimeout(function () {
        responseWaitTimer = null;
        if (done || busy || hangup) return;
        responseTimedOut = true; hangup = true;
        if (call) endCall(true); else if(userTurns()>0) finish(); else {done=true;hint.textContent="разговор не начался — тренировка не сохранена";}
      }, 60000);
    }
    function paintClock() {
      var now = new Date();
      phClock.textContent = now.getHours() + ":" + (now.getMinutes() < 10 ? "0" : "") + now.getMinutes();
      if (callStart) phTimer.textContent = mmss(Math.floor((Date.now() - callStart) / 1000));
    }
    function startCallClock() {
      callStart = Date.now(); convTitle.textContent = "Расшифровка звонка";
      phTimer.style.display = ""; phStatus.textContent = "Идёт разговор"; phStatus.className = "phstat live";
      phAv.classList.add("ring"); callBtn.disabled = true; hangBtn.disabled = false;
      paintClock(); clockTimer = setInterval(paintClock, 1000);
    }
    function stopCallClock() {
      if (clockTimer) { clearInterval(clockTimer); clockTimer = null; }
      convTitle.textContent = "Разговор"; callStart = 0;
      phTimer.style.display = "none"; phStatus.textContent = "Звонок завершён"; phStatus.className = "phstat";
      phAv.classList.remove("ring"); callBtn.disabled = false;
    }
    function beginTrainerSession() {
      if(trainerSessionId) return Promise.resolve(trainerSessionId);
      return jpost("/api/trainer/session/start",{}).then(function(s){
        trainerSessionId=s.id;
        sessionHeartbeatTimer=setInterval(function(){
          if(!trainerSessionId||done)return;
          jpost("/api/trainer/session/heartbeat",{sessionId:trainerSessionId}).then(function(d){
            if(!d.active&&!done){clearInterval(sessionHeartbeatTimer);sessionHeartbeatTimer=null;if(call)endCall(true);else finish();}
            else if(d.leftSeconds<=60&&!done)hint.textContent="Осталось около "+Math.max(1,Math.ceil(d.leftSeconds))+" сек. тренажёра";
          }).catch(function(e){if(!done){clearInterval(sessionHeartbeatTimer);sessionHeartbeatTimer=null;hint.textContent="Сессия остановлена: "+e.message;if(call)endCall(false);}});
        },1000);
        return trainerSessionId;
      });
    }

    if (!info.llm) {
      r.appendChild(h("div", { class: "card p" }, [h("b", {}, ["Тренажёр не подключён"]), h("p", { class: "sub2", style: "margin-top:6px" }, ["Не настроен ключ YandexGPT в настройках сервера."])]));
      return;
    }
    r.appendChild(h("div", { class: "card p" }, [
      h("b", { style: "font-size:15px" }, [client.name + " · " + client.role]),
      h("p", { class: "sub2", style: "margin-top:6px" }, ["Вы звоните вымышленному клиенту вхолодную. У него свой характер: он может торопиться, отговариваться и перебивать. Его доверие и терпение меняются от ваших слов: вопросы и точные формулировки их повышают, монологи и давление понижают. Можно писать или позвонить голосом. После каждой реплики клиент ждёт ответ не больше минуты, затем завершает звонок. Паузы ожидания не входят в пробные минуты. После звонка система проверит разговор по оценочной карте. Голос клиента настраивается в «Настройках»."]),
      h("div", { style: "margin-top:10px" }, [h("button", { class: "btn ghost sm", type: "button", onclick: function () { if (hist.length > 1 || call) { hint.textContent = "клиента можно сменить до начала разговора"; return; } trainCfg = null; go("train"); } }, ["Выбрать другого клиента"])])
    ]));
    r.appendChild(h("div", { class: "callwrap" }, [
      phone,
      h("div", { class: "card" }, [
        h("div", { class: "ch" }, [convTitle, hint]),
        meters,
        chat,
        row
      ])
    ]));
    r.appendChild(after);
    paintClock();
    hint.textContent = "ответьте клиенту в течение минуты";
    note.textContent = "";

    function scroll() { chat.scrollTop = chat.scrollHeight; }
    function clientSays(txt) { chat.appendChild(h("div", { class: "msg cli" }, [h("span", { class: "who" }, ["Клиент"]), txt])); hist.push({ role: "assistant", text: txt }); scroll(); }
    function iSay(txt) { clearResponseWait(); chat.appendChild(h("div", { class: "msg me" }, [h("span", { class: "who" }, ["Вы"]), txt])); hist.push({ role: "user", text: txt }); hangBtn.disabled = false; scroll(); }
    function userTurns() { return hist.filter(function (m) { return m.role === "user"; }).length; }
    function finish() {
      if (done) return; done = true;
      clearResponseWait();
      endCall(false);
      input.disabled = true; send.disabled = true; callBtn.disabled = true; hangBtn.disabled = true; hint.textContent = "проверяю разговор…";
      var checking=h("div",{class:"card p training-check",role:"status","aria-live":"polite"},[h("span",{class:"spin"}),h("b",{},["Проводим проверку тренировки…"]),h("p",{class:"sub2"},["Оцениваем разговор по критериям. Разбор появится здесь автоматически."])]);
      after.appendChild(checking); checking.scrollIntoView({behavior:"smooth",block:"nearest"});
      if(sessionHeartbeatTimer){clearInterval(sessionHeartbeatTimer);sessionHeartbeatTimer=null;}
      jpost("/api/trainer/grade", { history: hist, sessionId:trainerSessionId }).then(function (a) {
        checking.remove();
        if(recordingPromise) recordingPromise.then(function(blob){
          if(!blob || !a.trainingId) return;
          return api("/api/trainings/"+a.trainingId+"/audio",{method:"POST",body:blob});
        }).catch(function(){ after.appendChild(h("p",{class:"sub2"},["Не удалось сохранить аудиозапись тренировки."])); });
        if (a.trialQuota && info.plan && info.plan.trial) {
          info.plan.limit = a.trialQuota.limit; info.plan.used = a.trialQuota.used; info.plan.left = a.trialQuota.left;
        }
        if (a.trainerQuota) { info.trainerQuota = a.trainerQuota; if (info.plan) { info.plan.trainerLimit=a.trainerQuota.limit; info.plan.trainerUsed=a.trainerQuota.used; info.plan.trainerLeft=a.trainerQuota.left; } }
        addQuota();
        hint.textContent = "разговор завершён";
        after.appendChild(h("div", { class: "card p" }, [h("b", {}, [responseTimedOut ? "Клиент завершил звонок" : hangup ? "Клиент бросил трубку" : "Вы завершили звонок"]), h("p", { class: "sub2", style: "margin:6px 0 0" }, [responseTimedOut ? "Вы не ответили в течение минуты. Время ожидания не списано из пробных минут." : hangup ? "Терпение клиента закончилось раньше, чем вы договорились о шаге. Посмотрите, где оно упало." : "Звонок закончили вы. Важно, чтобы к этому моменту был назван следующий шаг с датой."])]));
        var tk2 = a.transcript ? talkCard(a.transcript, true) : null; if (tk2) after.appendChild(tk2);
        after.appendChild(h("div", { class: "card" }, [
          h("div", { class: "ch" }, [h("h2", {}, ["Разбор тренировки"]), h("span", { class: "big-score" }, [a.score + " из 100"])]),
          findingsList(a.findings, me.name || ""),
          h("div", { style: "padding:14px 17px" }, [h("button", { class: "btn ghost sm", type: "button", onclick: function () { go("train"); } }, ["Пройти заново"]), " ", h("button", { class: "btn ghost sm", type: "button", onclick: function () { trainCfg = null; go("train"); } }, ["Другой клиент"])])
        ]));
        var exhausted = trialExhaustedNotice("train"); if (exhausted) after.appendChild(exhausted);
      }).catch(function (e) {
        hint.textContent = "ошибка проверки";
        checking.replaceChildren(h("b",{class:"err"},["Не удалось получить разбор"]),h("p",{class:"sub2"},[e.message]),h("button",{class:"btn",type:"button",onclick:function(){done=false;checking.remove();finish();}},["Повторить проверку"]));
      });
    }
    // Озвучка кэшируется: короткие вставки для перебивания готовятся заранее, чтобы клиент встревал без задержки.
    var ttsCache = {};
    function ttsUrl(text) {
      if (!ttsCache[text]) {
        ttsCache[text] = req("/api/voice/tts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: text, gender: client.gender, sessionId:trainerSessionId }) })
          .then(function (rs) { if (!rs.ok) throw 0; return rs.blob(); })
          .then(function (b) { return URL.createObjectURL(b); })
          .catch(function (e) { delete ttsCache[text]; throw e; });
      }
      return ttsCache[text];
    }
    function reply(interjected, talkSec) {
      busy = true; hint.textContent = "клиент отвечает…";
      return beginTrainerSession().then(function(){return jpost("/api/trainer/reply", { history: hist, interjected: interjected || "", clientId: client.id, objections: trainCfg.queue, state: cState, talkSec: talkSec || 0, sessionId:trainerSessionId });}).then(function (d) {
        busy = false; cState = d.state; paintMeters(); clientSays(d.reply); hangup = !!d.ended;
        hint.textContent = hangup ? "клиент положил трубку" : "жду ваш ответ — до 60 секунд"; return d.reply;
      }).catch(function (e) { busy = false; hint.textContent = "ошибка: " + e.message; throw e; });
    }
    function submit() {
      if (done || busy || call) return;
      var v = input.value.trim(); if (!v) return input.focus();
      input.value = ""; iSay(v);
      // Для текста длительность речи прикидываем по длине: около 14 знаков в секунду.
    reply("", v.length / 14).then(function () { if (hangup) finish(); else waitForResponse(); }).catch(function () { if (!done) waitForResponse(); });
    }
    leaveHook = function () { clearResponseWait(); done = true; if(sessionHeartbeatTimer){clearInterval(sessionHeartbeatTimer);sessionHeartbeatTimer=null;} if(trainerSessionId) jpost("/api/trainer/session/end",{sessionId:trainerSessionId}).catch(function(){}); endCall(false); };
    send.addEventListener("click", submit);
    input.addEventListener("keydown", function (e) { if (e.key === "Enter") submit(); });
    input.addEventListener("input", function () { if (!call && !busy && !done) waitForResponse(); });
    clientSays(character.opening); paintMeters(); waitForResponse();

    /* ---- голосовой звонок: микрофон → SpeechKit → модель → голос клиента ---- */
    function speak(text) {
      var c = call;
      return new Promise(function (done1) {
        var finished = false;
        function ok() { if (finished) return; finished = true; if (c) { c.speaking = false; c.stopSpeech = null; } done1(); }
        // Человек заговорил поверх клиента: обрываем голос, как это сделал бы живой собеседник.
        if (c) { c.speaking = true; c.pre = []; c.loud = 0; c.stopSpeech = function () { if (c.audio) c.audio.pause(); if (window.speechSynthesis) speechSynthesis.cancel(); ok(); }; }
        function browserVoice() {
          if (finished) return;
          if (!window.speechSynthesis) return ok();
          var u = new SpeechSynthesisUtterance(text); u.lang = "ru-RU"; u.onend = ok; u.onerror = ok; speechSynthesis.speak(u);
        }
        if (!info.tts) return browserVoice();
        ttsUrl(text)
          .then(function (u) { if (finished || (c && call !== c)) { URL.revokeObjectURL(u); return ok(); } var a = new Audio(u); var rel = function () { URL.revokeObjectURL(u); ok(); }; a.onended = rel; a.onerror = rel; if (call) { call.audio = a; routeVoice(call,a); } a.play().catch(rel); })
          .catch(browserVoice);
      });
    }
    function endCall(grade) {
      clearResponseWait();
      if (!call) return;
      var c = call; call = null;
      if(c.recorder && c.recorder.state !== "inactive") c.recorder.stop();
      try { c.proc.disconnect(); c.stream.getTracks().forEach(function (t) { t.stop(); }); c.ctx.close(); } catch (e) {}
      if (c.audio) c.audio.pause();
      if (window.speechSynthesis) speechSynthesis.cancel();
      callLabel.textContent = "Позвонить клиенту";
      stopCallClock();
      if (grade) finish();
    }
    function routeVoice(c,a) {
      if(!c.recordMix) return;
      try { var source=c.ctx.createMediaElementSource(a); source.connect(c.ctx.destination); source.connect(c.recordMix); } catch(e) {}
    }
    callBtn.addEventListener("click", function () {
      if (done || busy) return;
      if (call) {
        var withGrade = userTurns() > 0;
        endCall(withGrade);
        if (!withGrade) hint.textContent = "звонок завершён";
        return;
      }
      if (!navigator.mediaDevices) { hint.textContent = "Микрофон доступен только на https или localhost"; return; }
      clearResponseWait();
      beginTrainerSession().then(function(){return navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });}).then(function (stream) {
        var ctx = new (window.AudioContext || window.webkitAudioContext)();
        var proc = ctx.createScriptProcessor(4096, 1, 1);
        var c = call = { stream: stream, ctx: ctx, proc: proc, listening: false, speaking: false, stopSpeech: null, pre: [], loud: 0, chunks: [], voiced: 0, lastVoice: 0, audio: null, interjected: "", cutAt: 5 };
        if(window.MediaRecorder && MediaRecorder.isTypeSupported("audio/webm;codecs=opus")) {
          try {
            c.recordMix=ctx.createMediaStreamDestination();
            ctx.createMediaStreamSource(stream).connect(c.recordMix);
            c.recorder=new MediaRecorder(c.recordMix.stream,{mimeType:"audio/webm;codecs=opus",audioBitsPerSecond:32000});
            recordingPromise=new Promise(function(resolve,reject){
              var parts=[];
              c.recorder.ondataavailable=function(e){if(e.data.size)parts.push(e.data);};
              c.recorder.onstop=function(){resolve(new Blob(parts,{type:"audio/webm"}));};
              c.recorder.onerror=function(){resolve(null); after.appendChild(h("p",{class:"sub2"},["Не удалось записать голосовой разговор."]));};
            });
            c.recorder.start(1000);
          } catch(e) { recordingPromise=null; c.recordMix=null; }
        }
        var ratio = ctx.sampleRate / 16000;
        var MAX_TALK = 27; // секунд речи за раз: дальше слать на распознавание нельзя
        // Заранее готовим вставки, которыми клиент оборвёт менеджера.
        (info.scenario.interjections || []).forEach(function (t) { ttsUrl(t).catch(function () {}); });
        // Клиент встревает, пока менеджер ещё говорит: играет вставку поверх и не прерывается на ней.
        function cutIn() {
          var list = info.scenario.interjections || []; if (!list.length) return;
          var t = list[Math.floor(Math.random() * list.length)];
          c.interjected = t;
          chat.appendChild(h("div", { class: "msg cli" }, [h("span", { class: "who" }, ["Клиент перебивает"]), t])); scroll();
          ttsUrl(t).then(function (u) { if (call !== c) return; var a = new Audio(u); c.audio = a; routeVoice(c,a); a.play().catch(function () {}); })
            .catch(function () { if (window.speechSynthesis) { var s = new SpeechSynthesisUtterance(t); s.lang = "ru-RU"; speechSynthesis.speak(s); } });
        }
        proc.onaudioprocess = function (e) {
          if (call !== c) return;
          var d = e.inputBuffer.getChannelData(0), sum = 0, i;
          for (i = 0; i < d.length; i++) sum += d[i] * d[i];
          var rms = Math.sqrt(sum / d.length), dur = d.length / ctx.sampleRate, now = Date.now();
          if (c.speaking) {
            // Порог выше обычного, чтобы не реагировать на эхо собственного голоса клиента.
            c.pre.push(new Float32Array(d)); if (c.pre.length > 6) c.pre.shift();
            c.loud = rms > 0.05 ? c.loud + dur : 0;
            if (c.loud > 0.25 && c.stopSpeech) {
              c.chunks = c.pre.slice(); c.pre = []; c.voiced = c.loud; c.lastVoice = now; c.listening = true; c.interjected = "";
              hint.textContent = "🎤 вы перебили клиента, говорите…";
              c.stopSpeech();
            }
            return;
          }
          if (!c.listening) return;
          if (rms > 0.015) { if (!c.voiced) clearResponseWait(); c.voiced += dur; c.lastVoice = now; }
          if (c.voiced > 0) c.chunks.push(new Float32Array(d));
          if (c.voiced > 0.4 && now - c.lastVoice > 1000) { c.listening = false; recognise(); }
          else if (c.voiced > MAX_TALK) { c.listening = false; recognise(); }
          // Give the manager the full turn. Automatic cut-ins on a fixed timer interrupted natural pauses.
        };
        ctx.createMediaStreamSource(stream).connect(proc); proc.connect(ctx.destination);
        function listen() { if (call !== c || c.listening) return; c.chunks = []; c.voiced = 0; c.interjected = ""; c.cutAt = cState.patience <= 3 ? 3 + Math.random() * 2 : cState.patience >= 7 ? 8 + Math.random() * 4 : 5 + Math.random() * 3; c.lastVoice = Date.now(); c.listening = true; waitForResponse(); hint.textContent = "🎤 говорите… · ответьте в течение минуты"; }
        function recognise() {
          hint.textContent = "распознаю…";
          var interjected = c.interjected, talk = c.voiced;
          var total = 0, p = 0; c.chunks.forEach(function (x) { total += x.length; });
          var all = new Float32Array(total); c.chunks.forEach(function (x) { all.set(x, p); p += x.length; });
          var n = Math.floor(total / ratio), out = new Int16Array(n);
          for (var k = 0; k < n; k++) out[k] = Math.max(-1, Math.min(1, all[Math.floor(k * ratio)])) * 32767;
          api("/api/voice/stt", { method: "POST", headers:{"X-Trainer-Session":trainerSessionId}, body: out.buffer }).then(function (d) {
            if (call !== c) return;
            var text = (d.text || "").trim();
            if (!text) return listen();
            iSay(text);
            return reply(interjected, talk).then(function (rp) { hint.textContent = "клиент говорит…"; return speak(rp).then(function () { if (hangup) return endCall(true); listen(); }); });
          }).catch(function (e) { hint.textContent = "ошибка: " + e.message; setTimeout(listen, 1500); });
        }
        callLabel.textContent = "Красная кнопка завершит звонок и даст разбор";
        hint.textContent = "клиент говорит…";
        startCallClock();
        speak(info.scenario.opening).then(listen);
      }).catch(function (e) { if(trainerSessionId) jpost("/api/trainer/session/end",{sessionId:trainerSessionId}).catch(function(){});trainerSessionId=null;if(sessionHeartbeatTimer){clearInterval(sessionHeartbeatTimer);sessionHeartbeatTimer=null;}hint.textContent = e && e.message ? e.message : "нет доступа к микрофону: разрешите его в браузере"; });
    });

    // История тренировок
    api("/api/trainings").then(function (d) {
      if (!d.trainings.length) return;
      r.appendChild(h("div", { class: "card" }, [
        h("div", { class: "ch" }, [h("h2", {}, [me.role === "mgr" ? "Мои прошлые тренировки" : "Тренировки команды"])]),
        h("div", { class: "tw" }, [h("table", { style: "min-width:420px" }, [
          h("tbody", {}, d.trainings.slice(0, 15).map(function (t) {
            return h("tr", { style: "cursor:default" }, [h("td", { class: "mono" }, [when(t.created)]), h("td", {}, [t.user_name]), h("td", {}, [t.score != null ? scoreTag(t.score) : "—"])]);
          }))
        ])])
      ]));
    }).catch(function () { /* история необязательна: тренажёр работает и без неё */ });
  }

  /* ===================== каталог клиентов для тренировок ===================== */
  var DIFF_TONE = { easy: "good", medium: "warn", hard: "bad" };
  function initials(name) { return name.split(/\s+/).filter(Boolean).slice(0, 2).map(function (w) { return w[0].toUpperCase(); }).join(""); }
  var AVATAR_POOL = 12;
  function nameHash(s) { var n = 0; for (var i = 0; i < s.length; i++) n = (n * 31 + s.charCodeAt(i)) % 1000003; return n; }
  // Портреты лежат в web/clients/: у встроенного клиента свой файл, у своего — из пула по полу.
  function avatarSrc(c) {
    if (c.builtin) return "/clients/" + encodeURIComponent(c.id) + ".svg";
    var n = (nameHash(String(c.id) + "|" + c.name) % AVATAR_POOL) + 1;
    return "/clients/" + (c.gender === "f" ? "f" : "m") + (n < 10 ? "0" : "") + n + ".svg";
  }
  function avatar(c, big) {
    var img = h("img", {
      src: avatarSrc(c), alt: "", loading: "lazy",
      onerror: function () { img.replaceWith(document.createTextNode(initials(c.name))); },
    });
    return h("span", { class: "av" + (big ? " big" : ""), style: "--hue:" + (nameHash(c.name) % 360) }, [img]);
  }
  function openModal(title, nodes) {
    var ov = h("div", { class: "ov", role: "dialog", "aria-modal": "true", "aria-label": title });
    var m = h("div", { class: "modal wide" }, [h("h3", {}, [title])].concat(nodes));
    ov.appendChild(m);
    function close() { ov.remove(); document.removeEventListener("keydown", onKey); }
    function onKey(e) { if (e.key === "Escape") close(); }
    ov.addEventListener("mousedown", function (e) { if (e.target === ov) close(); });
    document.addEventListener("keydown", onKey);
    document.body.appendChild(ov);
    return close;
  }
  function loadSel(c, cat) {
    var raw = null; try { raw = JSON.parse(localStorage.getItem("moment-obj-" + c.id) || "null"); } catch (e) {}
    var sel = {};
    if (raw && typeof raw === "object") Object.keys(raw).forEach(function (k) { if (cat.objections.some(function (o) { return o.id === k; })) sel[k] = Math.max(1, Math.min(3, raw[k] | 0)); });
    if (!Object.keys(sel).length) cat.defaults.forEach(function (k) { sel[k] = 1; });
    return sel;
  }
  function startCall(c, cat, sel) {
    try { localStorage.setItem("moment-obj-" + c.id, JSON.stringify(sel)); } catch (e) {}
    var queue = [];
    Object.keys(sel).forEach(function (k) { for (var i = 0; i < sel[k]; i++) queue.push(k); });
    for (var i = queue.length - 1; i > 0; i--) { var j = Math.floor(Math.random() * (i + 1)), t = queue[i]; queue[i] = queue[j]; queue[j] = t; }
    trainCfg = { client: c, cat: cat, queue: queue.slice(0, 12) };
    go("train");
  }
  function setupModal(c, cat, preset) {
    var sel = preset || loadSel(c, cat), close;
    var total = h("span", { class: "mono" }, [""]);
    function paintTotal() { var n = 0; Object.keys(sel).forEach(function (k) { n += sel[k]; }); total.textContent = "выбрано " + Object.keys(sel).length + ", повторов " + n; }
    var grid = h("div", { class: "ogrid" }, cat.objections.map(function (o) {
      var cnt = h("b", { class: "mono" }, [String(sel[o.id] || 0)]);
      var row = h("div", { class: "orow", "data-on": String(!!sel[o.id]) });
      var box = h("input", { type: "checkbox", "aria-label": o.title }); box.checked = !!sel[o.id];
      function paint() { var v = sel[o.id] || 0; cnt.textContent = String(v); row.setAttribute("data-on", String(v > 0)); box.checked = v > 0; paintTotal(); }
      box.addEventListener("change", function () { if (box.checked) sel[o.id] = 1; else delete sel[o.id]; paint(); });
      function step(d) { var v = Math.max(0, Math.min(3, (sel[o.id] || 0) + d)); if (v) sel[o.id] = v; else delete sel[o.id]; paint(); }
      [box, h("span", { class: "otitle" }, [o.title, o.custom ? h("span", { class: "tag mute", style: "margin-left:6px" }, ["своё"]) : null]),
       o.custom ? h("button", { type: "button", class: "odel", "aria-label": "Удалить возражение", onclick: function () {
         api("/api/objections/" + o.id, { method: "DELETE" }).then(function () { delete sel[o.id]; refresh(); }).catch(function (e) { alert(e.message); });
       } }, ["✕"]) : null,
       h("span", { class: "ostep" }, [h("button", { type: "button", "aria-label": "Меньше", onclick: function () { step(-1); } }, ["−"]), cnt, h("button", { type: "button", "aria-label": "Больше", onclick: function () { step(1); } }, ["+"])])
      ].forEach(function (n) { if (n) row.appendChild(n); });
      return row;
    }));
    var go2 = h("button", { class: "btn", type: "button" }, ["Позвонить"]);
    go2.addEventListener("click", function () { close(); startCall(c, cat, sel); });
    // Своё возражение: общее для компании, дальше доступно в настройке любого звонка.
    var ownI = h("input", { class: "inp", placeholder: "Своё возражение, например: «Нам запретили звонки»", "aria-label": "Своё возражение" });
    var ownBtn = h("button", { class: "btn ghost", type: "button", style: "white-space:nowrap" }, ["Добавить"]);
    function refresh() { api("/api/clients").then(function (d) { cat.objections = d.objections; close(); setupModal(c, cat, sel); }).catch(function (e) { alert(e.message); }); }
    ownBtn.addEventListener("click", function () {
      if (!ownI.value.trim()) return ownI.focus();
      ownBtn.disabled = true;
      jpost("/api/objections", { title: ownI.value }).then(function (d) { sel[d.objection.id] = 1; refresh(); }).catch(function (e) { alert(e.message); ownBtn.disabled = false; });
    });
    ownI.addEventListener("keydown", function (e) { if (e.key === "Enter") ownBtn.click(); });
    paintTotal();
    close = openModal("Настройка звонка", [
      h("div", { class: "pcard" }, [avatar(c, true), h("div", {}, [h("b", {}, [c.name]), h("div", { class: "sub2" }, [c.role + (c.company ? " · " + c.company : "")]), h("div", { class: "sub2" }, [c.industry])])]),
      c.description ? h("p", { class: "sub2", style: "margin:10px 0 0" }, [c.description]) : null,
      h("div", { style: "display:flex;justify-content:space-between;margin:16px 0 8px" }, [h("b", {}, ["Возражения в разговоре"]), total]),
      h("p", { class: "sub2", style: "margin:0 0 10px" }, ["Отметьте возражения, которые клиент выскажет по ходу звонка, и сколько раз. Они прозвучат в случайном порядке."]),
      grid,
      h("div", { style: "display:flex;gap:8px;margin-top:12px" }, [ownI, ownBtn]),
      h("div", { class: "row" }, [h("button", { class: "btn ghost", type: "button", onclick: function () { close(); } }, ["Отмена"]), go2])
    ]);
  }
  function newClientModal(cat, done) {
    var close, err = h("div", { class: "err", hidden: true });
    var f = {
      name: h("input", { class: "inp", placeholder: "Например: Алексей Смирнов" }),
      role: h("input", { class: "inp", placeholder: "Например: коммерческий директор" }),
      company: h("input", { class: "inp", placeholder: "Название компании" }),
      industry: h("select", { class: "inp" }, [h("option", { value: "" }, ["Отрасль"])].concat(cat.industries.map(function (x) { return h("option", { value: x }, [x]); }))),
      difficulty: h("select", { class: "inp" }, Object.keys(cat.difficulties).map(function (k) { return h("option", { value: k }, [cat.difficulties[k]]); })),
      character: h("select", { class: "inp" }, cat.characters.map(function (x) { return h("option", { value: x.id }, [x.name]); })),
      gender: h("select", { class: "inp" }, [h("option", { value: "m" }, ["Мужской"]), h("option", { value: "f" }, ["Женский"])]),
      description: h("textarea", { class: "inp", rows: "3", placeholder: "Чем занимается, что важно знать о клиенте…" })
    };
    f.difficulty.value = "medium";
    var save = h("button", { class: "btn", type: "button" }, ["Создать клиента"]);
    save.addEventListener("click", function () {
      err.hidden = true; save.disabled = true;
      var body = {}; Object.keys(f).forEach(function (k) { body[k] = f[k].value; });
      jpost("/api/clients", body).then(function () { close(); done(); })
        .catch(function (e) { err.hidden = false; err.textContent = e.message; save.disabled = false; });
    });
    function lab(t, el) { return h("label", { class: "ff" }, [h("span", { class: "lbl" }, [t]), el]); }
    close = openModal("Новый клиент", [
      h("p", {}, ["Создайте своего клиента для тренировок: конкретного человека из вашей отрасли."]), err,
      h("div", { class: "frm" }, [lab("Имя клиента *", f.name), lab("Должность *", f.role), lab("Компания", f.company), lab("Отрасль", f.industry), lab("Сложность", f.difficulty), lab("Характер", f.character), lab("Пол", f.gender)]),
      lab("Описание и контекст", f.description),
      h("div", { class: "row" }, [h("button", { class: "btn ghost", type: "button", onclick: function () { close(); } }, ["Отмена"]), save])
    ]);
    f.name.focus();
  }
  var requestedTrainerClient=null;
  function scrTrainHub(r) {
    if (!info.llm) {
      r.appendChild(h("div", { class: "card p" }, [h("b", {}, ["Тренажёр не подключён"]), h("p", { class: "sub2", style: "margin-top:6px" }, ["Не настроен ключ YandexGPT в настройках сервера."])]));
      return;
    }
    var tq = info.trainerQuota, trainerOut = tq && tq.left !== null && tq.left <= 0;
    var trainerQuotaKey = "timecode_trainer_quota_hidden_" + me.id + "_" + (tq ? tq.left : "");
    if (tq && tq.left !== null && sessionStorage.getItem(trainerQuotaKey) !== "1") {
      var quotaNotice = h("div", { class: "card p trainer-quota-notice" + (trainerOut ? " warn" : "") }, [
        h("button",{class:"trainer-close",type:"button","aria-label":"Скрыть уведомление о минутах",title:"Скрыть",onclick:function(){
          sessionStorage.setItem(trainerQuotaKey,"1"); quotaNotice.remove();
        }},["×"]),
        h("div", { class: "trainer-quota-copy" }, [trainerOut
          ? h("b", {}, [!tq.active && tq.periodEnd ? "Квота тренажёра начнётся " + new Date(tq.periodEnd).toLocaleDateString("ru-RU",{day:"numeric",month:"long"}) : tq.trial ? "Пробные минуты тренажёра закончились" : "Квота тренажёра на этот месяц закончилась"])
          : h("span", { class: "sub2" }, ["Осталось минут тренажёра: ", h("b", {}, [String(tq.left) + " из " + tq.limit])]),
        trainerOut ? h("p", { class: "sub2" }, [!tq.active && tq.periodEnd ? "Новый лимит появится в начале следующего периода." : tq.trial ? "Выберите тариф, чтобы продолжить тренировки." : "Квота обновится в следующем расчётном месяце."]) : null]),
        trainerOut && me.role === "owner" ? h("button", { class: "btn ghost sm trainer-quota-action", type: "button", onclick: function () { go("plans"); } }, ["К тарифам"]) : null
      ]);
      r.appendChild(quotaNotice);
    }
    var box = h("div", { class: "trainer-hub" }, [loading()]);
    r.appendChild(box);
    var tab = "all", q = "", ind = "", dif = "";
    function render(cat) {
      if(requestedTrainerClient){
        var target=cat.clients.find(function(c){return c.id===requestedTrainerClient;});
        requestedTrainerClient=null;
        if(target){setupModal(target,cat);}
      }
      box.innerHTML = "";
      var mine = cat.clients.filter(function (c) { return !c.builtin; });
      var tabs = h("div", { class: "chipbar" }, [["all", "Все клиенты " + cat.clients.length], ["mine", "Мои клиенты " + mine.length]].map(function (t) {
        return h("button", { type: "button", "aria-pressed": String(tab === t[0]), onclick: function () { tab = t[0]; render(cat); } }, [t[1]]);
      }));
      var search = h("input", { class: "inp", placeholder: "Поиск по имени, описанию, отрасли…", "aria-label": "Поиск", value: q });
      var indSel = h("select", { class: "inp", "aria-label": "Отрасль" }, [h("option", { value: "" }, ["Все отрасли"])].concat(cat.industries.map(function (x) { return h("option", { value: x }, [x]); })));
      var difSel = h("select", { class: "inp", "aria-label": "Сложность" }, [h("option", { value: "" }, ["Любая сложность"])].concat(Object.keys(cat.difficulties).map(function (k) { return h("option", { value: k }, [cat.difficulties[k]]); })));
      indSel.value = ind; difSel.value = dif;
      var timer;
      search.addEventListener("input", function () { q = search.value; clearTimeout(timer); timer = setTimeout(function () { renderGrid(); }, 150); });
      indSel.addEventListener("change", function () { ind = indSel.value; renderGrid(); });
      difSel.addEventListener("change", function () { dif = difSel.value; renderGrid(); });
      var grid = h("div", { class: "cgrid" });
      box.appendChild(h("div", { class: "toolbar" }, [tabs, search, indSel, difSel]));
      box.appendChild(grid);
      function renderGrid() {
        grid.innerHTML = "";
        grid.appendChild(h("button", { class: "cadd", type: "button", onclick: function () { newClientModal(cat, reload); } }, [h("span", { class: "plus" }, ["+"]), "Добавить своего клиента"]));
        var qq = q.trim().toLowerCase();
        var list = (tab === "mine" ? mine : cat.clients).filter(function (c) {
          return (!ind || c.industry === ind) && (!dif || c.difficulty === dif) &&
            (!qq || (c.name + " " + c.role + " " + c.company + " " + c.industry + " " + c.description).toLowerCase().indexOf(qq) >= 0);
        });
        list.forEach(function (c) {
          var canDel = c.builtin ? me.role !== "mgr" : (c.mine || me.role !== "mgr");
          grid.appendChild(h("div", { class: "ccard" }, [
            canDel ? h("button", { class: "trainer-close caction-remove", type: "button", "aria-label": (c.builtin?"Скрыть клиента ":"Удалить клиента ")+c.name, title:c.builtin?"Скрыть клиента":"Удалить клиента", onclick: function () {
              var q = c.builtin ? "Скрыть клиента «" + c.name + "» из каталога? Это общий типовой клиент, он пропадёт у всей компании, но вернуть его сможет только поддержка." : "Удалить клиента «" + c.name + "»?";
              if (confirm(q)) api("/api/clients/" + c.id, { method: "DELETE" }).then(reload).catch(function (e) { alert(e.message); });
            } }, ["×"]) : null,
            h("div", { class: "chead" }, [avatar(c), h("div", { style: "min-width:0" }, [
              h("div", { class: "cname" }, [c.name, c.mine ? h("span", { class: "tag good", style: "margin-left:8px" }, ["Мой"]) : null]),
              h("div", { class: "sub2" }, [c.role]), h("div", { class: "sub2" }, [c.industry])
            ])]),
            h("div", { class: "ctags" }, [h("span", { class: "tag " + DIFF_TONE[c.difficulty] }, [cat.difficulties[c.difficulty]]), c.industry ? h("span", { class: "tag mute" }, [c.industry]) : null]),
            h("div", { class: "cbtns" }, [
              h("button", { class: "btn ghost sm caction-setup", type: "button", onclick: function () { setupModal(c, cat); } }, ["Настроить"]),
              h("button", { class: "btn sm caction-call", type: "button", disabled: trainerOut, title: trainerOut ? "Пробные звонки закончились" : "", onclick: function () { startCall(c, cat, loadSel(c, cat)); } }, ["Позвонить"])
            ])
          ]));
        });
        if (!list.length) grid.appendChild(h("div", { class: "empty", style: "grid-column:1/-1" }, [tab === "mine" ? "У вас пока нет своих клиентов. Создайте первого." : "Никого не нашлось, измените фильтры."]));
      }
      renderGrid();
    }
    function reload() { api("/api/clients").then(render).catch(function (e) { fail(box, e); }); }
    reload();
  }

  /* ===================== аналитика ===================== */
  var anDays = 30, anMgr = "";
  function svg(tag, attrs, kids) {
    var e = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (var k in attrs) e.setAttribute(k, attrs[k]);
    (kids || []).forEach(function (c) { e.appendChild(typeof c === "string" ? document.createTextNode(c) : c); });
    return e;
  }
  function radarChart(items) {
    var n = items.length, S = 340, C = S / 2, R = 108;
    var root = svg("svg", { viewBox: "0 0 " + S + " " + S, class: "radar", role: "img", "aria-label": "Радар по этапам звонка" });
    function pt(i, f) { var a = -Math.PI / 2 + (2 * Math.PI * i) / n; return [C + Math.cos(a) * R * f, C + Math.sin(a) * R * f]; }
    [0.25, 0.5, 0.75, 1].forEach(function (f) {
      var pts = items.map(function (_, i) { return pt(i, f).join(","); }).join(" ");
      root.appendChild(svg("polygon", { points: pts, fill: "none", stroke: "var(--line)", "stroke-width": "1" }));
    });
    items.forEach(function (_, i) { var p = pt(i, 1); root.appendChild(svg("line", { x1: C, y1: C, x2: p[0], y2: p[1], stroke: "var(--line)" })); });
    var poly = items.map(function (x, i) { return pt(i, (x.pct || 0) / 100).join(","); }).join(" ");
    root.appendChild(svg("polygon", { points: poly, class:"radar-shape", fill: "var(--acc)", "fill-opacity": ".22", stroke: "var(--acc)", "stroke-width": "2" }));
    items.forEach(function (x, i) {
      var d = pt(i, (x.pct || 0) / 100), l = pt(i, 1.2);
      var point=svg("g",{class:"radar-point",tabindex:"0",role:"img","aria-label":x.block+": "+(x.pct==null?"нет данных":x.pct+"%")});
      point.appendChild(svg("title",{},[x.block+": "+(x.pct==null?"нет данных":x.pct+"%")]));
      point.appendChild(svg("circle",{cx:d[0],cy:d[1],r:12,fill:"transparent"}));
      point.appendChild(svg("circle",{cx:d[0],cy:d[1],r:4,fill:"var(--acc)"}));
      root.appendChild(point);
      var anchor = l[0] < C - 8 ? "end" : l[0] > C + 8 ? "start" : "middle";
      root.appendChild(svg("text", { x: l[0], y: l[1] - 2, "text-anchor": anchor, "font-size": "11.5", fill: "var(--ink2)" }, [x.block]));
      root.appendChild(svg("text", { x: l[0], y: l[1] + 12, "text-anchor": anchor, "font-size": "12.5", "font-weight": "700", fill: "var(--ink)" }, [x.pct == null ? "—" : x.pct + "%"]));
    });
    return root;
  }
  function trendChart(trend) {
    var W = 420, H = 150, P = 26, pts = trend.filter(function (t) { return t.score != null; });
    var root = svg("svg", { viewBox: "0 0 " + W + " " + H, class: "trend", role: "img", "aria-label": "Динамика среднего балла" });
    [0, 50, 100].forEach(function (v) {
      var y = H - P - (v / 100) * (H - 2 * P);
      root.appendChild(svg("line", { x1: P, x2: W - 8, y1: y, y2: y, stroke: "var(--line)" }));
      root.appendChild(svg("text", { x: 2, y: y + 4, "font-size": "10", fill: "var(--ink3)" }, [String(v)]));
    });
    var step = trend.length > 1 ? (W - P - 40) / (trend.length - 1) : 0;
    function xy(i, v) { return [P + 8 + i * step, H - P - (v / 100) * (H - 2 * P)]; }
    var line = "";
    trend.forEach(function (t, i) { if (t.score == null) return; var p = xy(i, t.score); line += (line ? "L" : "M") + p[0] + "," + p[1]; });
    if (line) root.appendChild(svg("path", { d: line, fill: "none", stroke: "var(--acc)", "stroke-width": "2.2", "stroke-linejoin": "round" }));
    trend.forEach(function (t, i) {
      var x = P + 8 + i * step;
      root.appendChild(svg("text", { x: x, y: H - 6, "text-anchor": "middle", "font-size": "10", fill: "var(--ink3)" }, [new Date(t.from).toLocaleDateString("ru", { day: "2-digit", month: "2-digit" })]));
      if (t.score != null) { var p = xy(i, t.score); root.appendChild(svg("circle", { cx: p[0], cy: p[1], r: 3.5, fill: "var(--acc)" })); }
    });
    if (!pts.length) root.appendChild(svg("text", { x: W / 2, y: H / 2, "text-anchor": "middle", "font-size": "12", fill: "var(--ink3)" }, ["нет данных за период"]));
    return root;
  }
  function barRow(label, pct, right, tone) {
    return h("div", { class: "hbar" }, [
      h("div", { class: "bar-l" }, [h("span", {}, [label]), h("b", { class: "mono" }, [right])]),
      h("div", { class: "bar-t" }, [h("span", { class: "bar-f " + (tone || ""), style: "width:" + Math.max(0, Math.min(100, pct)) + "%" })])
    ]);
  }
  function scrAnalytics(r) {
    var bar = h("div", { class: "toolbar" });
    var box = h("div", { style: "display:flex;flex-direction:column;gap:16px" }, [loading()]);
    r.appendChild(bar); r.appendChild(box);
    bar.appendChild(h("div", { class: "chipbar" }, [7, 30, 90, 0].map(function (d) {
      return h("button", { type: "button", "aria-pressed": String(d === anDays), onclick: function () { anDays = d; go("analytics"); } }, [d ? d + " дней" : "Всё время"]);
    })));
    api("/api/analytics?days=" + anDays + (anMgr ? "&manager=" + anMgr : "")).then(function (a) {
      if (me.role !== "mgr") {
        var sel = h("select", { class: "inp", "aria-label": "Менеджер", style: "max-width:260px" }, [h("option", { value: "" }, ["Вся команда"])].concat(a.managers.map(function (m) { return h("option", { value: String(m.id) }, [m.name]); })));
        sel.value = anMgr; sel.addEventListener("change", function () { anMgr = sel.value; go("analytics"); });
        bar.appendChild(sel);
      }
      box.innerHTML = "";
      if (!a.calls) { box.appendChild(h("div", { class: "empty" }, ["За этот период нет разобранных звонков. Загрузите записи на экране «Загрузить»."])); return; }
      var stats=h("div",{class:"kpis analytics-kpis"},[
        dashboardValue("Средний балл",a.avg, function(n){return n+" из 100";},a.level.name),
        dashboardValue("Разобрано звонков",a.calls,String,a.days?"за "+a.days+" дней":"за всё время"),
        a.avgDuration!=null?dashboardValue("Средняя длительность",a.avgDuration,mmss,"оптимально 4–6 мин"):kpi("Средняя длительность","—","")
      ]);
      box.appendChild(stats);
      animateDashboardValues(stats);
      box.appendChild(h("div", { class: "agrid" }, [
        h("div", { class: "card p" }, [h("b", {}, ["Разбор звонка по этапам"]), h("div", { class: "radarbox" }, [radarChart(a.radar)])]),
        h("div", { class: "card p" }, [h("b", {}, ["Воронка внутри звонка"]), h("p", { class: "sub2", style: "margin:4px 0 12px" }, ["Доля звонков, где менеджер дошёл до этапа и сделал на нём хотя бы что-то из нужного."]),
          h("div", {}, a.funnel.map(function (f) { return barRow(STAGE_LABELS[f.block] || (f.block==="Решение"?"Презентация":f.block), f.pct, f.pct + "% · " + auditPlural(f.calls,"звонок","звонка","звонков"), f.pct >= 70 ? "good" : f.pct >= 40 ? "warn" : "bad"); }))])
      ]));
      box.appendChild(weeksChart(a.trend));
      box.appendChild(h("div", { class: "agrid" }, [
        h("div", { class: "card p" }, [h("b", {}, ["Длительность звонков"]), h("div", { style: "margin-top:12px" }, a.hist.map(function (x) { return barRow(x.label, x.pct, x.pct + "%", x.label === "4–6 мин" ? "good" : ""); }))])
      ]));
      box.appendChild(h("div", { class: "card p" }, [h("b", {}, ["Что западает чаще всего"]), h("p", { class: "sub2", style: "margin:4px 0 12px" }, ["Пункты карты, которые менеджеры чаще всего не выполняют."]),
        a.weakest.length ? h("div", {}, a.weakest.map(function (w) { return barRow(w.code + " · " + w.title, w.share, w.share + "% · " + auditPlural(w.failed,"звонок","звонка","звонков") + " из " + w.seen, "bad"); })) : h("div", { class: "sub2" }, ["Пока нечего показать."])]));
    }).catch(function (e) { fail(box, e); });
  }

  /* ===================== рейтинг менеджеров ===================== */
  var rankDays = 30;
  function scrRank(r) {
    var box = h("div", { style: "display:flex;flex-direction:column;gap:16px" }, [loading()]);
    var bar = h("div", { class: "chipbar", style: "align-self:flex-start" }, [7, 30, 90, 0].map(function (d) {
      return h("button", { type: "button", "aria-pressed": String(d === rankDays), onclick: function () { rankDays = d; go("rank"); } }, [d ? d + " дней" : "Всё время"]);
    }));
    r.appendChild(bar);
    r.appendChild(box);
    api("/api/ranking?days=" + rankDays).then(function (d) {
      box.innerHTML = "";
      var mine = d.meId ? d.list.filter(function (x) { return x.id === d.meId; })[0] : null;
      if (mine) {
        box.appendChild(h("div", { class: "card p" }, [
          h("div", { class: "sub2" }, ["Ваше место за " + (d.days ? d.days + " дней" : "всё время")]),
          h("div", { style: "display:flex;align-items:baseline;gap:14px;flex-wrap:wrap;margin-top:6px" }, [
            h("span", { style: "font-family:var(--serif);font-size:52px;font-weight:600;line-height:1" }, [mine.place ? String(mine.place) : "—"]),
            h("span", { class: "sub2" }, [mine.place ? "из " + d.ranked + " менеджеров" : "пока нет оценённых звонков за период"]),
            h("span", { class: "tag " + levelTone(mine.level.key) }, [mine.level.name]),
            mine.avg != null ? h("span", { class: "mono" }, ["средний балл " + mine.avg]) : null,
            mine.delta ? h("span", { class: "mono", style: "color:var(--" + (mine.delta > 0 ? "good" : "bad") + ")" }, [(mine.delta > 0 ? "+" : "") + mine.delta + " к прошлому периоду"]) : null
          ]),
          mine.place > 1 ? h("p", { class: "sub2", style: "margin:10px 0 0" }, ["До места выше — " + Math.max(1, (d.list.filter(function (x) { return x.place === mine.place - 1; })[0].avg || 0) - mine.avg) + " балл(а). Загружайте звонки и тренируйтесь, чтобы подняться."]) : null
        ]));
      }
      if (!d.list.length) { box.appendChild(h("div", { class: "empty" }, ["В компании пока нет менеджеров. Добавьте их на экране «Команда»."])); return; }
      box.appendChild(h("div", { class: "card" }, [h("div", { class: "tw" }, [h("table", { style: "min-width:560px" }, [
        h("thead", {}, [h("tr", {}, ["Место", "Менеджер", "Уровень", "Балл", "Динамика", "Звонков", "Тренировок"].map(function (t) { return h("th", {}, [t]); }))]),
        h("tbody", {}, d.list.map(function (x) {
          var me2 = x.id === d.meId;
          return h("tr", { style: "cursor:default" + (me2 ? ";background:var(--acc-soft)" : "") }, [
            h("td", { class: "mono", title: x.place ? "" : "За выбранный период нет оценённых завершённых разговоров с ЛПР" }, [x.place ? String(x.place) : "—"]),
            h("td", {}, [x.name + (me2 ? " (вы)" : "")]),
            h("td", {}, [h("span", { class: "tag " + levelTone(x.level.key) }, [x.level.name])]),
            h("td", { class: "mono" }, [x.avg != null ? String(x.avg) : "—"]),
            h("td", { class: "mono", style: x.delta ? "color:var(--" + (x.delta > 0 ? "good" : "bad") + ")" : "" }, [x.delta ? (x.delta > 0 ? "+" : "") + x.delta : "—"]),
            h("td", { class: "mono" }, [String(x.calls)]),
            h("td", { class: "mono" }, [String(x.trainings)])
          ]);
        }))
      ])])]));
    }).catch(function (e) { fail(box, e); });
  }
  function levelTone(k) { return k === "expert" || k === "pro" ? "good" : k === "grow" ? "warn" : k === "new" ? "bad" : ""; }

  /* ===================== команда ===================== */
  function askModal(title, text, yes, onYes) {
    var close, go2 = h("button", { class: "btn", type: "button" }, [yes]);
    go2.addEventListener("click", function () { close(); onYes(); });
    close = openModal(title, [h("p", {}, [text]), h("div", { class: "row" }, [h("button", { class: "btn ghost", type: "button", onclick: function () { close(); } }, ["Отмена"]), go2])]);
  }
  function supervisorSavedModal(employee, supervisor){
    var close, confirm=h("button",{class:"btn",type:"button"},["Понятно"]);
    confirm.addEventListener("click",function(){close();});
    close=openModal("Руководитель сохранён",[
      h("p",{},[supervisor?"Для сотрудника «"+employee+"» назначен руководитель «"+supervisor+"». Поручения по проблемам можно передавать этому руководителю.":"У сотрудника «"+employee+"» снято назначение руководителя."]),
      h("div",{class:"row"},[confirm])
    ]);
    confirm.focus();
  }
  var teamCacheUserId = null, teamCacheData = null, teamCacheSignature = null;
  function scrTeam(r) {
    var cachedTeam = teamCacheUserId === me.id ? teamCacheData : null;
    var box = h("div", {}, cachedTeam ? [] : [loading()]);
    var msg = h("div", { hidden: true });
    function note(ok, t) { msg.hidden = false; msg.className = ok ? "ok-msg" : "err"; msg.textContent = t; }
    function act(path, body, method, okText) {
      return jpost(path, body || {}, method || "POST").then(function () { note(true, okText); load(); }).catch(function (e) { note(false, e.message); load(); });
    }
    function load() {
      api("/api/users").then(function (d) {
        var signature = JSON.stringify(d);
        var unchanged = teamCacheUserId === me.id && signature === teamCacheSignature;
        teamCacheUserId = me.id; teamCacheData = d; teamCacheSignature = signature; cachedTeam = d;
        if (unchanged && box.childElementCount) return;
        render(d);
      }).catch(function (e) {
        if (cachedTeam) note(false, "Не удалось обновить список команды. " + e.message);
        else fail(box, e);
      });
    }
    function render(d) {
        box.replaceChildren();
        var rows = d.users.map(function (u) {
          var self = u.id === me.id;
          var canManage = !self && u.role !== "owner" && (me.role === "owner" || (me.role === "rop" && u.role === "mgr"));
          var canDemoteOwner = !self && me.role === "owner" && u.role === "owner";
          var roleCell;
          if (me.role === "owner" && canManage) {
            var sel = h("select", { class: "inp", style: "padding:6px 8px;width:auto", "aria-label": "Роль " + u.name }, [h("option", { value: "rop" }, ["Руководитель"]), h("option", { value: "mgr" }, ["Менеджер"])]);
            sel.value = u.role;
            sel.addEventListener("change", function () { act("/api/users/" + u.id + "/role", { role: sel.value }, "POST", "Роль изменена"); });
            roleCell = sel;
          } else roleCell = ROLE_NAME[u.role];
          var supervisorCell = "—";
          if(u.role==="mgr"){
            var supervisors=d.users.filter(function(x){return x.role==="rop"&&x.active;});
            var supervisor=supervisors.find(function(x){return x.id===u.supervisor_id;});
            supervisorCell=supervisor?supervisor.name:"Не назначен";
            if(me.role==="owner"){
              var supervisorSelect=h("select",{class:"inp","aria-label":"Руководитель: "+u.name},[
                h("option",{value:""},["Не назначен"]),...supervisors.map(function(x){return h("option",{value:x.id},[x.name]);})
              ]);
              supervisorSelect.value=supervisor?String(supervisor.id):"";
              supervisorSelect.addEventListener("change",function(){
                supervisorSelect.disabled=true;
                var selected=supervisors.find(function(x){return String(x.id)===supervisorSelect.value;});
                jpost("/api/users/"+u.id+"/supervisor",{supervisorId:supervisorSelect.value?Number(supervisorSelect.value):null})
                  .then(function(){load();supervisorSavedModal(u.name,selected?selected.name:null);})
                  .catch(function(e){supervisorSelect.disabled=false;supervisorSelect.value=supervisor?String(supervisor.id):"";note(false,e.message);});
              });
              supervisorCell=supervisorSelect;
            }
          }
          var acts = [];
          if (canDemoteOwner) {
            acts.push(h("button", { class: "btn ghost sm", type: "button", onclick: function () {
              askModal("Вернуть в руководители?", u.name + " потеряет доступ владельца и войдёт заново как руководитель. Ваш доступ владельца сохранится.", "Вернуть в руководители", function () {
                act("/api/users/" + u.id + "/role", { role: "rop" }, "POST", "Совладелец теперь руководитель");
              });
            } }, ["Сделать руководителем"]));
          }
          if (canManage) {
            if (u.active) acts.push(h("button", { class: "btn ghost sm", type: "button", onclick: function () {
              askModal("Отправить ссылку для входа?", "На " + u.email + " придёт одноразовая ссылка. Она действует 30 минут и сразу откроет кабинет сотрудника.", "Отправить ссылку", function () {
                jpost("/api/users/" + u.id + "/login-link", {}).then(function () { note(true, "Одноразовая ссылка отправлена на " + u.email); }).catch(function (e) { note(false, e.message); });
              });
            } }, ["Отправить вход"]));
            acts.push(h("button", { class: "btn ghost sm", type: "button", onclick: function () {
              var input = h("input", { class: "inp", value: u.name, "aria-label": "Имя сотрудника" });
              var error = h("div", { class: "err", hidden: true });
              var close, save = h("button", { class: "btn", type: "button", onclick: function () {
                save.disabled = true;
                jpost("/api/users/" + u.id + "/name", { name: input.value }).then(function () { close(); note(true, "Имя сотрудника изменено"); load(); }).catch(function (e) { save.disabled = false; error.hidden = false; error.textContent = e.message; });
              } }, ["Сохранить"]);
              close = openModal("Имя сотрудника", [input, error, h("div", { class: "row" }, [h("button", { class: "btn ghost", type: "button", onclick: function () { close(); } }, ["Отмена"]), save])]);
            } }, ["Изменить имя"]));
            acts.push(h("button", { class: "btn ghost sm", type: "button", onclick: function () {
              if (u.active) askModal("Отключить сотрудника?", u.name + " сразу потеряет доступ к кабинету. Его звонки и оценки сохранятся, отключение можно отменить.", "Отключить", function () { act("/api/users/" + u.id + "/active", { active: false }, "POST", "Сотрудник отключён"); });
              else act("/api/users/" + u.id + "/active", { active: true }, "POST", "Доступ возвращён");
            } }, [u.active ? "Отключить" : "Включить"]));
            acts.push(h("button", { class: "btn ghost sm", type: "button", onclick: function () {
              askModal("Удалить сотрудника навсегда?", "Почта " + u.email + " освободится, его тренировки удалятся, звонки останутся в компании без менеджера. Это нельзя отменить.", "Удалить", function () { act("/api/users/" + u.id, null, "DELETE", "Сотрудник удалён"); });
            } }, ["Удалить"]));
          }
          return h("tr", { style: "cursor:default" + (u.active ? "" : ";opacity:.6") }, [
            h("td", {}, [u.name + (self ? " (вы)" : "")]), h("td", {}, [u.email]), h("td", {}, [roleCell]),h("td",{},[supervisorCell]),
            h("td", {}, [h("span", { class: "tag " + (u.active ? "good" : "mute") }, [u.active ? "Активен" : "Отключён"])]),
            h("td", { style: "white-space:nowrap" }, acts)
          ]);
        });
        box.appendChild(h("div", { class: "card" }, [h("div", { class: "tw" }, [h("table", { style: "min-width:640px" }, [
          h("thead", {}, [h("tr", {}, ["Имя", "Почта", "Роль", "Руководитель", "Доступ", ""].map(function (t) { return h("th", {}, [t]); }))]),
          h("tbody", {}, rows)
        ])])]));
        var crmEmployees=d.crmEmployees||[];
        {
          var crmCards=crmEmployees.map(function(employee){
            var select=h("select",{class:"inp crm-employee-select"},[h("option",{value:""},["Связать с менеджером…"])].concat(d.users.filter(function(x){return x.role==="mgr"&&x.active}).map(function(x){return h("option",{value:String(x.id)},[x.name]);})));
            if(employee.managerId)select.value=String(employee.managerId);
            var linkButton=h("button",{class:"btn ghost sm",type:"button",onclick:function(){
              if(!select.value)return note(false,"Выберите менеджера Таймкода");
              linkButton.disabled=true;
              jpost("/api/integrations/crm-managers",{source:employee.source,employeeId:employee.employeeId,managerId:Number(select.value)}).then(function(){note(true,"Сотрудник CRM связан с менеджером");load();}).catch(function(e){note(false,e.message);linkButton.disabled=false;});
            }},[employee.managerId?"Изменить связь":"Связать"]);
            var createCabinet=h("button",{class:"btn ghost sm",type:"button",onclick:function(){
              f.name.value=employee.name===employee.employeeId?"":employee.name;f.role.value="mgr";updateAddForm();
              nameWrap.scrollIntoView({behavior:"smooth",block:"center"});f.email.focus();
              note(true,"Укажите почту и временный пароль в форме ниже, затем свяжите созданный кабинет с CRM-ID.");
            }},["Создать кабинет"]);
            return h("div",{class:"crm-employee-row"},[
              h("div",{class:"crm-employee-info"},[h("b",{},[employee.name]),h("div",{class:"sub2"},[employee.source+" · ID "+employee.employeeId+" · "+employee.calls+" звонков"])]),
              h("div",{class:"crm-employee-actions"},[employee.managerId?h("span",{class:"tag good"},["В команде: "+employee.managerName]):h("span",{class:"tag mute"},["Кабинет не создан"]),select,linkButton,createCabinet])
            ]);
          });
          var crmTeamSection=h("div",{class:"card p",id:"team-crm-employees",tabindex:"-1"},[
            h("b",{style:"font-size:16px"},["Сотрудники из CRM"]),
            h("p",{class:"sub2",style:"margin:6px 0 10px"},["Для импорта и разбора звонков кабинет Таймкода не обязателен. Свяжите CRM-ID с аккаунтом менеджера, чтобы звонки и личная статистика попали в его профиль. Если сотруднику нужен собственный вход, создайте кабинет и затем свяжите его здесь."])
          ].concat(crmCards.length?crmCards:[h("p",{class:"sub2"},["Сотрудники CRM появятся после получения звонков из интеграции."])]));
          box.appendChild(crmTeamSection);
          if(state.focusCrmTeam){
            state.focusCrmTeam=false;
            crmTeamSection.scrollIntoView({behavior:"smooth",block:"start"});
            crmTeamSection.focus({preventScroll:true});
          }
        }
        if (me.role === "rop" && d.founderInvites && d.founderInvites.length) {
          box.appendChild(h("div", { class: "card p" }, [
            h("b", { style: "font-size:15px" }, ["Ожидает подтверждения основателя"]),
            h("p", { class: "sub2", style: "margin:6px 0 0" }, [d.founderInvites.map(function (invite) { return invite.email + " · ссылка действует до " + new Date(invite.expires).toLocaleString("ru-RU", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }); }).join("; ")])
          ]));
        }
    }
    var f = {
      name: h("input", { class: "inp", placeholder: "Имя сотрудника" }),
      email: h("input", { class: "inp", type: "email", placeholder: "Почта для входа" }),
      pass: h("input", { class: "inp", type: "password", placeholder: "Пароль для входа, не короче 8 символов", autocomplete: "new-password" }),
      role: h("select", { class: "inp", "aria-label": "Роль сотрудника" }, [h("option", { value: "mgr" }, ["Менеджер"]), h("option", { value: "rop" }, ["Руководитель"])] .concat(me.role === "rop" ? [h("option", { value: "owner" }, ["Основатель"])] : []))
    };
    var nameWrap = h("div", {}, [f.name]);
    var passWrap = h("div", {}, [f.pass]);
    var add = h("button", { class: "btn", type: "button" }, ["Добавить"]);
    function updateAddForm() {
      var founder = me.role === "rop" && f.role.value === "owner";
      nameWrap.hidden = founder;
      passWrap.hidden = founder;
      f.name.placeholder = founder ? "Основатель задаст имя сам по ссылке" : "Имя сотрудника";
      add.textContent = founder ? "Пригласить основателя" : "Добавить сотрудника";
    }
    f.role.addEventListener("change", updateAddForm);
    add.addEventListener("click", function () {
      var staffName = f.name.value.trim(), staffEmail = f.email.value.trim(), staffRole = f.role.value;
      if (staffRole === "owner" && me.role === "rop") {
        if (!staffEmail) return note(false, "Укажите почту основателя");
        askModal("Пригласить основателя?", "На " + staffEmail + " придёт одноразовая ссылка на 48 часов. Основатель сам укажет имя, задаст пароль и получит права владельца компании.", "Отправить приглашение", function () {
          add.disabled = true;
          jpost("/api/founder/invite", { email: staffEmail }).then(function () {
            note(true, "Приглашение основателя отправлено на " + staffEmail + ". После создания кабинета он появится в команде.");
            f.email.value = "";
          }).catch(function (e) { note(false, e.message); }).finally(function () { add.disabled = false; });
        });
        return;
      }
      if (!staffName || !staffEmail || !f.pass.value) return note(false, "Заполните имя, почту и пароль сотрудника");
      askModal("Создать аккаунт и отправить вход?", "Сотруднику " + dativeFirstName(staffName) + " («" + staffEmail + "») придёт одноразовая ссылка на вход, действующая 30 минут. Пароль останется тем, который вы задали, и в письме отправлен не будет.", "Создать и отправить", function () {
        add.disabled = true;
        jpost("/api/users", { name: staffName, email: staffEmail, role: staffRole, password: f.pass.value }).then(function (data) {
          if (data.mailed) note(true, "Аккаунт создан. Ссылка для входа отправлена на " + staffEmail + ". Пароль сообщите сотруднику отдельно.");
          else note(false, "Аккаунт создан, но письмо не отправлено. Проверьте почтовую настройку и нажмите «Отправить вход» в строке сотрудника.");
          f.name.value = f.email.value = f.pass.value = ""; load();
        }).catch(function (e) { note(false, e.message); }).finally(function () { add.disabled = false; });
      });
    });
    r.appendChild(msg);
    r.appendChild(box);
    if (me.role === "owner") {
      var ownerEmail = h("input", { class: "inp", type: "email", placeholder: "Почта будущего совладельца" });
      var transfer = h("button", { class: "btn", type: "button" }, ["Пригласить совладельца"]);
      transfer.addEventListener("click", function () {
        var email = ownerEmail.value.trim();
        if (!email) return note(false, "Укажите почту будущего совладельца");
        askModal("Пригласить совладельца?", "На эту почту придёт ссылка на 48 часов. Если у человека ещё нет кабинета, он укажет имя и задаст пароль сам. Если его аккаунт уже есть в вашей компании, он введёт свой пароль. После подтверждения у вас обоих останется доступ владельца.", "Отправить приглашение", function () {
          transfer.disabled = true;
          jpost("/api/ownership/transfer", { email: email }).then(function (data) {
            ownerEmail.value = "";
            note(true, data.mode === "existing" ? "Приглашение отправлено. Адресат подтвердит его паролем от своего кабинета." : "Приглашение отправлено. Адресат создаст кабинет и задаст пароль по ссылке из письма.");
            transfer.disabled = false;
          }).catch(function (e) { transfer.disabled = false; note(false, e.message); });
        });
      });
      r.appendChild(h("div", { class: "card p" }, [h("b", { style: "font-size:15px" }, ["Пригласить совладельца"]), h("p", { class: "sub2", style: "margin:6px 0 10px" }, ["Укажите почту — приглашённый получит ссылку, создаст кабинет или подтвердит доступ к существующему и станет совладельцем. Ваш доступ владельца сохранится."]), h("div", { class: "fields" }, [ownerEmail]), transfer]));
    }
    r.appendChild(h("div", { class: "card p" }, [
      h("b", { style: "font-size:15px" }, ["Добавить сотрудника"]), h("div", { style: "height:10px" }),
      h("div", { class: "fields" }, [f.role, nameWrap, f.email, passWrap]), add
    ]));
    updateAddForm();
    if (cachedTeam) render(cachedTeam);
    load();
  }

  /* ===================== настройки ===================== */
  function scrSettings(r) {
    var isOwner = me.role === "owner";
    var isMgr = me.role === "mgr";
    // Профиль
    var pmsg = h("div", { hidden: true });
    var nameI = h("input", { class: "inp", value: me.name, placeholder: "Ваше имя", "aria-label": "Ваше имя" });
    var fields = [nameI];
    var compI, prodI, checkI;
    if (!isMgr) {
      compI = h("input", { class: "inp", value: info.company, placeholder: "Название компании", "aria-label": "Название компании", disabled: !isOwner });
      prodI = h("textarea", { class: "inp", rows: "3", placeholder: "Например: бухгалтерские услуги для малого бизнеса", "aria-label": "Что продаёт ваша компания", disabled: !isOwner });
      prodI.value = info.product || "";
      checkI = h("input", { class: "inp", type: "number", min: "0", step: "100", placeholder: "Например: 45000", "aria-label": "Средний чек, рублей", disabled: !isOwner });
      checkI.value = info.avgCheck || "";
      fields.push(compI, h("label", { class: "ff" }, [h("span", { class: "lbl" }, ["Что вы продаёте: клиенты в тренажёре отвечают именно на это предложение"]), prodI]), h("label", { class: "ff" }, [h("span", { class: "lbl" }, ["Средний чек, ₽: по нему считаем, сколько денег уходит в потерянных разговорах"]), checkI]));
    }
    var psave = h("button", { class: "btn", type: "button" }, ["Сохранить"]);
    psave.addEventListener("click", function () {
      var body = { name: nameI.value }; if (isOwner) { body.company = compI.value; body.product = prodI.value; body.avgCheck = Number(checkI.value) || 0; }
      psave.disabled = true;
      jpost("/api/settings", body).then(function () {
        me.name = nameI.value.trim(); if (isOwner) { info.company = compI.value.trim(); info.product = prodI.value.trim(); info.avgCheck = Number(checkI.value) || 0; }
        $("#acctName").textContent = me.name; $("#acctRole").textContent = ROLE_NAME[me.role] + " · " + info.company;
        pmsg.hidden = false; pmsg.className = "ok-msg"; pmsg.textContent = "Сохранено";
      }).catch(function (e) { pmsg.hidden = false; pmsg.className = "err"; pmsg.textContent = e.message; })
        .then(function () { psave.disabled = false; });
    });
    r.appendChild(h("div", { class: "card p" }, [
      h("b", { style: "font-size:15px" }, ["Профиль"]),
      h("p", { class: "sub2", style: "margin:6px 0 10px" }, [ROLE_NAME[me.role] + (isMgr ? "" : (" · вход по почте " + me.email))]),
      pmsg, h("div", { class: "fields" }, fields), psave
    ]));

    if (!isMgr) {
      r.appendChild(pwCard());
      r.appendChild(h("div", { class: "card p" }, [
        h("b", { style: "font-size:15px" }, ["Если забыли пароль"]),
        h("p", { class: "sub2", style: "margin:6px 0 0" }, ["На экране входа нажмите «Забыли пароль?» — ссылка для смены пароля придёт на почту аккаунта и будет действовать 30 минут."])
      ]));
    }
    if (isOwner) {
      var tgBox=h("div",{class:"card p"},[loading()]);
      var pendingTelegramUrl="";
      r.appendChild(tgBox);
      function loadTelegram(checked) {
        api("/api/settings/telegram").then(function(d) {
          var msg=h("p",{class:"sub2",role:"status"});
          function failed(e) { msg.className="err"; msg.textContent=e.message; }
          var nodes=[h("b",{style:"font-size:15px"},["Уведомления в Telegram"]),
            h("p",{class:"sub2"},["Выберите события, которые хотите получать."])];
          if (!d.available.length) {
            nodes.push(h("p",{class:"sub2"},["Доступно на платном тарифе."]));
          } else if (!d.configured) {
            nodes.push(h("p",{class:"sub2"},["Telegram временно недоступен."]));
          } else if (!d.connected) {
            var connect=h("button",{class:"btn",type:"button"},["Подключить Telegram"]);
            connect.onclick=function(){
              connect.disabled=true;
              jpost("/api/settings/telegram/connect",{}).then(function(x){
                pendingTelegramUrl=x.url;
                var link=h("a",{class:"btn",href:x.url,target:"_blank",rel:"noopener"},["Открыть бота и нажать Старт"]);
                msg.className="sub2"; msg.replaceChildren(link);
                var check=h("button",{class:"btn ghost sm",type:"button"},["Проверить подключение"]);
                check.onclick=function(){loadTelegram(true);}; msg.appendChild(check);
                if (checked) msg.appendChild(h("span",{class:"sub2"},[" Пока не подключено. Нажмите «Старт» в боте и повторите проверку через минуту."]));
              }).catch(failed).finally(function(){connect.disabled=false;});
            };
            nodes.push(connect);
            if (checked) {
              msg.className="sub2";
              msg.textContent="Подключение пока не подтверждено. После «Старт» подождите до минуты и проверьте снова. ";
              if (pendingTelegramUrl) msg.appendChild(h("a",{href:pendingTelegramUrl,target:"_blank",rel:"noopener"},["Открыть бота"]));
              var retry=h("button",{class:"btn ghost sm",type:"button"},["Проверить подключение"]);
              retry.onclick=function(){loadTelegram(true);}; nodes.push(retry);
            }
          } else {
            nodes.push(h("p",{class:"sub2"},["Чат подключён"]));
            var checks=[];
            d.available.forEach(function(t){
              var input=h("input",{type:"checkbox"}); input.checked=d.types.indexOf(t)!==-1;
              checks.push({type:t,input:input});
              nodes.push(h("label",{class:"chk"},[input,h("span",{},[d.labels[t]])]));
            });
            var save=h("button",{class:"btn",type:"button"},["Сохранить уведомления"]);
            save.onclick=function(){
              jpost("/api/settings/telegram/types",{types:checks.filter(function(x){return x.input.checked;}).map(function(x){return x.type;})})
                .then(function(){msg.textContent="";showSuccessToast("Настройки уведомлений сохранены");}).catch(failed);
            };
            var off=h("button",{class:"btn ghost sm",type:"button"},["Отключить"]);
            off.onclick=function(){jpost("/api/settings/telegram/disconnect",{}).then(loadTelegram).catch(failed);};
            nodes.push(save,off);
          }
          nodes.push(msg); tgBox.replaceChildren.apply(tgBox,nodes);
        }).catch(function(e){tgBox.replaceChildren(h("p",{class:"err"},[e.message]));});
      }
      loadTelegram();
    }
  }
  function showRecover() {
    var box = $("#auth"); box.hidden = false; box.innerHTML = "";
    var err = h("div", { class: "err", hidden: true });
    var email = h("input", { class: "inp", name: "email", "aria-label": "Почта", type: "email", placeholder: "Почта", autocomplete: "username" });
    var go2 = h("button", { class: "btn", type: "button" }, ["Отправить ссылку для сброса"]);
    go2.addEventListener("click", function () {
      err.hidden = true;
      if (!email.value.trim()) { err.hidden = false; err.textContent = "Введите почту от аккаунта"; email.focus(); return; }
      go2.disabled = true;
      jpost("/api/auth/password-reset/request", { email: email.value })
        .then(function (d) { err.hidden = false; err.className = "ok-msg"; err.textContent = d.message; go2.remove(); })
        .catch(function (e) { err.hidden = false; err.textContent = e.message; go2.disabled = false; });
    });
    box.appendChild(h("div", { class: "auth-box" }, [
      h("div", { class: "brand" }, [h("span", { class: "logo", html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path pathLength="1" d="M3 12h3"/><path pathLength="1" d="M6 12 8.5 5"/><path pathLength="1" d="M8.5 5 12.5 19"/><path pathLength="1" d="M12.5 19 15 10"/><path pathLength="1" d="M15 10l1.8 4"/><path pathLength="1" d="M16.8 14H21"/></svg>' }), h("span", {}, [h("b", {}, ["Таймкод"])])]),
      h("h1", {}, ["Восстановление доступа"]),
      h("p", { class: "sub" }, ["Укажите почту аккаунта. Мы отправим одноразовую ссылку, чтобы задать новый пароль. Она действует 30 минут."]),
      err, h("div", { class: "fields" }, [email]), go2,
      h("div", { class: "switch" }, [h("button", { type: "button", onclick: function () { showAuth("login"); } }, ["← Назад ко входу"])])
    ]));
    email.focus();
  }

  /* ===================== интеграции ===================== */
  function scrIntegr(r) {
    var box = h("div", { style: "display:flex;flex-direction:column;gap:16px" }, [loading()]);
    r.appendChild(box);
    api("/api/integrations").then(function (d) {
      box.innerHTML = "";
      var crmConnections = (d.crmConnections && d.crmConnections.connections) || {};
      var bitrix = crmConnections.bitrix24 || { connected: false };
      var bitrixOAuth = (d.crmConnections && d.crmConnections.bitrixOAuth) || { configured: false, callbackUrl: "" };
      var mango = crmConnections.mango || { connected: false, callbackUrl: "" };
      var sipuni = crmConnections.sipuni || { connected: false, lastSync: null, lastError: null };
      var uis = crmConnections.uis || { connected: false, lastSync: null, lastError: null, brand: "uis" };
      var zadarma = crmConnections.zadarma || { connected: false, lastSync: null, lastError: null };
      var crm = d.crm || { links: [], unknown: [] }, managers = d.managers || [];
      var crmPanelNodes = {}, crmChoiceNodes = {};
      var crmPanel = h("div", { class: "crm-panel" });
      var crmChoiceGrid = h("div", { class: "crm-choice-grid" });
      var crmChoices = [
        { id:"bitrix24", mark:"Б24", name:"Битрикс24", desc:"Вход через Bitrix24 · импорт звонков", ready:!!bitrix.connected },
        { id:"mango", mark:"MANGO", name:"Mango Office", desc:"IP-телефония · события о записи", ready:!!mango.connected },
        { id:"amocrm", mark:"amo", name:"amoCRM", desc:"Приём записей через API-коннектор", apiKey:true, ready:(d.keys || []).some(function (k) { return /amocrm/i.test(k.name); }) },
        { id:"onecrm", mark:"1C", name:"1С:CRM", desc:"Приём записей через API-коннектор", apiKey:true, ready:(d.keys || []).some(function (k) { return /1с:crm|1c:crm/i.test(k.name); }) },
        { id:"retailcrm", mark:"retail", name:"RetailCRM", desc:"Приём записей через API-коннектор", apiKey:true, ready:(d.keys || []).some(function (k) { return /retailcrm/i.test(k.name); }) },
        { id:"megaplan", mark:"М", name:"Мегаплан", desc:"Приём записей через API-коннектор", apiKey:true, ready:(d.keys || []).some(function (k) { return /мегаплан|megaplan/i.test(k.name); }) }
      ];
      crmChoices.splice(2, 0, { id:"sipuni", mark:"S", name:"SIPuni", desc:"IP-телефония · импорт записей через API", ready:!!sipuni.connected });
      crmChoices.splice(3, 0, { id:"uis", mark:"UIS", name:"UIS / CoMagic", desc:"IP-телефония · импорт записей через API", ready:!!((crmConnections.uis || {}).connected) });
      crmChoices.splice(4, 0, { id:"zadarma", mark:"Z", name:"Zadarma", desc:"IP-телефония · импорт записей через API", ready:!!((crmConnections.zadarma || {}).connected) });
      var activeCrm = bitrix.connected ? "bitrix24" : mango.connected ? "mango" : sipuni.connected ? "sipuni" : uis.connected ? "uis" : zadarma.connected ? "zadarma" : "";
      function selectCrm(id) {
        activeCrm = id;
        crmPanel.hidden = !id;
        Object.keys(crmChoiceNodes).forEach(function (key) { crmChoiceNodes[key].setAttribute("aria-pressed", String(!!id && key === id)); });
        Object.keys(crmPanelNodes).forEach(function (key) { crmPanelNodes[key].hidden = !id || key !== id; });
      }
      crmChoices.forEach(function (choice) {
        var state = choice.apiKey ? (choice.ready ? "Ключ выдан" : "API-коннектор") : choice.ready ? "Подключено" : "Настроить";
        var tile = h("button", { class:"crm-choice", type:"button", "aria-pressed":String(activeCrm === choice.id), onclick:function () { selectCrm(activeCrm===choice.id?"":choice.id); } }, [
          crmLogo(choice.id),
          h("span", { class:"crm-choice-copy" }, [h("b", {}, [choice.name]), h("span", { class:"sub2" }, [choice.desc])]),
          h("span", { class:"crm-choice-state" }, [state])
        ]);
        crmChoiceNodes[choice.id] = tile;
        crmChoiceGrid.appendChild(tile);
      });
      var integrationShell=h("div", { class:"card p crm-integrations" }, [
        h("b", { style:"font-size:17px" }, ["Подключите CRM или телефонию"]),
        h("p", { class:"sub2", style:"margin:5px 0 16px" }, ["Выберите систему — откроются подходящие настройки подключения."]),
        crmChoiceGrid,
        crmPanel
      ]);
      integrationShell.addEventListener("click",function(e){if(e.target===integrationShell||e.target===crmChoiceGrid)selectCrm("");});
      box.appendChild(integrationShell);
      crmPanel.hidden = !activeCrm;
      var advancedBody = h("div", { class:"crm-advanced-body" });

      /* --- API-ключи --- */
      var keyMsg = h("div", { hidden: true });
      var keyList = h("div", { style: "display:flex;flex-direction:column;gap:6px" });
      function renderKeys(keys) {
        keyList.innerHTML = "";
        if (!keys || !keys.length) { keyList.appendChild(h("p", { class: "sub2", style: "margin:0" }, ["Ключей пока нет."])); return; }
        keys.forEach(function (k) {
          var del = h("button", { class: "btn-link danger", type: "button" }, ["отозвать"]);
          del.addEventListener("click", function () {
            if (!confirm("Отозвать ключ «" + k.name + "»? CRM-интеграции с ним перестанут работать.")) return;
            jdel("/api/integrations/keys/" + k.id).then(function () { return api("/api/integrations"); }).then(function (d2) { renderKeys(d2.keys); }).catch(function (e) { alert(e.message); });
          });
          keyList.appendChild(h("div", { class: "row-flex", style: "gap:8px;align-items:center" }, [
            h("code", { class: "mono" }, [k.prefix + "…"]),
            h("span", { style: "flex:1" }, [k.name]),
            h("span", { class: "sub2" }, [k.last_used ? ("последнее использование: " + when(k.last_used)) : "не использовался"]),
            del
          ]));
        });
      }
      renderKeys(d.keys);
      var keyName = h("input", { class: "inp", type: "text", placeholder: "Название ключа, например «amoCRM»", maxlength: "60", style: "flex:1" });
      var addBtn = h("button", { class: "btn", type: "button" }, ["Создать ключ"]);
      addBtn.addEventListener("click", function () {
        var name = keyName.value.trim();
        if (!name) { keyMsg.hidden = false; keyMsg.className = "err"; keyMsg.textContent = "Введите название"; return; }
        addBtn.disabled = true;
        jpost("/api/integrations/keys", { name: name }).then(function (r2) {
          keyMsg.hidden = false; keyMsg.className = "ok-msg";
          keyMsg.textContent = "Ключ создан — скопируйте, он больше не покажется: " + r2.key;
          keyName.value = "";
          return api("/api/integrations");
        }).then(function (d2) { renderKeys(d2.keys); }).catch(function (e) { keyMsg.hidden = false; keyMsg.className = "err"; keyMsg.textContent = e.message; }).then(function () { addBtn.disabled = false; });
      });
      advancedBody.appendChild(h("div", { class: "crm-subsection" }, [
        h("b", { style: "font-size:15px" }, ["API-ключи"]),
        h("p", { class: "sub2", style: "margin:6px 0 12px" }, ["Ключ даёт телефонии или интегратору доступ к загрузке звонков. Полный ключ показывается только при создании."]),
        keyList,
        h("div", { style: "height:10px" }),
        keyMsg,
        h("div", { class: "row-flex", style: "gap:8px" }, [keyName, addBtn]),
        h("p", { class: "sub2", style: "margin:12px 0 0" }, ["Базовый URL: ", h("code", { class: "mono" }, [d.base])])
      ]));

      /* --- Подключение Bitrix24 через OAuth + импорт записей --- */
      var bitrixMsg = h("div", { hidden: true });
      if (crmOAuthReturn) {
        bitrixMsg.hidden = false;
        bitrixMsg.className = crmOAuthReturn === "connected" ? "ok-msg" : "err";
        bitrixMsg.textContent = crmOAuthReturn === "connected" ? "Bitrix24 подключён. Новые записи будут проверяться автоматически каждые три минуты." : "Не удалось завершить подключение Bitrix24. Проверьте права приложения и попробуйте ещё раз.";
        crmOAuthReturn = null;
      }
      var bitrixPortal = h("input", { class: "inp", type: "text", value: bitrix.portal || "", placeholder: "Адрес портала, например company.bitrix24.ru", autocomplete: "url", style: "width:100%;margin:8px 0" });
      var bitrixConnect = h("button", { class: "btn", type: "button" }, [bitrix.connected ? "Переподключить через Bitrix24" : "Подключить через Bitrix24"]);
      var bitrixPairCode = h("code", { class:"mono", style:"font-size:20px;letter-spacing:.12em;padding:12px 16px;border:1px solid var(--line,#e6ddd2);border-radius:12px;background:var(--surface,#fffdfa)" }, [""]);
      var bitrixPairBox = h("div", { hidden:true, class:"crm-subsection" });
      var bitrixPairButton = h("button", { class:"btn", type:"button", disabled:!bitrixOAuth.configured || !d.crmConnections || !d.crmConnections.configured }, ["Создать код подключения"]);
      var bitrixPairOpen = h("a", { class:"btn ghost bitrix-app-open", target:"_blank", rel:"noopener", hidden:true }, ["Открыть Таймкод в Битрикс24"]);
      var bitrixAppOpen = h("a", { class:"btn ghost bitrix-app-open", target:"_blank", rel:"noopener", hidden:true }, ["Открыть Таймкод в Битрикс24"]);
      var bitrixPairCodeCreated = false, bitrixAppUrlRequest = 0, bitrixPortalLookupTimer = null;
      function setBitrixApplicationUrl(applicationUrl) {
        var available = typeof applicationUrl === "string" && /^https:\/\//i.test(applicationUrl);
        bitrixAppOpen.hidden = !available;
        bitrixPairOpen.hidden = !bitrixPairCodeCreated;
        if (available) {
          bitrixAppOpen.href = applicationUrl;
          bitrixPairOpen.href = applicationUrl;
          bitrixPairOpen.removeAttribute("aria-disabled");
        } else {
          bitrixAppOpen.removeAttribute("href");
          bitrixPairOpen.removeAttribute("href");
          bitrixPairOpen.setAttribute("aria-disabled", "true");
        }
      }
      if (bitrix.connected && bitrix.authType === "oauth") {
        api("/api/integrations/bitrix24/application-url").then(function (result) {
          setBitrixApplicationUrl(result.applicationUrl);
        }).catch(function () {});
      }
      var bitrixStaffButton = h("button", {class:"btn ghost sm",type:"button",onclick:function(){
        state.focusCrmTeam=true;
        go("team");
      }}, ["Сопоставить сотрудников"]);
      var bitrixStaffNotice = bitrix.connected && (crm.unknown || []).some(function(x){return x.source==="bitrix24";})
        ? h("div",{class:"crm-subsection"},[
          h("b",{},["Нужно сопоставить сотрудников"]),
          h("p",{class:"sub2"},["Свяжите сотрудников Битрикса с менеджерами Таймкода в разделе «Команда»."]),
          bitrixStaffButton
        ]) : null;
      var bitrixPairCopy = h("button", { class:"btn ghost", type:"button" }, ["Скопировать код"]);
      bitrixPairButton.addEventListener("click",function(){bitrixPairButton.disabled=true;bitrixMsg.hidden=true;jpost("/api/integrations/bitrix24/pair-code",{portal:bitrixPortal.value.trim()}).then(function(result){bitrixPairCode.textContent=result.code;bitrixPairCodeCreated=true;setBitrixApplicationUrl(result.applicationUrl);bitrixPairBox.hidden=false;bitrixMsg.hidden=false;bitrixMsg.className="ok-msg";var expiresAt=Number(result.expiresAt);var expiresLabel=Number.isFinite(expiresAt)?new Date(expiresAt).toLocaleTimeString("ru-RU",{hour:"2-digit",minute:"2-digit"}):"через 15 минут";bitrixMsg.textContent="Код создан и действует до "+expiresLabel+". Подключение завершится после подтверждения в приложении Bitrix24.";var expiry=bitrixPairBox.querySelector(".bitrix-pair-expiry");if(expiry)expiry.textContent="Код действителен до "+expiresLabel+". После подтверждения статус подключения обновится в кабинете.";}).catch(function(e){bitrixMsg.hidden=false;bitrixMsg.className="err";bitrixMsg.textContent=e.message;}).finally(function(){bitrixPairButton.disabled=false;});});
      bitrixPairCopy.addEventListener("click",function(){if(!bitrixPairCode.textContent||!navigator.clipboard)return;navigator.clipboard.writeText(bitrixPairCode.textContent).then(function(){bitrixMsg.hidden=false;bitrixMsg.className="ok-msg";bitrixMsg.textContent="Одноразовый код скопирован.";}).catch(function(){bitrixMsg.hidden=false;bitrixMsg.className="err";bitrixMsg.textContent="Не удалось скопировать код. Выделите его и скопируйте вручную.";});});
      bitrixPairOpen.addEventListener("click",function(event){if(bitrixPairOpen.getAttribute("aria-disabled")==="true"){event.preventDefault();bitrixMsg.hidden=false;bitrixMsg.className="err";bitrixMsg.textContent="Укажите адрес портала Bitrix24 в поле выше, чтобы открыть приложение.";bitrixPortal.focus();}});
      bitrixPortal.addEventListener("input",function(){
        if(!bitrixPairCodeCreated)return;
        if(bitrixPortalLookupTimer)clearTimeout(bitrixPortalLookupTimer);
        var requestId=++bitrixAppUrlRequest;
        bitrixPortalLookupTimer=setTimeout(function(){
          var portal=bitrixPortal.value.trim();
          if(!portal){setBitrixApplicationUrl(null);return;}
          api("/api/integrations/bitrix24/application-url?portal="+encodeURIComponent(portal)).then(function(result){if(requestId===bitrixAppUrlRequest)setBitrixApplicationUrl(result.applicationUrl);}).catch(function(){if(requestId===bitrixAppUrlRequest)setBitrixApplicationUrl(null);});
        },250);
      });
      bitrixPairBox.replaceChildren(h("b",{},["Одноразовый код подключения"]),h("p",{class:"sub2"},["Код действует 15 минут и сам по себе не подключает кабинет. Подтвердите его в установленном приложении Таймкод в Битрикс24. Если приложение уже установлено, укажите адрес портала выше — кнопка откроет Таймкод в этом Битрикс24."]),bitrixPairCode,h("p",{class:"sub2 bitrix-pair-expiry","aria-live":"polite"},[""]),h("div",{class:"row-flex bitrix-pair-actions"},[bitrixPairCopy,bitrixPairOpen]));
      var bitrixDisconnect = h("button", { class: "btn ghost sm integration-danger", type: "button" }, ["Отключить"]);
      var bitrixDays = h("select", { class: "inp integration-period", "aria-label":"Период импорта звонков" }, [
        h("option", { value: "1" }, ["За 1 день"]), h("option", { value: "3" }, ["За 3 дня"]), h("option", { value: "7", selected: "" }, ["За 7 дней"]), h("option", { value: "30" }, ["За 30 дней"]), h("option", { value: "0" }, ["За всё время"])
      ]);
      var bitrixSync = h("button", { class: "btn", type: "button", disabled: !bitrix.connected }, ["Загрузить прошлые звонки"]);
      var bitrixHistory = h("details", { class:"crm-subsection bitrix-history" }, [
        h("summary",{},["Разовый импорт прошлых звонков"]),
        h("p",{class:"sub2"},["Новые звонки загружаются автоматически каждые три минуты. Здесь можно разово загрузить архив за выбранный период или за всё время."]),
        h("div",{class:"row-flex integration-actions"},[bitrixDays,bitrixSync])
      ]);
      var bitrixStatus = h("p", { class: "sub2", style: "margin:8px 0" }, [bitrix.connected ? (bitrix.authType === "oauth" ? ("Авторизован портал " + (bitrix.portal || "") ) : "Подключён старым способом") + (bitrix.lastSync ? " · последняя синхронизация " + when(bitrix.lastSync) : " · звонки ещё не синхронизировались") : "После нажатия откроется окно Bitrix24 для входа и подтверждения доступа."]);
      if (!d.crmConnections || !d.crmConnections.configured) bitrixStatus.textContent = "Серверное шифрование интеграций ещё не настроено. Подключение станет доступно после настройки сервера.";
      else if (!bitrixOAuth.configured) bitrixStatus.textContent = "Встроенная авторизация пока не настроена на сервере. Администратору нужно зарегистрировать OAuth-приложение Bitrix24. Адрес возврата: " + bitrixOAuth.callbackUrl;
      bitrixConnect.disabled = !d.crmConnections || !d.crmConnections.configured || !bitrixOAuth.configured;
      var bitrixOAuthSetup = !bitrixOAuth.configured ? h("div", { class:"crm-subsection" }, [
        h("b", {}, ["Однократная настройка приложения Таймкода"]),
        h("p", { class:"sub2" }, ["В приложении Bitrix24 укажите этот адрес возврата:"]),
        h("code", { class:"mono", style:"display:block;overflow-wrap:anywhere;padding:10px;border:1px solid var(--line,#e6ddd2);border-radius:10px" }, [bitrixOAuth.callbackUrl]),
        h("p", { class:"sub2" }, ["Разрешения приложения: telephony и user_brief. Client ID и Client Secret нужно сохранить только в серверной конфигурации; пользователям кабинета они не показываются."])
      ]) : null;
      bitrixConnect.addEventListener("click", function () {
        bitrixConnect.disabled = true; bitrixMsg.hidden = true;
        jpost("/api/integrations/bitrix24/oauth/start", { portal: bitrixPortal.value }).then(function (result) { location.assign(result.authorizationUrl); })
          .catch(function (e) { bitrixMsg.hidden = false; bitrixMsg.className = "err"; bitrixMsg.textContent = e.message; }).then(function () { bitrixConnect.disabled = !d.crmConnections.configured || !bitrixOAuth.configured; });
      });
      bitrixSync.addEventListener("click", function () {
        bitrixSync.disabled = true; bitrixMsg.hidden = true;
        function pollBitrixSync() {
          api("/api/integrations/bitrix24/sync").then(function (s) {
            if (s.status === "running") {
              bitrixMsg.hidden = false; bitrixMsg.className = "sub2";
              bitrixMsg.textContent = "Сканировано звонков: " + s.progress.scanned + ", загружено записей: " + s.progress.imported + ". Синхронизация идёт…";
              setTimeout(pollBitrixSync, 1000); return;
            }
            if (s.status === "error") throw new Error(s.error || "Синхронизация не завершилась");
            if (s.status === "done") {
              var x = s.result || s.progress;
              bitrixMsg.hidden = false; bitrixMsg.className = "ok-msg";
              bitrixMsg.textContent = "Проверено звонков: " + x.scanned + ". Передано на разбор: " + x.imported + ". Уже были: " + x.duplicates + ". Пропущено без записи: " + x.skipped + ".";
              bitrixSync.disabled = false;
              return;
            }
            throw new Error("Состояние синхронизации потеряно. Запустите её ещё раз.");
          }).catch(function (e) { bitrixMsg.hidden = false; bitrixMsg.className = "err"; bitrixMsg.textContent = e.message; bitrixSync.disabled = false; });
        }
        jpost("/api/integrations/bitrix24/sync", { days: Number(bitrixDays.value) }).then(pollBitrixSync)
          .catch(function (e) { bitrixMsg.hidden = false; bitrixMsg.className = "err"; bitrixMsg.textContent = e.message; bitrixSync.disabled = false; });
      });
      bitrixDisconnect.addEventListener("click", function () {
        if (!confirm("Отключить Битрикс24? Уже загруженные звонки останутся в Таймкоде.")) return;
        jdel("/api/integrations/bitrix24").then(function () { go("integr"); }).catch(function (e) { bitrixMsg.hidden = false; bitrixMsg.className = "err"; bitrixMsg.textContent = e.message; });
      });
      var bitrixEventPanel=null;
      if(bitrix.connected && bitrix.authType !== "oauth"){
        bitrixEventPanel=h("div",{class:"crm-subsection"},[h("b",{style:"font-size:15px"},["Быстрая загрузка по событию Bitrix24"]),h("p",{class:"sub2"},["Загружаем адрес обработчика события…"])]);
        api("/api/integrations/bitrix24/event").then(function(eventInfo){
          var eventState=h("span",{class:"tag "+(eventInfo.configured?"good":"mute")},[eventInfo.configured?"Событие подключено":"Только фоновая проверка"]);
          var eventToken=h("input",{class:"inp",type:"password",autocomplete:"off",placeholder:"Application token исходящего вебхука Bitrix24",style:"flex:1;min-width:220px"});
          var saveEvent=h("button",{class:"btn",type:"button"},[eventInfo.configured?"Обновить токен":"Сохранить токен"]);
          saveEvent.addEventListener("click",function(){saveEvent.disabled=true;jpost("/api/integrations/bitrix24/event-token",{applicationToken:eventToken.value}).then(function(){eventToken.value="";eventState.className="tag good";eventState.textContent="Событие подключено";bitrixMsg.hidden=false;bitrixMsg.className="ok-msg";bitrixMsg.textContent="Событие Bitrix24 подключено. Новые звонки будут запускать синхронизацию сразу.";}).catch(function(e){bitrixMsg.hidden=false;bitrixMsg.className="err";bitrixMsg.textContent=e.message;}).finally(function(){saveEvent.disabled=false;});});
          var copyEvent=h("button",{class:"btn ghost sm",type:"button"},["Скопировать адрес"]);
          copyEvent.addEventListener("click",function(){if(!navigator.clipboard)return; navigator.clipboard.writeText(eventInfo.url).then(function(){bitrixMsg.hidden=false;bitrixMsg.className="ok-msg";bitrixMsg.textContent="Адрес обработчика скопирован.";}).catch(function(){bitrixMsg.hidden=false;bitrixMsg.className="err";bitrixMsg.textContent="Не удалось скопировать адрес. Выделите его и скопируйте вручную.";});});
          bitrixEventPanel.replaceChildren(
            h("b",{style:"font-size:15px"},["Быстрая загрузка по событию Bitrix24"]),
            h("p",{class:"sub2"},["В настройках исходящего вебхука Bitrix24 укажите событие ONVOXIMPLANTCALLEND и адрес обработчика. Затем вставьте его Application token сюда. Событие запускает импорт сразу; проверка раз в три минуты подхватит запись, если аудио появится позже."]),
            eventState,h("code",{class:"mono",style:"overflow-wrap:anywhere;display:block;padding:10px;border:1px solid var(--line,#e6ddd2);border-radius:10px"},[eventInfo.url]),
            h("div",{class:"row-flex",style:"gap:8px;flex-wrap:wrap;margin-top:8px"},[copyEvent]),
            h("div",{class:"row-flex",style:"gap:8px;flex-wrap:wrap;margin-top:8px"},[eventToken,saveEvent]),
            h("p",{class:"sub2"},["Для отображения ФИО сотрудника входящий вебхук Bitrix24 должен иметь право чтения пользователей (user_brief)."])
          );
        }).catch(function(e){bitrixEventPanel.appendChild(h("p",{class:"err"},["Не удалось загрузить настройку события: "+e.message]));});
      }
      crmPanelNodes.bitrix24 = h("div", { class: "card p crm-config" }, [
        h("b", { style: "font-size:16px" }, ["Подключение Битрикс24"]),
        h("p", { class: "sub2", style: "margin:6px 0 12px" }, [bitrix.connected ? "Портал подключён. Новые звонки проверяются автоматически." : "Нажмите «Подключить через Bitrix24» и подтвердите доступ. Адрес портала нужен для входа в ваш Битрикс24."]),
        bitrixStatus, bitrixMsg,
        !bitrix.connected ? bitrixPortal : null,
        h("div",{class:"row-flex integration-actions",style:"margin:8px 0"},[bitrixConnect,bitrix.connected?bitrixAppOpen:null,bitrix.connected?bitrixDisconnect:null]),
        bitrixStaffNotice,
        bitrix.connected ? bitrixHistory : null,
        h("details", { class:"crm-subsection", style:"margin-top:14px" }, [h("summary",{},["Подключение установленного приложения по коду"]),bitrixPairButton,bitrixPairBox]),
        bitrixEventPanel
      ]);
      crmPanel.appendChild(crmPanelNodes.bitrix24);
      crmPanelNodes.bitrix24.hidden = activeCrm !== "bitrix24";

      /* --- Mango Office: подписанное событие о готовой записи --- */
      var mangoMsg=h("div",{hidden:true});
      var mangoStatus=h("span",{class:"tag "+(mango.connected?"good":"mute")},[mango.connected?"Ключи сохранены":"Не подключено"]);
      var mangoKey=h("input",{class:"inp",type:"password",autocomplete:"off",placeholder:mango.connected?"API Key сохранён (введите новый для замены)":"API Key Mango Office",style:"min-width:220px;flex:1"});
      var mangoSalt=h("input",{class:"inp",type:"password",autocomplete:"off",placeholder:mango.connected?"API Salt сохранён (введите новый для замены)":"API Salt Mango Office",style:"min-width:220px;flex:1"});
      var mangoSave=h("button",{class:"btn",type:"button"},[mango.connected?"Заменить ключи":"Сохранить ключи"]);
      mangoSave.addEventListener("click",function(){
        if(!mangoKey.value.trim()||!mangoSalt.value.trim()){mangoMsg.hidden=false;mangoMsg.className="err";mangoMsg.textContent="Введите API Key и API Salt из кабинета Mango Office.";return;}
        mangoSave.disabled=true;mangoMsg.hidden=true;
        jpost("/api/integrations/mango/connect",{apiKey:mangoKey.value,apiSalt:mangoSalt.value}).then(function(){mangoKey.value="";mangoSalt.value="";go("integr");})
          .catch(function(e){mangoMsg.hidden=false;mangoMsg.className="err";mangoMsg.textContent=e.message;})
          .finally(function(){mangoSave.disabled=false;});
      });
      var mangoEndpoint=mango.connected?h("code",{class:"mono",style:"overflow-wrap:anywhere;display:block;padding:10px;border:1px solid var(--line,#e6ddd2);border-radius:10px"},[mango.callbackUrl]):null;
      var mangoCopy=h("button",{class:"btn ghost sm",type:"button"},["Скопировать адрес обработчика"]);
      mangoCopy.addEventListener("click",function(){if(!mango.callbackUrl||!navigator.clipboard)return;navigator.clipboard.writeText(mango.callbackUrl).then(function(){mangoMsg.hidden=false;mangoMsg.className="ok-msg";mangoMsg.textContent="Адрес обработчика скопирован.";}).catch(function(){mangoMsg.hidden=false;mangoMsg.className="err";mangoMsg.textContent="Не удалось скопировать. Выделите адрес и скопируйте вручную.";});});
      var mangoDisconnect=h("button",{class:"btn-link danger",type:"button"},["Отключить Mango Office"]);
      mangoDisconnect.addEventListener("click",function(){if(!confirm("Отключить Mango Office? Уже загруженные звонки останутся в Таймкоде."))return;jdel("/api/integrations/mango").then(function(){go("integr");}).catch(function(e){mangoMsg.hidden=false;mangoMsg.className="err";mangoMsg.textContent=e.message;});});
      var mangoSteps=h("ol",{class:"sub2",style:"padding-left:22px"},[
        h("li",{},["Сохраните API Key и API Salt из кабинета Mango Office. Они будут зашифрованы в Таймкоде."]),
        h("li",{},["В настройках API Realtime Mango добавьте событие «record/added» и укажите адрес обработчика ниже."]),
        h("li",{},["После тестового звонка Таймкод получит ID абонента и запись. Если ID ещё не связан, сопоставьте сотрудника с менеджером в разделе «Команда»."])
      ]);
      crmPanelNodes.mango=h("div",{class:"card p crm-config"},[
        h("b",{style:"font-size:16px"},["Подключение Mango Office"]),
        h("p",{class:"sub2",style:"margin:6px 0 12px"},["Импортируем записи через официальный API Realtime. Таймкод принимает подписанное событие о готовой записи, затем запрашивает аудиофайл у Mango Office."]),
        mangoStatus,mangoMsg,mangoSteps,
        h("p",{class:"sub2"},[h("a",{href:"https://lkk.mango-office.ru/support/5_api-i-razrabotka/1_api-mango-office/5_opisanie_metodov_api_virtualnoy_ats_mango/1_1_api_realtime/3_1_8_sobytie_o_pomeschenii_zapisi_razgovora_v/",target:"_blank",rel:"noopener noreferrer"},["Документация Mango: событие о готовой записи"])," · ",h("a",{href:"https://lkk.mango-office.ru/support/5_api-i-razrabotka/1_api-mango-office/5_opisanie_metodov_api_virtualnoy_ats_mango/5_5_api_zapisi_razgovorov_rechevaya_analitika/3_5_1_poluchenie_zapisi_razgovora_posredstvom/",target:"_blank",rel:"noopener noreferrer"},["получение аудио"]) ]),
        h("div",{class:"row-flex",style:"gap:8px;flex-wrap:wrap"},[mangoKey,mangoSalt,mangoSave]),
        mango.connected?h("div",{class:"crm-subsection"},[h("b",{},["Адрес события Mango Office"]),mangoEndpoint,h("div",{class:"row-flex",style:"gap:8px;flex-wrap:wrap;margin-top:8px"},[mangoCopy,mangoDisconnect]),h("p",{class:"sub2"},[mango.lastSync?"Последняя принятая запись: "+when(mango.lastSync):"Ключи сохранены; получение звонка проверим после настройки события в кабинете Mango.",mango.lastError?" Последняя ошибка импорта: "+mango.lastError:""]) ]):null
      ]);
      crmPanel.appendChild(crmPanelNodes.mango);
      crmPanelNodes.mango.hidden=activeCrm!=="mango";

      /* --- SIPuni: подключается отдельно для каждой компании --- */
      {
        var sipuniMsg=h("div",{hidden:true});
        var sipuniStatus=h("p",{class:"sub2",style:"margin:8px 0"},[sipuni.connected?"Подключено · API статистики проверен" : "Не подключено"]);
        var sipuniUser=h("input",{class:"inp",type:"text",inputmode:"numeric",autocomplete:"off",placeholder:"Номер SIPuni",style:"min-width:180px;flex:1"});
        var sipuniSecret=h("input",{class:"inp",type:"password",autocomplete:"new-password",placeholder:sipuni.connected?"Ключ сохранён · введите новый, чтобы заменить":"Секретный ключ API статистики",style:"min-width:260px;flex:2"});
        var sipuniConnect=h("button",{class:"btn",type:"button",disabled:!d.crmConnections.configured},[sipuni.connected?"Проверить и заменить доступ":"Проверить и подключить"]);
        var sipuniSync=h("button",{class:"btn",type:"button",disabled:!sipuni.connected},["Проверить последние записи"]);
        var sipuniDisconnect=h("button",{class:"btn-link danger",type:"button",disabled:!sipuni.connected},["Отключить SIPuni"]);
        if(!d.crmConnections.configured) sipuniStatus.textContent="Сначала включите серверное шифрование интеграций; ключ SIPuni не будет сохранён открытым текстом.";
        sipuniConnect.addEventListener("click",function(){
          if(!sipuniUser.value.trim()||!sipuniSecret.value.trim()){sipuniMsg.hidden=false;sipuniMsg.className="err";sipuniMsg.textContent="Введите номер SIPuni и секретный ключ API статистики.";return;}
          sipuniConnect.disabled=true;sipuniMsg.hidden=true;
          jpost("/api/integrations/sipuni/connect",{user:sipuniUser.value,secret:sipuniSecret.value}).then(function(){sipuniUser.value="";sipuniSecret.value="";go("integr");})
            .catch(function(e){sipuniMsg.hidden=false;sipuniMsg.className="err";sipuniMsg.textContent=e.message;})
            .finally(function(){sipuniConnect.disabled=!d.crmConnections.configured;});
        });
        function pollSipuniSync(){
          api("/api/integrations/sipuni/sync").then(function(s){
            if(s.status==="running"){
              var p=s.progress||{};sipuniMsg.hidden=false;sipuniMsg.className="sub2";
              sipuniMsg.textContent="Проверено записей: "+(p.scanned||0)+" · загружено: "+(p.imported||0)+" · уже были: "+(p.duplicates||0)+". Идёт загрузка…";
              setTimeout(pollSipuniSync,1000);return;
            }
            if(s.status==="error")throw new Error(s.error||"Не удалось синхронизировать SIPuni");
            if(s.status==="done"){
              var x=s.result||s.progress||{};sipuniMsg.hidden=false;sipuniMsg.className=x.errors?"err":"ok-msg";
              sipuniMsg.textContent="Проверено: "+(x.scanned||0)+" · передано на разбор: "+(x.imported||0)+" · уже были: "+(x.duplicates||0)+" · ошибок: "+(x.errors||0)+"."+(x.skipped?" Пропущено: "+x.skipped+".":"");
              sipuniSync.disabled=false;return;
            }
            throw new Error("Состояние проверки потеряно. Запустите её ещё раз.");
          }).catch(function(e){sipuniMsg.hidden=false;sipuniMsg.className="err";sipuniMsg.textContent=e.message;sipuniSync.disabled=false;});
        }
        sipuniSync.addEventListener("click",function(){
          sipuniSync.disabled=true;sipuniMsg.hidden=true;
          jpost("/api/integrations/sipuni/sync",{limit:5}).then(pollSipuniSync)
            .catch(function(e){sipuniMsg.hidden=false;sipuniMsg.className="err";sipuniMsg.textContent=e.message;sipuniSync.disabled=false;});
        });
        sipuniDisconnect.addEventListener("click",function(){
          if(!confirm("Отключить SIPuni? Уже загруженные звонки останутся в Таймкоде."))return;
          jdel("/api/integrations/sipuni").then(function(){go("integr");}).catch(function(e){sipuniMsg.hidden=false;sipuniMsg.className="err";sipuniMsg.textContent=e.message;});
        });
        crmPanelNodes.sipuni=h("div",{class:"card p crm-config"},[
          h("b",{style:"font-size:16px"},["Подключение SIPuni · "+(info.company||"эта компания")]),
          h("p",{class:"sub2",style:"margin:6px 0 12px"},["Подключение настраивается отдельно для каждой компании. Проверяйте и импортируйте последние записи вручную после подключения API статистики."]),
          sipuniStatus,sipuniMsg,
          h("ol",{class:"sub2",style:"padding-left:22px"},[
            h("li",{},["В SIPuni включите «Интеграции → Интеграция по API → Статистика»."]),
            h("li",{},["Введите номер системы и секретный ключ. Таймкод проверит доступ через список операторов и сохранит ключ зашифрованным."]),
            h("li",{},["Нажмите «Проверить последние записи». Если выгрузка содержит ID или имя оператора, свяжите его с менеджером в блоке ниже."])
          ]),
          h("div",{class:"row-flex",style:"gap:8px;flex-wrap:wrap"},[sipuniUser,sipuniSecret,sipuniConnect]),
          sipuni.connected?h("div",{class:"crm-subsection"},[
            h("p",{class:"sub2"},[sipuni.lastSync?"Последняя проверка: "+when(sipuni.lastSync):"Ключи сохранены; записи ещё не проверялись.",sipuni.lastError?" · Последняя ошибка: "+sipuni.lastError:""]),
            h("div",{class:"row-flex",style:"gap:8px;flex-wrap:wrap"},[sipuniSync,sipuniDisconnect])
          ]):null,
          h("p",{class:"sub2"},[h("a",{href:"https://doc.sipuni.com/articles/636-642--poluchenie-statistiki/",target:"_blank",rel:"noopener noreferrer"},["Инструкция SIPuni API статистики"])," · Ключи и записи хранятся отдельно в кабинете каждой компании."])
        ]);
        crmPanel.appendChild(crmPanelNodes.sipuni);
        crmPanelNodes.sipuni.hidden=activeCrm!=="sipuni";
      }

      function phoneApiPanel(opts) {
        var msg=h("div",{hidden:true}), status=h("p",{class:"sub2",style:"margin:8px 0"},[opts.connected?"Подключено":"Не подключено"]);
        var connect=h("button",{class:"btn",type:"button",disabled:!d.crmConnections.configured},[opts.connected?"Проверить и заменить доступ":"Проверить и подключить"]);
        var sync=h("button",{class:"btn",type:"button",disabled:!opts.connected},["Загрузить последние записи"]);
        var disconnect=h("button",{class:"btn-link danger",type:"button",disabled:!opts.connected},["Отключить "+opts.name]);
        if(!d.crmConnections.configured)status.textContent="Сначала включите серверное шифрование интеграций; ключ не будет сохранён открытым текстом.";
        connect.addEventListener("click",function(){var body=opts.payload();if(!body){msg.hidden=false;msg.className="err";msg.textContent=opts.missing;return;}connect.disabled=true;msg.hidden=true;jpost("/api/integrations/"+opts.id+"/connect",body).then(function(){go("integr");}).catch(function(e){msg.hidden=false;msg.className="err";msg.textContent=e.message;}).finally(function(){connect.disabled=!d.crmConnections.configured;});});
        function poll(){api("/api/integrations/"+opts.id+"/sync").then(function(s){if(s.status==="running"){var p=s.progress||{};msg.hidden=false;msg.className="sub2";msg.textContent="Проверено: "+(p.scanned||0)+" · загружено: "+(p.imported||0)+" · уже были: "+(p.duplicates||0)+". Идёт обработка…";setTimeout(poll,1000);return;}if(s.status==="error")throw new Error(s.error||"Не удалось загрузить записи из "+opts.name);if(s.status==="done"){var x=s.result||s.progress||{};msg.hidden=false;msg.className=x.errors?"err":"ok-msg";msg.textContent="Проверено: "+(x.scanned||0)+" · передано на разбор: "+(x.imported||0)+" · уже были: "+(x.duplicates||0)+" · пропущено: "+(x.skipped||0)+" · ошибок: "+(x.errors||0)+".";sync.disabled=false;return;}throw new Error("Состояние загрузки потеряно. Запустите её ещё раз.");}).catch(function(e){msg.hidden=false;msg.className="err";msg.textContent=e.message;sync.disabled=false;});}
        sync.addEventListener("click",function(){sync.disabled=true;msg.hidden=true;jpost("/api/integrations/"+opts.id+"/sync",{days:7,limit:10}).then(poll).catch(function(e){msg.hidden=false;msg.className="err";msg.textContent=e.message;sync.disabled=false;});});
        disconnect.addEventListener("click",function(){if(!confirm("Отключить "+opts.name+"? Уже загруженные звонки останутся в Таймкоде."))return;jdel("/api/integrations/"+opts.id).then(function(){go("integr");}).catch(function(e){msg.hidden=false;msg.className="err";msg.textContent=e.message;});});
        return h("div",{class:"card p crm-config"},[h("b",{style:"font-size:16px"},["Подключение "+opts.name+" · "+(info.company||"эта компания")]),h("p",{class:"sub2",style:"margin:6px 0 12px"},[opts.description]),status,msg,opts.fields,h("div",{class:"row-flex",style:"gap:8px;flex-wrap:wrap;margin-top:8px"},[connect]),opts.connected?h("div",{class:"crm-subsection"},[h("p",{class:"sub2"},[opts.lastSync?"Последняя загрузка: "+when(opts.lastSync):"Доступ сохранён; записи ещё не проверялись.",opts.lastError?" · Последняя ошибка: "+opts.lastError:""]),h("div",{class:"row-flex",style:"gap:8px;flex-wrap:wrap"},[sync,disconnect])]):null,h("p",{class:"sub2",style:"margin-top:10px"},[h("a",{href:opts.doc,target:"_blank",rel:"noopener noreferrer"},["Официальная документация "+opts.name])," · Доступ хранится отдельно для каждой компании."]) ]);
      }
      var uisBrand=h("select",{class:"inp",style:"min-width:180px"},[h("option",{value:"uis"},["UIS"]),h("option",{value:"comagic"},["CoMagic"])]);uisBrand.value=uis.brand||"uis";
      var uisToken=h("input",{class:"inp",type:"password",autocomplete:"new-password",placeholder:uis.connected?"Ключ API сохранён · введите новый для замены":"Постоянный ключ API access_token",style:"min-width:260px;flex:1"});
      crmPanelNodes.uis=phoneApiPanel({id:"uis",name:"UIS / CoMagic",connected:uis.connected,lastSync:uis.lastSync,lastError:uis.lastError,fields:h("div",{class:"row-flex",style:"gap:8px;flex-wrap:wrap"},[uisBrand,uisToken]),payload:function(){return uisToken.value.trim()?{brand:uisBrand.value,accessToken:uisToken.value.trim()}:null;},missing:"Введите постоянный ключ API UIS или CoMagic.",description:"Импорт звонков и записей по Data API. Для ключа нужны права на просмотр и прослушивание разговоров; в кабинете UIS добавьте IP сервера Таймкода в список разрешённых API. Если не знаете IP, уточните его в поддержке.",doc:"https://www.uiscom.ru/academiya/spravochnyj-centr/dokumentatsiya-api/data_api/"});crmPanel.appendChild(crmPanelNodes.uis);crmPanelNodes.uis.hidden=activeCrm!=="uis";
      var zdKey=h("input",{class:"inp",type:"password",autocomplete:"new-password",placeholder:zadarma.connected?"API Key сохранён · введите новый для замены":"API Key Zadarma",style:"min-width:220px;flex:1"});
      var zdSecret=h("input",{class:"inp",type:"password",autocomplete:"new-password",placeholder:zadarma.connected?"Секрет сохранён · введите новый для замены":"Secret Key Zadarma",style:"min-width:220px;flex:1"});
      crmPanelNodes.zadarma=phoneApiPanel({id:"zadarma",name:"Zadarma",connected:zadarma.connected,lastSync:zadarma.lastSync,lastError:zadarma.lastError,fields:h("div",{class:"row-flex",style:"gap:8px;flex-wrap:wrap"},[zdKey,zdSecret]),payload:function(){return zdKey.value.trim()&&zdSecret.value.trim()?{apiKey:zdKey.value.trim(),apiSecret:zdSecret.value.trim()}:null;},missing:"Введите API Key и Secret Key Zadarma.",description:"Импорт последних записей через PBX API. Ключи будут храниться зашифрованными; синхронизация запускается вручную, чтобы контролировать доступ и лимиты API.",doc:"https://zadarma.com/en/support/api/"});crmPanel.appendChild(crmPanelNodes.zadarma);crmPanelNodes.zadarma.hidden=activeCrm!=="zadarma";

      /* --- amoCRM: API-передача звонков из подключённой телефонии --- */
      function apiKeyPanel(title, crmName, source, copy) {
        var msg = h("div", { hidden:true });
        var keyResult = h("div", { class:"crm-key-result", hidden:true });
        var keyCode = h("code", { class:"mono" });
        var copyBtn = h("button", { class:"btn ghost sm", type:"button" }, ["Скопировать ключ"]);
        copyBtn.addEventListener("click", function () {
          var value = keyCode.textContent || "";
          if (!value || !navigator.clipboard) { msg.hidden = false; msg.className = "err"; msg.textContent = "Не удалось скопировать автоматически. Выделите ключ и скопируйте вручную."; return; }
          navigator.clipboard.writeText(value).then(function () { msg.hidden = false; msg.className = "ok-msg"; msg.textContent = "Ключ скопирован."; }).catch(function () { msg.hidden = false; msg.className = "err"; msg.textContent = "Не удалось скопировать ключ. Выделите его и скопируйте вручную."; });
        });
        keyResult.appendChild(h("div", { class:"crm-key-value" }, [keyCode, copyBtn]));
        var createBtn = h("button", { class:"btn", type:"button" }, ["Создать API-ключ"]);
        createBtn.addEventListener("click", function () {
          createBtn.disabled = true; msg.hidden = true;
          jpost("/api/integrations/keys", { name: crmName + " · API Таймкода" }).then(function (result) {
            keyCode.textContent = result.key;
            keyResult.hidden = false;
            msg.hidden = false; msg.className = "ok-msg"; msg.textContent = "Ключ создан. Скопируйте его сейчас — повторно показать ключ нельзя.";
          }).catch(function (e) { msg.hidden = false; msg.className = "err"; msg.textContent = e.message; }).then(function () { createBtn.disabled = false; });
        });
        return h("div", { class:"card p crm-config" }, [
          h("b", { style:"font-size:16px" }, [title]),
          h("p", { class:"sub2", style:"margin:6px 0 12px" }, [copy]),
          msg, h("div", { class:"crm-api-key-action" }, [createBtn]), keyResult,
          h("div", { class:"crm-endpoint" }, [h("span", { class:"sub2" }, ["URL загрузки"]), h("code", { class:"mono" }, [d.base + "/api/v1/calls"])]),
          h("div", { class:"crm-api-fields" }, [
            h("div", {}, [h("span", { class:"sub2" }, ["Авторизация"]), h("code", { class:"mono" }, ["Authorization: Bearer <API-ключ>"])]),
            h("div", {}, [h("span", { class:"sub2" }, ["Источник CRM"]), h("code", { class:"mono" }, ["X-CRM-Source: " + source])]),
            h("div", {}, [h("span", { class:"sub2" }, ["Идентификаторы"]), h("code", { class:"mono" }, ["X-CRM-Manager-Id · X-CRM-Call-Id"])]),
          ]),
          h("p", { class:"sub2", style:"margin:8px 0 0" }, ["Загружайте готовый аудиофайл и передавайте ID сотрудника и уникальный ID звонка. Связать сотрудника CRM с менеджером можно в разделе «Команда»."])
        ]);
      }
      crmPanelNodes.amocrm = apiKeyPanel("Подключение amoCRM", "amoCRM", "amocrm", "Передавайте звонки из телефонии или коннектора в Таймкод. Универсального доступа к записям всех телефоний через amoCRM нет; подключение источника аудио может потребовать настройки интегратора.");
      crmPanel.appendChild(crmPanelNodes.amocrm);
      crmPanelNodes.amocrm.hidden = activeCrm !== "amocrm";
      crmPanelNodes.onecrm = apiKeyPanel("Подключение 1С:CRM", "1С:CRM", "1c_crm", "Готового встроенного коннектора 1С:CRM пока нет. Создайте API-ключ и передайте его разработчику или интегратору, который настроит отправку записей в Таймкод.");
      crmPanel.appendChild(crmPanelNodes.onecrm);
      crmPanelNodes.onecrm.hidden = activeCrm !== "onecrm";
      crmPanelNodes.retailcrm = apiKeyPanel("Подключение RetailCRM", "RetailCRM", "retailcrm", "Загружайте записи в API Таймкода через настроенный коннектор. Это API-приёмник; готовой встроенной авторизации RetailCRM пока нет.");
      crmPanel.appendChild(crmPanelNodes.retailcrm); crmPanelNodes.retailcrm.hidden = activeCrm !== "retailcrm";
      crmPanelNodes.megaplan = apiKeyPanel("Подключение Мегаплан", "Мегаплан", "megaplan", "Загружайте записи в API Таймкода через настроенный коннектор. Это API-приёмник; готовой встроенной авторизации Мегаплан пока нет.");
      crmPanel.appendChild(crmPanelNodes.megaplan); crmPanelNodes.megaplan.hidden = activeCrm !== "megaplan";

      /* --- Вебхук --- */
      var whMsg = h("div", { hidden: true });
      var whUrl = h("input", { class: "inp", type: "url", placeholder: "https://crm.example.com/webhook/timecode", style: "flex:1" });
      var whEnabled = h("input", { type: "checkbox", checked: true });
      var whSave = h("button", { class: "btn", type: "button" }, ["Сохранить"]);
      var whDel = h("button", { class: "btn ghost sm integration-danger", type: "button" }, ["Удалить вебхук"]);
      var whTest = h("button", { class: "btn ghost sm", type: "button" }, ["Проверить связь"]);
      var whSecret = h("div", { hidden: true, style: "margin-top:8px" });
      var whStatus = h("div", { class: "sub2", style: "margin-top:8px" });
      if (d.webhook) {
        whUrl.value = d.webhook.url;
        whEnabled.checked = !!d.webhook.enabled;
        if (d.webhook.secret) { whSecret.hidden = false; whSecret.appendChild(h("span", { class: "sub2" }, ["Секрет подписи: "])); whSecret.appendChild(h("code", { class: "mono" }, [d.webhook.secret])); }
        if (d.webhook.last_status) whStatus.textContent = "Последний результат: " + d.webhook.last_status + (d.webhook.last_at ? (" · " + when(d.webhook.last_at)) : "");
      }
      whSave.addEventListener("click", function () {
        whSave.disabled = true; whMsg.hidden = true;
        jpost("/api/integrations/webhook", { url: whUrl.value, enabled: whEnabled.checked }).then(function (r2) {
          whMsg.hidden = false; whMsg.className = "ok-msg"; whMsg.textContent = "Сохранено.";
          if (r2.secret) { whSecret.hidden = false; whSecret.innerHTML = ""; whSecret.appendChild(h("span", { class: "sub2" }, ["Секрет подписи: "])); whSecret.appendChild(h("code", { class: "mono" }, [r2.secret])); }
        }).catch(function (e) { whMsg.hidden = false; whMsg.className = "err"; whMsg.textContent = e.message; }).then(function () { whSave.disabled = false; });
      });
      whDel.addEventListener("click", function () {
        if (!confirm("Удалить вебхук?")) return;
        jdel("/api/integrations/webhook").then(function () { whUrl.value = ""; whSecret.hidden = true; whStatus.textContent = ""; whMsg.hidden = false; whMsg.className = "ok-msg"; whMsg.textContent = "Вебхук удалён."; }).catch(function (e) { alert(e.message); });
      });
      whTest.addEventListener("click", function () {
        whTest.disabled = true;
        jpost("/api/integrations/webhook/test", {}).then(function (r2) { whMsg.hidden = false; whMsg.className = "ok-msg"; whMsg.textContent = "Ответ вебхука: " + r2.status; }).catch(function (e) { whMsg.hidden = false; whMsg.className = "err"; whMsg.textContent = e.message; }).then(function () { whTest.disabled = false; });
      });
      advancedBody.appendChild(h("div", { class: "crm-subsection" }, [
        h("b", { style: "font-size:15px" }, ["Вебхук (Таймкод → CRM)"]),
        h("p", { class: "sub2", style: "margin:8px 0 12px" }, ["Таймкод пришлёт POST с разбором звонка в формате JSON, подписанный HMAC-SHA256. Событие call.done — звонок разобран, call.error — ошибка."]),
        whMsg,
        h("div", { class: "row-flex", style: "gap:8px;align-items:center" }, [h("label", { class: "sub2" }, ["URL вебхука"]), whUrl]),
        h("div", { style: "margin-top:8px;display:flex;align-items:center;gap:6px" }, [whEnabled, h("label", { class: "sub2" }, ["Активен"])]),
        whSecret, whStatus,
        h("div", { class:"row-flex integration-actions", style: "margin-top:10px" }, [whSave, whDel, whTest])
      ]));

      /* --- Нет разработчика --- */
      var noDevItems = [];
      var sup = (info && info.support) || {};
      if (sup.telegram) noDevItems.push(h("a", { class: "btn sm", href: "https://t.me/" + String(sup.telegram).replace(/^@/, ""), target: "_blank", rel: "noopener" }, ["Написать в Telegram"]));
      if (sup.email) noDevItems.push(h("a", { class: "btn ghost sm", href: "mailto:" + sup.email }, ["Написать на email"]));
      advancedBody.appendChild(h("div", { class: "crm-subsection" }, [
        h("p", { class: "sub2", style: "margin:0 0 10px" }, ["Напишите нам — подключим бесплатно как часть внедрения."]),
        noDevItems.length ? h("div", { style: "display:flex;gap:8px;flex-wrap:wrap" }, noDevItems) : null
      ]));
      var advancedDetails = h("details", { class: "card p crm-advanced" }, [
        h("summary", {}, ["Дополнительные настройки"]),
        h("p", { class: "sub2 crm-advanced-hint" }, ["API-ключи и отправка результатов из Таймкода в вашу CRM. Сотрудники и их привязка находятся в разделе «Команда»."]),
        advancedBody
      ]);
      box.appendChild(advancedDetails);
      if (activeCrm) selectCrm(activeCrm);
    }).catch(function (e) { box.innerHTML = ""; box.appendChild(h("p", { class: "err" }, [e.message])); });
  }

  /* ===================== тарифы ===================== */
  function scrPlans(r) {
    var box = h("div", { class: "billing-page" }, [loading()]);
    r.appendChild(box);

    api("/api/billing/status").then(function (d) {
      box.innerHTML = "";
      var plan = d.plan || {}, plans = d.plans || [], configured = !!d.configured, checkoutEnabled = !!d.checkoutEnabled, legal = d.legal;
      var q = plan;

      // текущий план
      var planName = q.id ? ("«" + (q.name || q.id) + "»") : "пробный";
      var hint = q.trial ? "Пробный доступ включает 100 минут анализа звонков и отдельно 10 минут голосового тренажёра."
        : ("Тариф " + planName + (q.until ? (", действует до " + when(q.until)) : "") + ". Лимиты анализа и тренажёра обновляются ежемесячно отдельно.");
      function quotaMeter(label, left, limit) {
        var percent = limit > 0 ? Math.max(0, Math.min(100, left / limit * 100)) : 0;
        return h("div", { class: "billing-meter" }, [
          h("div", { class: "billing-meter-label" }, [h("span", {}, [label]), h("strong", {}, [left.toLocaleString("ru") + " / " + limit.toLocaleString("ru") + " мин"])]),
          h("div", { class: "billing-meter-track", role: "meter", "aria-label": label, "aria-valuemin": "0", "aria-valuemax": String(Math.max(1, limit)), "aria-valuenow": String(left) }, [h("i", { style: "width:" + percent + "%" })])
        ]);
      }
      box.appendChild(h("section", { class: "billing-overview" }, [
        h("div", { class: "billing-overview-head" }, [
          h("div", {}, [h("div", { class: "billing-kicker" }, ["Управление подпиской"]), h("h2", {}, ["Ваш тариф: " + planName])]),
          h("span", { class: "billing-status" }, [q.trial ? "Пробный доступ" : "Подписка"])
        ]),
        h("p", { class: "billing-hint" }, [hint]),
        h("div", { class: "billing-meters" }, [
          quotaMeter("Анализ звонков", Number(q.left || 0), Number(q.limit || 0)),
          quotaMeter("Голосовой тренажёр", Number(q.trainerLeft || 0), Number(q.trainerLimit || 0))
        ])
      ]));
      if (info.isAdmin) box.appendChild(h("button",{class:"btn ghost",type:"button",onclick:function(){showPaymentResult("preview",true);}},["Предпросмотр успешной оплаты"]));

      if (!plans.length) return;

      var selectedMonths = 1;
      var periodChoices = [
        { months: 1, title: "1 месяц", discount: 0 },
        { months: 6, title: "6 месяцев", discount: 15 },
        { months: 12, title: "12 месяцев", discount: 30 }
      ];
      var periodPicker = h("div", { class: "billing-periods", role: "group", "aria-label": "Период оплаты" }, periodChoices.map(function (choice) {
        var option = h("button", { class: "billing-period" + (choice.months === selectedMonths ? " active" : ""), type: "button", "aria-pressed": choice.months === selectedMonths ? "true" : "false" }, [
          h("span", {}, [choice.title]),
          choice.discount ? h("small", {}, ["−" + choice.discount + "%"]) : h("small", {}, ["Без скидки"])
        ]);
        option.addEventListener("click", function () {
          selectedMonths = choice.months;
          Array.prototype.forEach.call(periodPicker.children, function (child, index) {
            var active = periodChoices[index].months === selectedMonths;
            child.classList.toggle("active", active);
            child.setAttribute("aria-pressed", active ? "true" : "false");
          });
          renderPlans();
        });
        return option;
      }));
      box.appendChild(h("div", { class: "billing-section-head" }, [
        h("div", {}, [h("div", { class: "billing-kicker" }, ["Тарифные планы"]), h("h2", {}, ["Выберите тариф"]), h("p", {}, ["Выберите объём и период оплаты. Лимиты обновляются каждый месяц."])]),
        periodPicker
      ]));
      var legalCheck = null;
      var canPay = info.user && (info.user.role === "owner" || info.user.role === "rop");
      if (legal && canPay) {
        if (checkoutEnabled && configured) legalCheck = h("input", { type: "checkbox" });
        var terms = h("div", { class: "billing-terms" }, [
          h("p", {}, ["Перед оплатой ознакомьтесь с документами:"]),
          h("a", { href: legal.urls.offer, target: "_blank", rel: "noopener" }, ["Оферта"]), " · ",
          h("a", { href: legal.urls.tariff, target: "_blank", rel: "noopener" }, ["Тарифная спецификация"]), " · ",
          h("a", { href: legal.urls.dpa, target: "_blank", rel: "noopener" }, ["Поручение на обработку данных"]),
          checkoutEnabled && configured ? h("label", { style: "display:block;margin-top:12px" }, [legalCheck, " Принимаю указанные редакции оферты, тарифа и поручения от имени компании"]) : h("p", { class: "sub2", style: "margin:12px 0 0" }, ["Акцепт и оплата откроются после безопасной проверки платёжного сценария."])
        ]);
        box.appendChild(terms);
      }
      var planCards = h("div", { class: "plans" });
      box.appendChild(planCards);
      function renderPlans() {
        planCards.innerHTML = "";
        plans.forEach(function (p) {
        var quote = (p.periods || []).filter(function (item) { return item.months === selectedMonths; })[0] || { monthlyPrice: p.price, discountPercent: 0 };
        var canPay = info.user && (info.user.role === "owner" || info.user.role === "rop");
        var btn = null;
        if (canPay && configured && legal && checkoutEnabled) {
          btn = h("button", { class: "btn", type: "button", style: "margin-top:12px;width:100%" }, [p.id === (plan.id || "") ? "Продлить" : "Оплатить"]);
          btn.addEventListener("click", function () {
            if (!legalCheck || !legalCheck.checked) { showActionToast("Сначала примите оферту, тариф и поручение на обработку данных",6000); return; }
            btn.disabled = true;
            jpost("/api/billing/checkout", { plan: p.id, periods: selectedMonths, acceptance: {accepted:true,offer:legal.offer,tariff:legal.tariff,dpa:legal.dpa} }).then(function (r2) {
              try { if (r2.paymentId) localStorage.setItem("timecode_checkout_payment", r2.paymentId); } catch (e) {}
              location.href = r2.url;
            }).catch(function (e) { showActionToast(e.message,6000); btn.disabled = false; });
          });
        } else if (canPay) {
          var checkoutNote = !configured ? "Для онлайн-оплаты нужен ЮKassa. Или напишите нам — выставим счёт." : !legal ? "Оплата откроется после публикации оферты и приложений." : "Онлайн-оплата временно закрыта до проверки безопасного платёжного сценария.";
          btn = h("p", { class: "sub2", style: "margin-top:10px;font-size:12px" }, [checkoutNote]);
        }
        var feats = [p.minutes.toLocaleString("ru") + " минут анализа/мес", p.trainerMinutes.toLocaleString("ru") + " минут тренажёра/мес", "До " + p.managers + " менеджеров", "Аналитика и рейтинг"];
        if (p.id === "start" || p.id === "growth" || p.id === "team") {
          feats.push(p.id === "start" ? "Telegram: риски сделок, низкие оценки и ежедневная сводка" : "Telegram: все уведомления, включая снижение качества и недельную сводку");
        }
        planCards.appendChild(h("article", { class: "billing-plan" + (p.id === "growth" ? " featured" : "") }, [
          h("div", { class: "billing-plan-top" }, [
            p.id === "growth" ? h("span", { class: "billing-popular" }, ["Чаще выбирают"]) : null
          ]),
          h("h3", {}, [p.name]),
          h("div", { class: "billing-price", "aria-live": "polite" }, [
            h("strong", {}, [Number(quote.monthlyPrice).toLocaleString("ru") + " ₽"]),
            h("span", {}, ["/ месяц"])
          ]),
          h("div", { class: "billing-price-detail" }, [
            Number(quote.discountPercent) ? h("s", {}, [Number(p.price).toLocaleString("ru") + " ₽"]) : null,
            Number(quote.discountPercent) ? h("span", { class: "billing-discount" }, ["Скидка " + quote.discountPercent + "%"]) : h("span", {}, ["При оплате на месяц"])
          ]),
          h("div", { class: "billing-features-label" }, ["Включено в тариф"]),
          h("ul", { class: "billing-features" }, feats.map(function (f) { return h("li", {}, [f]); })),
          btn ? (btn.tagName === "BUTTON" ? (btn.className = "btn billing-pay", btn.removeAttribute("style"), btn) : btn) : null
        ]));
        });
      }
      renderPlans();

      // история платежей
      var pays = d.payments || [];
      if (pays.length) {
        var clearButton=info.user && info.user.role==="owner" ? h("button",{class:"btn ghost sm",type:"button"},["Очистить отображение"]) : null;
        if (clearButton) clearButton.onclick=function(){
          if (!confirm("Скрыть прежние платежи из истории кабинета? Платёжные записи сохранятся для учёта и возвратов.")) return;
          clearButton.disabled=true;
          jpost("/api/billing/history/clear",{}).then(function(){go("plans");}).catch(function(e){showActionToast(e.message,6000);clearButton.disabled=false;});
        };
        box.appendChild(h("div", { class: "card p" }, [
          h("div",{class:"payment-history-heading"},[h("b", { style: "font-size:15px" }, ["История платежей"]),clearButton]),
          h("div",{class:"payment-history-scroll"},[h("table", { style: "width:100%;margin-top:8px" }, [
            h("thead", {}, [h("tr", {}, ["Дата", "Тариф", "Сумма", "Статус"].map(function (t) { return h("th", { style: "text-align:left;padding:4px 8px 4px 0" }, [t]); }))]),
            h("tbody", {}, pays.map(function (py) {
              return h("tr", {}, [when(py.created), (py.plan || ""), Number(py.amount).toLocaleString("ru") + " ₽", py.status].map(function (v) { return h("td", { style: "padding:4px 8px 4px 0;font-size:13px" }, [v]); }));
            }))
          ])])
        ]));
      }
      if (info.user && info.user.role === "owner") {
        var allRefundable = d.refundablePayments || [];
        var requests = d.refundRequests || [];
        var openPaymentIds = {};
        requests.forEach(function (item) { if (item.status === "pending") openPaymentIds[item.payment_id] = true; });
        var refundable = allRefundable.filter(function (payment) { return !openPaymentIds[payment.id]; });
        var requestStatus = h("div", { hidden: true, role: "status", "aria-live": "polite", style: "margin-top:10px" });
        var paymentSelect = h("select", { class: "inp", "aria-label": "Оплаченный платёж" }, refundable.map(function (payment) {
          var label = when(payment.paid_at || payment.created) + " · " + (payment.plan || "тариф") + " · " + money(payment.amount);
          return h("option", { value: payment.id }, [label]);
        }));
        var reasonInput = h("textarea", { class: "inp", rows: "4", maxlength: "1000", placeholder: "Например: оплату списало дважды", "aria-label": "Причина запроса" });
        var requestButton = h("button", { class: "btn", type: "button", disabled: !refundable.length }, ["Отправить запрос"]);
        var requestChildren = [
          h("b", { style: "font-size:15px" }, ["Запрос на проверку возврата"]),
          h("p", { class: "sub2", style: "margin:8px 0 12px" }, ["Выберите завершённый платёж и кратко опишите ситуацию. Запрос придёт команде на проверку; эта форма сама деньги не возвращает."]),
          refundable.length ? h("label", { class: "field" }, [h("span", {}, ["Оплаченный платёж"]), paymentSelect]) : h("p", { class: "sub2" }, [allRefundable.length ? "По всем завершённым платежам уже есть открытые запросы." : "Завершённых платежей для выбора пока нет."]),
          refundable.length ? h("label", { class: "field", style: "display:block;margin-top:12px" }, [h("span", {}, ["Причина"]), reasonInput]) : null,
          requestButton,
          requestStatus
        ];
        if (requests.length) {
          requestChildren.push(h("h4", { style: "margin:18px 0 6px" }, ["Мои запросы"]));
          requestChildren.push(h("ul", { class: "sub2", style: "margin:0;padding-left:20px" }, requests.map(function (item) {
            return h("li", {}, [when(item.created) + " · платёж " + item.payment_id + " · " + (item.status === "pending" ? "на рассмотрении" : "обработан")]);
          })));
        }
        var requestCard = h("div", { class: "card p" }, requestChildren);
        box.appendChild(requestCard);
        requestButton.addEventListener("click", function () {
          if (!refundable.length || !paymentSelect.value) return;
          if (reasonInput.value.trim().length < 5) {
            requestStatus.hidden = false; requestStatus.className = "err"; requestStatus.textContent = "Опишите причину запроса (не менее 5 символов)."; reasonInput.focus(); return;
          }
          requestButton.disabled = true;
          jpost("/api/billing/refund-request", { paymentId: paymentSelect.value, reason: reasonInput.value.trim() }).then(function (result) {
            requestStatus.hidden = false;
            requestStatus.className = result.emailSent ? "ok-msg" : "err";
            requestStatus.textContent = result.emailSent
              ? "Запрос отправлен на рассмотрение. Возврат денег этой формой не выполняется."
              : "Запрос сохранён, но уведомление команде по почте не отправилось. Напишите в поддержку" + (info.support && info.support.email ? ": " + info.support.email : ".");
            var historyList = requestCard.querySelector("ul");
            if (!historyList) {
              requestCard.appendChild(h("h4", { style: "margin:18px 0 6px" }, ["Мои запросы"]));
              historyList = h("ul", { class: "sub2", style: "margin:0;padding-left:20px" });
              requestCard.appendChild(historyList);
            }
            if (historyList) historyList.prepend(h("li", {}, ["Только что · платёж " + paymentSelect.value + " · на рассмотрении"]));
            paymentSelect.remove(paymentSelect.selectedIndex);
            requestButton.disabled = !paymentSelect.options.length;
            reasonInput.value = "";
          }).catch(function (e) {
            requestStatus.hidden = false; requestStatus.className = "err"; requestStatus.textContent = e.message; requestButton.disabled = false;
          });
        });
      }
    }).catch(function (e) { box.innerHTML = ""; box.appendChild(h("p", { class: "err" }, [e.message])); });
  }

  function pwCard() {
    var msg = h("div", { hidden: true });
    var f = {
      cur: h("input", { class: "inp", type: "password", placeholder: "Текущий пароль", autocomplete: "current-password" }),
      next: h("input", { class: "inp", type: "password", placeholder: "Новый пароль, не короче 8 символов", autocomplete: "new-password" }),
      again: h("input", { class: "inp", type: "password", placeholder: "Новый пароль ещё раз", autocomplete: "new-password" })
    };
    var btn = h("button", { class: "btn", type: "button" }, ["Сменить пароль"]);
    btn.addEventListener("click", function () {
      msg.hidden = false; msg.className = "err";
      if (f.next.value !== f.again.value) { msg.textContent = "Новые пароли не совпадают"; return; }
      btn.disabled = true;
      jpost("/api/auth/password", { current: f.cur.value, next: f.next.value }).then(function () {
        msg.className = "ok-msg"; msg.textContent = "Пароль изменён. На других устройствах вход сброшен.";
        f.cur.value = f.next.value = f.again.value = "";
      }).catch(function (e) { msg.textContent = e.message; }).then(function () { btn.disabled = false; });
    });
    return h("div", { class: "card p" }, [
      h("b", { style: "font-size:15px" }, ["Смена пароля"]), h("div", { style: "height:10px" }), msg,
      h("div", { class: "fields" }, [f.cur, f.next, f.again]), btn
    ]);
  }

  /* ===================== оценочная карта ===================== */
  function scrRubric(r) {
    r.appendChild(h("div", { class: "card p" }, [h("p", { class: "sub2", style: "margin:0" }, ["Карта фиксирована: система оценивает только эти пункты, а оценку считает программа, не модель. Если изменить карту, прошлые замеры перестанут быть сравнимы."])]));
    r.appendChild(h("div", { class: "card" }, [h("div", { class: "tw" }, [h("table", { style: "min-width:600px" }, [
      h("thead", {}, [h("tr", {}, ["Код", "Блок", "Пункт", "Вес", "Что ищем"].map(function (t) { return h("th", {}, [t]); }))]),
      h("tbody", {}, RUBRIC.map(function (c) {
        return h("tr", { style: "cursor:default" }, [h("td", { class: "mono" }, [c.code]), h("td", {}, [c.block]), h("td", {}, [c.title]), h("td", { class: "mono" }, [c.weight]), h("td", {}, [c.looksFor])]);
      }))
    ])])]));
  }

  /* ===================== админ-панель ===================== */
  function scrAdmin(r) {
    var box = h("div", { style: "display:flex;flex-direction:column;gap:16px" }, [loading()]);
    r.appendChild(box);
    api("/api/admin").then(function (d) {
      box.innerHTML = "";
      function manageRecord(entity, id, action, confirmText) {
        if (!confirm(confirmText)) return;
        var row = box.querySelector('[data-admin-row="' + entity + '-' + Number(id) + '"]');
        var buttons = row ? Array.from(row.querySelectorAll("button")) : [];
        buttons.forEach(function (b) { b.disabled = true; });
        jpost("/api/admin/manage", { entity: entity, id: Number(id), action: action }).then(function () {
          if (action === "delete" && row && entity !== "partner") {
            var reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
            function removeRow() {
              if (!row.isConnected) return;
              var section = row.closest(".card");
              var list = row.closest(".admin-partner-list");
              row.remove();
              if (section && !section.querySelector("tbody tr, .admin-partner-card") && entity !== "company") {
                var heading = section.previousElementSibling;
                section.remove();
                if (heading && heading.tagName === "H3") heading.remove();
              }
              if (list && !list.querySelector(".admin-partner-card")) {
                var listHeading = list.previousElementSibling;
                list.remove();
                if (listHeading && listHeading.tagName === "H3") listHeading.remove();
              }
              var count = box.querySelector('[data-admin-count="' + entity + '"]');
              if (count) count.textContent = String(Math.max(0, Number(count.textContent) - 1));
            }
            if (reduced) removeRow();
            else {
              row.classList.add("admin-row-deleting");
              window.setTimeout(removeRow, 260);
            }
          } else {
            // Refresh in place so the current scroll position is retained.
            var top = window.scrollY;
            scrAdminRefresh(top);
          }
        }).catch(function (e) {
          buttons.forEach(function (b) { b.disabled = false; });
          alert(e.message);
        });
      }
      function scrAdminRefresh(top) {
        var holder = box.parentElement;
        if (!holder) return;
        var replacement = h("div", {});
        scrAdmin(replacement);
        // Keep the existing content visible until the replacement has loaded.
        var observer = new MutationObserver(function () {
          var next = replacement.firstElementChild;
          if (!next || next.querySelector(".spin")) return;
          observer.disconnect();
          box.replaceWith(next);
          window.scrollTo({ top: top, behavior: "instant" });
        });
        observer.observe(replacement, { childList: true, subtree: true });
      }
      box.appendChild(h("div", { style: "display:flex;gap:12px;flex-wrap:wrap" }, [
        kpi("Компании", String(d.companies.length), ""),
        kpi("Пользователи", String(d.totalUsers), ""),
        kpi("Звонки", String(d.totalCalls), ""),
        kpi("Заявки", String(d.leads.length), "")
      ]));
      var telegramBox=h("section",{class:"card p"},[h("h3",{},["Telegram · сводка администратора"]),loading()]);
      box.appendChild(telegramBox);
      api("/api/admin/telegram-summary").then(function(d){
        var s=d.summary;
        telegramBox.replaceChildren(h("h3",{},["Telegram · сводка администратора"]),
          h("p",{class:"sub2"},[d.configured?"Telegram настроен":"Telegram не подключён"]),
          h("p",{},["За последние 24 часа"]),
          h("div",{class:"tw"},[h("table",{},[h("tbody",{},[
            ["Новые компании",s.companies],["Первые загрузки",s.firstCalls],["Оплаты",s.payments],
            ["Ошибки обработки",s.errors],["Партнёрские заявки",s.partners]
          ].map(function(row){return h("tr",{},[h("td",{},[row[0]]),h("td",{},[String(row[1])])]);}))])]));
      }).catch(function(e){telegramBox.appendChild(h("p",{class:"err"},[e.message]));});
      var insightsBox=h("section",{class:"card p"},[h("h3",{},["Эффективность компаний"]),loading()]);
      box.appendChild(insightsBox);
      api("/api/admin/company-insights").then(function(data){
        var insights=data.insights||[];
        insightsBox.replaceChildren(h("h3",{},["Эффективность компаний"]),h("p",{class:"sub2"},["По сохранённым оценкам звонков. Кандидат в кейсы требует проверки результата и согласия клиента."]));
        if(!insights.length){insightsBox.appendChild(h("p",{class:"sub2"},["Пока нет оценённых звонков."]));return;}
        var names=new Map(d.companies.map(function(c){return [c.id,c.name];}));
        var table=h("table",{style:"min-width:740px"},[
          h("thead",{},[h("tr",{},["Компания","Первый звонок","Активные дни","Динамика оценки","Кейс"].map(function(t){return h("th",{},[t]);}))]),
          h("tbody",{},insights.map(function(i){return h("tr",{},[
            h("td",{},[names.get(i.companyId)||"Компания #"+i.companyId]),h("td",{},[new Date(i.first).toLocaleDateString("ru-RU")]),
            h("td",{},[String(i.activeDays)+" · "+i.calls+" звонков"]),
            h("td",{},[i.change===null?"Мало данных для сравнения":i.startScore+" → "+i.endScore+" ("+(i.change>0?"+":"")+i.change+")"]),
            h("td",{},[i.candidate?h("span",{class:"tag good"},["Кандидат"]):"—"])
          ]);}))]);
        insightsBox.appendChild(h("div",{class:"tw"},[table]));
      }).catch(function(e){insightsBox.appendChild(h("p",{class:"err"},[e.message]));});
      api("/api/admin/storage-integrity").then(function (inv) {
        function inventoryCard(data) {
          var rows=data.items||[];
          var table=h("table",{style:"min-width:920px"},[
            h("thead",{},[h("tr",{},["Компания ID","Тип","ID объекта","Создан","Аудио","Транскрипция","Результат","Legacy hold","Legal hold"].map(function(t){return h("th",{},[t]);}))]),
            h("tbody",{},rows.map(function(x){return h("tr",{},[
              h("td",{class:"mono"},[String(x.company_id)]),h("td",{},[x.entity_type==="call"?"Звонок":"Тренажёр"]),h("td",{class:"mono"},[String(x.entity_id)]),
              h("td",{},[when(x.created)]),h("td",{},[x.audio_exists?"есть":x.audio_referenced?"файл отсутствует":"не сохранено"]),
              h("td",{},[x.transcript_present?"есть":"нет"]),h("td",{},[x.result_present?"есть":"нет"]),h("td",{},[x.legacy_hold?"да":"нет"]),h("td",{},[x.legal_hold?"да":"нет"])
            ]);}))
          ]);
          var nav=h("div",{style:"display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:12px"},[
            h("span",{class:"sub2"},["Страница "+(Math.floor(data.offset/data.limit)+1)+" из "+Math.max(1,Math.ceil(data.totalObjects/data.limit))]),
            h("div",{style:"display:flex;gap:8px"},[
              h("button",{class:"btn ghost sm",type:"button",disabled:data.offset<=0},["Назад"]),
              h("button",{class:"btn ghost sm",type:"button",disabled:data.offset+data.limit>=data.totalObjects},["Дальше"])
            ])
          ]);
          var navButtons=nav.querySelectorAll("button");
          [[navButtons[0],Math.max(0,data.offset-data.limit)],[navButtons[1],data.offset+data.limit]].forEach(function(pair){pair[0].addEventListener("click",function(){api("/api/admin/storage-integrity?offset="+pair[1]+"&limit="+data.limit).then(function(next){var replacement=inventoryCard(next);box.replaceChild(replacement,card);card=replacement;}).catch(function(){});});});
          return h("div",{class:"card p"},[
            h("b",{},["Инвентаризация хранения — только метаданные"]),
            h("p",{class:"sub2"},["Ссылок на аудио: "+data.references+"; файлов отсутствует: "+data.missingReferences+"; осиротевших файлов: "+data.orphanFiles+". Показаны "+rows.length+" из "+data.totalObjects+" объектов. Этот экран ничего не удаляет."]),
            h("div",{class:"tw"},[table]),nav
          ]);
        }
        var card=inventoryCard(inv);
        box.insertBefore(card,box.children[1]||null);
      }).catch(function () {});
      box.appendChild(h("h3", { style: "margin:16px 0 4px" }, ["Компании"]));
      box.appendChild(h("div", { class: "card" }, [h("div", { class: "tw" }, [h("table", { style: "min-width:760px" }, [
        h("thead", {}, [h("tr", {}, ["ID", "Название", "Почта владельца", "Тариф", "Сумма", "Лимит минут", "Потрачено минут", "Осталось минут", "Дата", "Польз.", "Звонки", "Загрузка звонков", "Готовых", "Статус", "Действия"].map(function (t) { return h("th", {}, [t]); }))]),
        h("tbody", {}, d.companies.map(function (c) {
          return h("tr", { "data-admin-row": "company-" + c.id }, [
            h("td", { class: "mono" }, [String(c.id)]),
            h("td", {}, [c.name]),
            h("td", {}, [c.owner_email || "—"]),
             h("td", {}, [c.plan || "—"]),
             h("td", { class: "mono" }, [c.amount ? String(c.amount) + " ₽" : "—"]),
             h("td", { class: "mono" }, [String(c.minutesLimit)]),
             h("td", { class: "mono" }, [String(c.minutesUsed)]),
             h("td", { class: "mono" }, [String(c.minutesLeft)]),
            h("td", {}, [c.created ? new Date(c.created).toLocaleDateString("ru") : "—"]),
            h("td", { class: "mono" }, [String(c.users)]),
            h("td", { class: "mono" }, [String(c.calls)]),
            h("td", {}, [c.hasUploadedCalls ? h("span", { class: "tag good" }, ["Есть загрузки"]) : h("span", { class: "tag" }, ["Нет загрузок"])]),
            h("td", { class: "mono" }, [String(c.done)]),
            h("td", {}, [c.blocked ? h("span", { class: "tag bad" }, ["заблокирована"]) : h("span", { class: "tag good" }, ["активна"])]),
            h("td", {}, [h("div", { style: "display:flex;gap:6px;flex-wrap:wrap" }, [
              h("button", { class: "btn ghost sm", type: "button", onclick: function () { manageRecord("company",c.id,c.blocked?"unblock":"block",c.blocked?"Разблокировать компанию «"+c.name+"»? Доступ всем её сотрудникам и API снова откроется.":"Заблокировать компанию «"+c.name+"»? Все сотрудники и API сразу потеряют доступ. Данные останутся в системе."); } }, [c.blocked ? "Разблокировать" : "Заблокировать"]),
              h("button", { class: "btn sm", type: "button", onclick: function () { manageRecord("company",c.id,"delete","Удалить компанию «"+c.name+"» навсегда? Будут удалены учётные записи, звонки, данные компании и связанные аудиофайлы. Восстановить это действие нельзя."); } }, ["Удалить"])
            ])])
          ]);
        }))
      ])])]));
      if (d.leads.length) {
        box.appendChild(h("h3", { style: "margin:16px 0 4px" }, ["Заявки"]));
        box.appendChild(h("div", { class: "card" }, [h("div", { class: "tw" }, [h("table", { style: "min-width:700px" }, [
          h("thead", {}, [h("tr", {}, ["ID", "Дата", "Имя", "Контакт", "Компания", "Размер", "Источник", "Партнёр", "Примечание", "Действие"].map(function (t) { return h("th", {}, [t]); }))]),
          h("tbody", {}, d.leads.map(function (l) {
            return h("tr", { "data-admin-row": "lead-" + l.id }, [
              h("td", { class: "mono" }, [String(l.id)]),
              h("td", {}, [l.created ? new Date(l.created).toLocaleDateString("ru") : "—"]),
              h("td", {}, [l.name || "—"]),
              h("td", {}, [l.contact || "—"]),
              h("td", {}, [l.company || "—"]),
              h("td", { class: "mono" }, [l.team_size ? String(l.team_size) : "—"]),
              h("td", {}, [
                h("div", {}, [[l.utm_source, l.utm_medium].filter(Boolean).join(" / ") || "Прямой переход"]),
                h("small", { class: "sub2" }, [[l.utm_campaign, l.utm_content, l.utm_term, l.utm_region].filter(Boolean).join(" · ") || "—"])
              ]),
              h("td", {}, [l.partner_name || "—"]),
              h("td", {}, [l.note || "—"]),
              h("td", {}, [h("button", { class: "btn sm", type: "button", onclick: function () { manageRecord("lead",l.id,"delete","Удалить заявку от «"+(l.name||"без имени")+"» навсегда?"); } }, ["Удалить"] )])
            ]);
          }))
        ])])]));
      }
      if (d.partnerApplications && d.partnerApplications.length) {
        box.appendChild(h("h3", { style: "margin:16px 0 4px" }, ["Заявки и партнёры"]));
        var pRows = d.partnerApplications.map(function (p) {
            var actions = [];
            if (p.status === "pending") actions.push(
              h("button", { class: "btn sm", type: "button", onclick: function () { partnerStatus(p.id, "approved"); } }, ["Одобрить"]),
              h("button", { class: "btn ghost sm", type: "button", onclick: function () { partnerStatus(p.id, "rejected"); } }, ["Отклонить"])
            );
            actions.push(h("button", { class: "btn ghost sm", type: "button", onclick: function () { manageRecord("partnerApplication",p.id,p.status === "blocked" ? "unblock" : "block",p.status === "blocked" ? "Разблокировать заявку «"+p.name+"»?" : "Заблокировать заявку «"+p.name+"»? Если партнёр уже активирован, его доступ тоже будет приостановлен."); } }, [p.status === "blocked" ? "Разблокировать заявку" : "Заблокировать заявку"]));
            if (p.partner_id && p.status !== "blocked") {
              if (p.partner_status === "active" || p.partner_status === "blocked") actions.push(h("button", { class: "btn ghost sm", type: "button", onclick: function () { manageRecord("partner",p.partner_id,p.partner_status === "blocked" ? "unblock" : "block",p.partner_status === "blocked" ? "Разблокировать кабинет партнёра «"+p.name+"»?" : "Заблокировать кабинет партнёра «"+p.name+"»? Вход и реферальный код перестанут работать."); } }, [p.partner_status === "blocked" ? "Разблокировать партнёра" : "Заблокировать партнёра"]));
              actions.push(h("button", { class: "btn sm", type: "button", onclick: function () { manageRecord("partner",p.partner_id,"delete","Удалить кабинет партнёра «"+p.name+"» навсегда? Удалятся его начисления, запросы выплат, чеки и данные обучения. Заявка останется в списке со статусом «ожидает» и сможет быть одобрена заново."); } }, ["Удалить партнёра"]));
            }
            actions.push(h("button", { class: "btn sm", type: "button", onclick: function () { manageRecord("partnerApplication",p.id,"delete","Удалить заявку «"+p.name+"» навсегда? Если партнёр активирован, вместе с заявкой удалятся его кабинет и связанная история выплат."); } }, ["Удалить заявку"]));
            if(p.partner_id && p.review_status==="pending"){
              actions.push(h("button",{class:"btn sm",type:"button",onclick:function(){
                jpost("/api/admin/partners/payout-profile",{partnerId:p.partner_id,approved:true}).then(function(){go("admin")}).catch(function(e){alert(e.message)});
              }},["Подтвердить реквизиты"]));
              actions.push(h("button",{class:"btn ghost sm",type:"button",onclick:function(){
                var note=prompt("Что нужно уточнить партнёру?");if(!note)return;
                jpost("/api/admin/partners/payout-profile",{partnerId:p.partner_id,approved:false,note:note}).then(function(){go("admin")}).catch(function(e){alert(e.message)});
              }},["Вернуть на уточнение"]));
            }
            var refLink = p.code ? location.origin + "/?ref=" + encodeURIComponent(p.code) : "";
            var refCell = p.code ? h("div", { class:"admin-partner-ref" }, [
              h("a", { href: refLink, target: "_blank", rel: "noopener" }, ["?ref=" + p.code]),
              h("button", { class: "btn ghost sm", type: "button", onclick: function () { copyPartnerLink(refLink); } }, ["Копировать"])
            ]) : "—";
            var statusText = p.status === "approved" ? "одобрена" : p.status === "pending" ? "ожидает" : p.status === "blocked" ? "заблокирована" : "отклонена";
            if (p.partner_id) statusText += " · кабинет " + (p.partner_status === "active" ? "активен" : p.partner_status === "blocked" ? "заблокирован" : "отключён");
            var details = [
              ["Email", p.email], ["Telegram", p.telegram], ["Тип", p.partner_type],
              ["ИНН", p.inn || "—"], ["Организация", p.company || "—"],
              ...(p.review_status ? [["Получатель",p.legal_name],["ОГРН / ОГРНИП",p.registration_number||"—"],["КПП",p.kpp||"—"],["Представитель",p.representative||"—"],["Счёт",p.bank_account],["БИК",p.bik],["Проверка",({pending:"На проверке",verified:"Подтверждено",needs_changes:"Нужно уточнение"})[p.review_status]],["Комментарий",p.review_note||"—"]] : []),
              ["Договор", p.agreement_version + " / согласие " + (p.consent_version || "—")],
              ["Реферальный код", refCell]
            ];
            return h("article", { class: "admin-partner-card", "data-admin-row": "partnerApplication-" + p.id }, [
              h("header", { class: "admin-partner-head" }, [
                h("div", {}, [h("b", {}, [p.name]), h("div", { class: "sub2" }, ["№ " + p.id + " · " + new Date(p.created).toLocaleDateString("ru")])]),
                h("span", { class: "tag" }, [statusText])
              ]),
              h("dl", { class: "admin-partner-details" }, details.map(function (item) {
                return h("div", {class:item[0]==="Email"?"admin-partner-email":item[0]==="Реферальный код"?"admin-partner-reference":""}, [h("dt", {}, [item[0]]), h("dd", {}, [item[1]])]);
              })),
              h("div", { class: "admin-partner-actions", "data-partner-id": p.partner_id || "" }, actions)
            ]);
        });
        box.appendChild(h("div", { class: "admin-partner-list" }, pRows));
      }
      if (d.partnerPayoutRequests && d.partnerPayoutRequests.length) {
        box.appendChild(h("h3", { style: "margin:16px 0 4px" }, ["Запросы выплат партнёрам"]));
        var payoutRows = d.partnerPayoutRequests.map(function (r) {
          var action;
          if (r.status === "pending") action = h("div", { style: "display:flex;gap:6px;flex-wrap:wrap" }, [
            !r.approved_at ? h("button", { class: "btn sm", type: "button", onclick: function () { var ref = prompt("Ссылка или номер проверенных документов партнёра:"); if (!ref) return; jpost("/api/admin/partners/payout-request", { id:r.id, status:"approved", documentsRef:ref }).then(function(){go("admin");}).catch(function(e){alert(e.message);}); } }, ["Одобрить выплату"]) : h("button", { class: "btn sm", type: "button", onclick: function () { var ref = prompt("Идентификатор банковской операции после фактического перевода:"); if (!ref) return; jpost("/api/admin/partners/payout-request", { id:r.id, status:"paid", payoutRef:ref }).then(function(){go("admin");}).catch(function(e){alert(e.message);}); } }, ["Отметить выплаченной"]),
            h("button", { class: "btn ghost sm", type: "button", onclick: function () { if (!confirm("Отклонить запрос? Начисления снова станут доступны партнёру.")) return; var note = prompt("Причина (необязательно):") || ""; jpost("/api/admin/partners/payout-request", { id:r.id, status:"rejected", note:note }).then(function(){go("admin");}).catch(function(e){alert(e.message);}); } }, ["Отклонить"])
          ]);
          else if (r.status === "paid" && ["Самозанятый", "Самозанятый (НПД)", "ИП (НПД)"].includes(r.partner_type) && !r.receipt_ref) action = h("button", { class:"btn sm", type:"button", onclick:function(){var ref=prompt("Номер или ссылка на чек «Мой налог» после выплаты:");if(ref) jpost("/api/admin/partners/receipt",{requestId:r.id,receiptRef:ref}).then(function(){go("admin")}).catch(function(e){alert(e.message)})} }, ["Зафиксировать чек"]);
          else action = h("span", { class: "tag " + (r.status === "paid" ? "good" : "bad") }, [r.status === "paid" ? (["Самозанятый", "Самозанятый (НПД)", "ИП (НПД)"].includes(r.partner_type) ? "выплачена · чек получен" : "выплачена") : "отклонён"]);
          return h("tr", {}, [h("td", {class:"mono"}, [String(r.id)]), h("td", {}, [r.name + " · " + (r.partner_type || "статус не указан")]), h("td", {}, [r.email]), h("td", {}, [String(r.amount)+" ₽"]), h("td", {}, [new Date(r.created).toLocaleDateString("ru")]), h("td", {}, [r.status === "pending" ? (r.approved_at ? "одобрена · выплата ожидается" : "на проверке") : r.status === "paid" ? "выплачена" : "отклонён"]), h("td", {}, [action])]);
        });
        box.appendChild(h("div", { class: "card" }, [h("div", { class: "tw" }, [h("table", { style:"min-width:800px" }, [h("thead", {}, [h("tr", {}, ["ID","Партнёр","Email","Сумма","Дата","Статус","Действие"].map(function(t){return h("th",{},[t]);}))]),h("tbody",{},payoutRows)])])]));
      }
      box.appendChild(h("h3", { style:"margin:16px 0 4px" }, ["Запросы владельцев на возврат"]));
      var ownerRefundRequests = d.refundRequests || [];
      if (ownerRefundRequests.length) {
        var ownerRefundRows = ownerRefundRequests.map(function (request) {
          var action = request.status === "pending"
            ? h("button", { class:"btn sm", type:"button", onclick:function(){
                if (!confirm("Отметить запрос как обработанный? Сначала проверьте обращение и выполните необходимые действия в ЮKassa. Эта кнопка сама деньги не возвращает.")) return;
                jpost("/api/admin/refund-requests/handle", { id:request.id }).then(function(){go("admin")}).catch(function(e){alert(e.message)});
              } }, ["Закрыть запрос"])
            : h("span", { class:"tag good" }, ["обработан"]);
          return h("tr", {}, [
            h("td", { class:"mono" }, [String(request.id)]),
            h("td", {}, [request.company]),
            h("td", {}, [request.owner_name + " · " + request.owner_email]),
            h("td", {}, [request.payment_id]),
            h("td", {}, [(request.plan || "") + " · " + money(request.amount)]),
            h("td", {}, [when(request.created)]),
            h("td", {}, [request.reason]),
            h("td", {}, [request.notified_at ? "письмо отправлено" : "письмо не отправлено"]),
            h("td", {}, [request.status === "pending" ? "на рассмотрении" : "обработан"]),
            h("td", {}, [action])
          ]);
        });
        box.appendChild(h("div", { class:"card tw" }, [h("table", { style:"min-width:1200px" }, [
          h("thead", {}, [h("tr", {}, ["№","Компания","Владелец","Платёж","Тариф · сумма","Дата","Причина","Email","Статус","Действие"].map(function(t){return h("th",{},[t]);}))]),
          h("tbody", {}, ownerRefundRows)
        ])]));
      } else box.appendChild(h("p", { class:"sub2" }, ["Запросов пока нет."]));
      box.appendChild(h("h3", { style:"margin:16px 0 4px" }, ["Возвраты ЮKassa"]));
      box.appendChild(h("p", {}, ["Укажите платёж, сумму и основание. Отправка возврата требует отдельного подтверждения; итог сверяется с ЮKassa."]));
      box.appendChild(h("button", { class:"btn sm", type:"button", onclick:function(){
        var paymentId=prompt("ID подтверждённого платежа ЮKassa:"); if(!paymentId)return;
        var amount=prompt("Сумма возврата в рублях (например, 1500.00):"); if(!amount||!/^\d+(?:[.,]\d{1,2})?$/.test(amount))return alert("Некорректная сумма");
        var reason=prompt("Основание возврата:");if(!reason)return;
        var kopecks=Math.round(Number(amount.replace(",","."))*100);
        jpost("/api/admin/refunds/prepare",{paymentId:paymentId,amountKopecks:kopecks,reason:reason}).then(function(){go("admin")}).catch(function(e){alert(e.message)});
      } }, ["Подготовить возврат"]));
      if(d.refunds && d.refunds.length){
        var refundRows=d.refunds.map(function(r){
          var action=r.status==="prepared"||r.status==="submitted"||r.status==="pending"
            ? h("button", {class:"btn sm",type:"button",onclick:function(){
                if(r.status==="prepared"||r.status==="submitted"){
                  if(!confirm("Подтвердить реальный возврат "+(r.amount_kopecks/100).toFixed(2)+" ₽ по платежу "+r.payment_id+"?"))return;
                  jpost("/api/admin/refunds/execute",{id:r.id,confirmed:true}).then(function(){go("admin")}).catch(function(e){alert(e.message)});
                }else jpost("/api/admin/refunds/sync",{id:r.id}).then(function(){go("admin")}).catch(function(e){alert(e.message)});
              }},[r.status==="pending"?"Проверить у ЮKassa":"Подтвердить и отправить"])
            : h("span",{class:"tag"},[r.status]);
          return h("tr",{},[h("td",{},[String(r.id)]),h("td",{},[r.payment_id]),h("td",{},[(r.amount_kopecks/100).toFixed(2)+" ₽"]),h("td",{},[r.reason]),h("td",{},[r.status]),h("td",{},[action])]);
        });
        box.appendChild(h("div",{class:"card tw"},[h("table",{style:"min-width:780px"},[h("thead",{},[h("tr",{},["№","Платёж","Сумма","Основание","Статус","Действие"].map(function(t){return h("th",{},[t])}))]),h("tbody",{},refundRows)])]));
      }
      if (d.partnerCommissions && d.partnerCommissions.length) {
        box.appendChild(h("h3", { style: "margin:16px 0 4px" }, ["Комиссии партнёров"]));
        var cRows = d.partnerCommissions.map(function (c) {
          var act = h("span", { class: "tag " + (c.status === "paid" ? "good" : "") }, [c.status === "requested" ? "в запросе выплаты" : c.status === "paid" ? "выплачено" : c.status === "reversed" ? "сторно" : c.status]);
          return h("tr", {}, [h("td", { class: "mono" }, [String(c.id)]), h("td", {}, [c.name]), h("td", {}, [c.email]), h("td", {}, [String(c.payment_amount) + " ₽"]), h("td", {}, [String(c.amount) + " ₽"]), h("td", {}, [c.status]), h("td", {}, [act])]);
        });
        box.appendChild(h("div", { class: "card" }, [h("div", { class: "tw" }, [h("table", { style: "min-width:760px" }, [h("thead", {}, [h("tr", {}, ["ID", "Партнёр", "Email", "Платёж", "Комиссия", "Статус", "Действие"].map(function (t) { return h("th", {}, [t]); }))]), h("tbody", {}, cRows)])])]));
      }
      function partnerStatus(id, status) {
        jpost("/api/admin/partners/status", { id: id, status: status }).then(function (d) {
          if (status === "approved" && d.partnerUrl && !d.mailed) alert("Партнёр одобрен, но письмо не отправлено. Скопируйте ссылку из таблицы.");
          go("admin");
        }).catch(function (e) { alert(e.message); });
      }
      function copyPartnerLink(link) {
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(link).then(function () { alert("Партнёрская ссылка скопирована"); }).catch(function () { prompt("Скопируйте ссылку", link); });
        else prompt("Скопируйте ссылку", link);
      }
    }).catch(function (e) { fail(box, e); });
  }

  // Ссылка «Попробовать» с главной страницы ведёт сразу на регистрацию: /app/#register
  if (location.hash === "#register") {
    api("/api/me").then(boot).catch(function () { showAuth("register"); });
  } else boot();
})();
